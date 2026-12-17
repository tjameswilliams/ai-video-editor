//! Finding out what a service has, and whether it answers.

use std::cmp::Reverse;
use std::time::Duration;

use serde_json::Value;

use crate::anthropic;
use crate::ask::{Cancel, Error, Request, ask, client, message_in, run, unreachable, with_bearer};
use crate::message::Message;
use crate::settings::{Model, NO_ADDRESS, Protocol, is_address};

const SILENCE: Duration = Duration::from_secs(20);

/// Words in the names of models that do something else than write. Not every
/// service tells what its models are for.
const OTHERS: &[&str] = &[
    "embed",
    "whisper",
    "tts",
    "transcribe",
    "realtime",
    "moderation",
    "dall-e",
    "image",
    "sora",
    "rerank",
];

/// Programs that people run themselves, by the port they usually have.
const LOCAL: &[(u16, &str)] = &[
    (11434, "Ollama"),
    (1234, "LM Studio"),
    (8080, "llama.cpp"),
    (8000, "vLLM"),
];

/// A model that a service has.
#[derive(Clone, Debug, PartialEq)]
pub struct Offer {
    /// What the service calls it.
    pub name: String,
    /// Whether it can probably be used in the chat, so not if it only makes
    /// pictures or cannot use tools.
    pub can_chat: bool,
}

/// Asks a service which models it has. The newest come first, if it tells.
/// Which model is set does not matter.
pub fn models(model: &Model, key: &str, cancel: &Cancel) -> Result<Vec<Offer>, Error> {
    run(cancel, async {
        let client = client(SILENCE).map_err(|e| unreachable(model, e))?;
        let get = match model.speaks() {
            Protocol::Anthropic => {
                // It sends only a few otherwise.
                let get = client.get(model.address_of("models?limit=1000"));
                anthropic::headers(get, model, key)
            }
            _ => with_bearer(client.get(model.address_of("models")), key),
        };
        let response = get.send().await.map_err(|e| unreachable(model, e))?;
        let status = response.status();
        let text = response.text().await.map_err(|e| unreachable(model, e))?;
        if !status.is_success() {
            return Err(Error::Failed {
                status: status.as_u16(),
                message: message_in(&text),
            });
        }
        let answer: Option<Value> = serde_json::from_str(&text).ok();
        let offers = answer.as_ref().and_then(read);
        offers.ok_or_else(|| Error::Broken("it is not a list of models".into()))
    })
}

fn read(answer: &Value) -> Option<Vec<Offer>> {
    let mut items: Vec<&Value> = answer["data"].as_array()?.iter().collect();
    items.sort_by_key(|item| Reverse(item["created"].as_f64().unwrap_or_default() as i64));
    let offer = |item: &&Value| {
        let name = item["id"].as_str()?.to_string();
        let words = name.to_lowercase();
        let has = |list: &Value, word| {
            let list = list.as_array();
            list.is_none_or(|l| l.iter().any(|w| w == word))
        };
        let can_chat = !OTHERS.iter().any(|word| words.contains(word))
            // These are answered within a day.
            && !words.ends_with(":batch")
            && has(&item["supported_parameters"], "tools")
            && has(&item["architecture"]["output_modalities"], "text");
        Some(Offer { name, can_chat })
    };
    Some(items.iter().filter_map(offer).collect())
}

/// Asks a model something very short, to see whether it answers.
pub fn try_out(model: &Model, key: &str, cancel: &Cancel) -> Result<(), Error> {
    let request = Request {
        system: "This only checks the connection.",
        messages: &[Message::text("Answer with the word yes.")],
        tools: &[],
        thinks: false,
    };
    ask(model, key, &request, cancel, &mut |_| {}).map(drop)
}

/// What went wrong with a service, and what people can do about it.
pub fn advice(error: &Error, model: &Model) -> String {
    let host = model.host();
    match error {
        Error::Unreachable { .. } if !is_address(&model.address) => NO_ADDRESS.into(),
        Error::Unreachable { address, .. } if model.is_local() => {
            let known = LOCAL.iter().find(|(port, _)| Some(*port) == model.port());
            let what = known.map_or("the server", |(_, name)| name);
            format!("Nothing answers at {address}. Is {what} running, and is its server started?")
        }
        Error::Unreachable { .. } if !host.is_empty() => format!(
            "{host} cannot be reached. Check the address, and whether this computer is online"
        ),
        Error::Failed {
            status: 401 | 403, ..
        } => format!("{host} did not accept the API key"),
        Error::Failed {
            status: 404,
            message,
        } => format!("{host} answers, but not to this address or model: {message}"),
        Error::Failed {
            status: 402,
            message,
        } => format!("{host} wants to be paid first: {message}"),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn models_that_cannot_chat_are_marked() {
        let answer = json!({"data": [
            {"id": "writer-1", "created": 10},
            {"id": "writer-1:batch", "created": 11},
            {"id": "writer-2", "created": 20, "supported_parameters": ["tools", "temperature"]},
            {"id": "poet", "created": 5, "supported_parameters": ["temperature"]},
            {"id": "Painter", "created": 4, "architecture": {"output_modalities": ["image"]}},
            {"id": "text-embedding-3-small", "created": 3},
            {"id": "whisper-1", "created": 2},
            {"object": "nothing"},
        ]});
        let offers = read(&answer).unwrap();
        let names: Vec<_> = offers.iter().map(|o| o.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "writer-2",
                "writer-1:batch",
                "writer-1",
                "poet",
                "Painter",
                "text-embedding-3-small",
                "whisper-1"
            ]
        );
        let chat = offers.iter().filter(|o| o.can_chat);
        let chat: Vec<_> = chat.map(|o| o.name.as_str()).collect();
        assert_eq!(chat, ["writer-2", "writer-1"]);
        assert_eq!(read(&json!({"models": []})), None);
    }

    #[test]
    fn problems_come_with_advice() {
        let at = |address: &str| Model {
            address: address.into(),
            ..Model::default()
        };
        let silent = |model: &Model| {
            let error = Error::Unreachable {
                address: model.address.clone(),
                reason: "x".into(),
            };
            advice(&error, model)
        };
        assert_eq!(
            silent(&at("http://localhost:1234/v1")),
            "Nothing answers at http://localhost:1234/v1. Is LM Studio running, and is its server started?"
        );
        assert!(silent(&at("http://127.0.0.1:99")).contains("Is the server running"));
        assert!(silent(&at("https://example.com/v1")).starts_with("example.com cannot be reached"));
        assert_eq!(silent(&at("maker/model:Q8_0")), NO_ADDRESS);
        let refused = Error::Failed {
            status: 401,
            message: "no".into(),
        };
        assert_eq!(
            advice(&refused, &at("https://example.com/v1")),
            "example.com did not accept the API key"
        );
    }
}

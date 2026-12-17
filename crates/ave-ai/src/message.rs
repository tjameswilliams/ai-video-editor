//! What a conversation is made of. Saved as JSON, so it can go on later.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Message {
    User(Vec<Part>),
    Model(Answer),
    /// What the tools of the answer before this gave back, in the same order.
    Results(Vec<ToolResult>),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Part {
    Text(String),
    /// A picture as the bytes of a JPEG file.
    Jpeg(#[serde(with = "base64_text")] Vec<u8>),
}

/// A model's answer. Services want it back unchanged in the next question.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Answer {
    pub text: String,
    /// What it said to itself, as far as the service shows that.
    pub thoughts: String,
    pub calls: Vec<ToolCall>,
    pub ending: Ending,
    /// How long the conversation is with this answer, if the service says so.
    pub tokens: Option<u64>,
    pub(crate) original: Option<Original>,
}

/// An answer exactly as the service wrote it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Original {
    /// The address of the service. Others cannot read it.
    pub from: String,
    pub blocks: Vec<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    /// What the service calls this call.
    pub id: String,
    pub name: String,
    /// What the model gave the tool, or the text that should have been JSON.
    pub input: Result<Value, String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ToolResult {
    /// The id of the call.
    pub call: String,
    pub text: String,
    pub pictures: Vec<Picture>,
    pub failed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Picture {
    /// The bytes of a JPEG file.
    #[serde(with = "base64_text")]
    pub jpeg: Vec<u8>,
    /// What is in it, for models that cannot see.
    pub words: Option<String>,
}

impl From<Vec<u8>> for Picture {
    fn from(jpeg: Vec<u8>) -> Self {
        Self { jpeg, words: None }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Ending {
    #[default]
    Finished,
    /// It reached the most it may write.
    CutOff,
    /// People stopped it.
    Stopped,
}

/// Services only take objects back, so broken text is wrapped in one.
pub(crate) fn valid_input(input: &Result<Value, String>) -> Value {
    match input {
        Ok(input) => input.clone(),
        Err(text) => json!({"INVALID_JSON": text}),
    }
}

impl ToolCall {
    pub(crate) fn valid_input(&self) -> Value {
        valid_input(&self.input)
    }
}

impl Answer {
    /// The answer as the service at this address wrote it, if it did.
    pub(crate) fn original_from(&self, address: &str) -> Option<&[Value]> {
        let original = self.original.as_ref().filter(|o| o.from == address)?;
        Some(&original.blocks)
    }

    /// Leaves out what the service needs to know its own thoughts again.
    pub(crate) fn forget_thoughts(&mut self) {
        if let Some(original) = &mut self.original {
            let is_thought = |b: &Value| {
                let kind = b["type"].as_str().unwrap_or_default();
                kind == "thinking" || kind == "redacted_thinking"
            };
            original.blocks.retain(|b| !is_thought(b));
        }
    }

    /// Whether there is nothing in it.
    pub fn is_empty(&self) -> bool {
        self.calls.is_empty() && self.text.trim().is_empty()
    }
}

impl Message {
    pub fn text(text: impl Into<String>) -> Self {
        Self::User(vec![Part::Text(text.into())])
    }

    /// The least number of tokens this can take. Only services know exactly.
    pub(crate) fn rough_tokens(&self) -> u64 {
        const PICTURE: usize = 1500;
        const LETTERS: usize = 4;
        let call =
            |c: &ToolCall| c.name.len() + c.input.as_ref().map_or(0, |v| v.to_string().len());
        let letters: usize = match self {
            Self::User(parts) => parts
                .iter()
                .map(|part| match part {
                    Part::Text(text) => text.len(),
                    Part::Jpeg(_) => PICTURE * LETTERS,
                })
                .sum(),
            Self::Model(answer) => answer.text.len() + answer.calls.iter().map(call).sum::<usize>(),
            Self::Results(results) => results
                .iter()
                .map(|r| r.text.len() + r.pictures.len() * PICTURE * LETTERS)
                .sum(),
        };
        (letters / LETTERS) as u64
    }
}

/// How many tokens a conversation takes: what the service said last, and a
/// guess for what came after that.
pub fn tokens_in(messages: &[Message]) -> u64 {
    let known = messages
        .iter()
        .enumerate()
        .rev()
        .find_map(|(i, m)| match m {
            Message::Model(answer) => Some((i + 1, answer.tokens?)),
            _ => None,
        });
    let (from, tokens) = known.unwrap_or_default();
    tokens
        + messages[from..]
            .iter()
            .map(Message::rough_tokens)
            .sum::<u64>()
}

mod base64_text {
    use base64::Engine;
    use base64::prelude::BASE64_STANDARD;
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(bytes: &[u8], to: S) -> Result<S::Ok, S::Error> {
        to.serialize_str(&BASE64_STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(from)?;
        BASE64_STANDARD.decode(text).map_err(D::Error::custom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_conversation_is_the_same_when_read() {
        let messages = vec![
            Message::User(vec![Part::Text("Hi".into()), Part::Jpeg(vec![1, 2, 3])]),
            Message::Model(Answer {
                text: "Hello".into(),
                calls: vec![
                    ToolCall {
                        id: "1".into(),
                        name: "cut".into(),
                        input: Ok(json!({"at": 0.1})),
                    },
                    ToolCall {
                        id: "2".into(),
                        name: "cut".into(),
                        input: Err("{\"at".into()),
                    },
                ],
                tokens: Some(1000),
                original: Some(Original {
                    from: "a".into(),
                    blocks: vec![json!({"type": "thinking", "signature": "x"})],
                }),
                ..Answer::default()
            }),
            Message::Results(vec![ToolResult {
                call: "1".into(),
                text: "Done".repeat(10),
                pictures: vec![vec![9].into()],
                failed: false,
            }]),
        ];
        let saved = serde_json::to_string(&messages).unwrap();
        assert!(saved.contains("AQID"), "{saved}");
        let read: Vec<Message> = serde_json::from_str(&saved).unwrap();
        assert_eq!(read, messages);
        assert_eq!(tokens_in(&messages), 1000 + 1510);
        assert_eq!(tokens_in(&messages[..1]), 1500);
        assert_eq!(tokens_in(&[]), 0);
    }
}

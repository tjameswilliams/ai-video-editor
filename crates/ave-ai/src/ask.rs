//! One question to a model, with the answer read as it is written.

use std::borrow::Cow;
use std::fmt;
use std::future::poll_fn;
use std::task::Poll;
use std::time::Duration;

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use reqwest::{RequestBuilder, Response, StatusCode};
use serde_json::Value;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};
use uuid::Uuid;

use crate::message::{Answer, Ending, Message, Original, ToolCall};
use crate::settings::{Model, Protocol};
use crate::{anthropic, chat, responses};

/// Local models can be quiet for minutes while they read the question.
const SILENCE: Duration = Duration::from_secs(240);
const CONNECTING: Duration = Duration::from_secs(20);
/// Times a busy service is asked again.
pub(crate) const RETRIES: u32 = 3;
const LONGEST_WAIT: u64 = 60;
/// How long to wait for the length of a conversation after the answer is
/// complete. Not every service sends it.
const LENGTH: Duration = Duration::from_secs(2);

pub struct Request<'a> {
    /// The same for every question of a kind, which lets services reuse it.
    pub system: &'a str,
    /// Only ever added to, for the same reason.
    pub messages: &'a [Message],
    pub tools: &'a [Tool],
    /// Whether to take time to think, and to show the thoughts.
    pub thinks: bool,
}

#[derive(Clone)]
pub struct Tool {
    pub name: &'static str,
    pub description: Cow<'static, str>,
    /// What it takes, as a JSON schema.
    pub input: Value,
}

/// An answer that is still being written.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Partial<'a> {
    pub thoughts: &'a str,
    pub text: &'a str,
    /// The tool that it is writing the input for.
    pub tool: Option<&'a str>,
    /// How long the answer is, with the input of tools but not the thoughts.
    pub letters: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Error {
    Cancelled,
    /// The address cannot be used, or nothing answers there.
    Unreachable {
        address: String,
        reason: String,
    },
    Silent,
    /// The service answered with an error.
    Failed {
        status: u16,
        message: String,
    },
    /// The service's safety rules stopped the answer.
    Declined(String),
    /// The answer ended halfway or made no sense.
    Broken(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("Stopped"),
            Self::Unreachable { address, reason } => {
                write!(f, "Could not connect to {address}: {reason}")
            }
            Self::Silent => f.write_str("The model stopped answering"),
            Self::Failed { status: 401, .. } => {
                f.write_str("The API key was not accepted. Check it in the AI settings")
            }
            Self::Failed { status, message } => {
                write!(f, "The AI service answered with error {status}: {message}")
            }
            Self::Declined(reason) if reason.is_empty() => f.write_str("The model declined this"),
            Self::Declined(reason) => write!(f, "The model declined this: {reason}"),
            Self::Broken(reason) => write!(f, "The answer could not be read: {reason}"),
        }
    }
}

impl std::error::Error for Error {}

impl Error {
    /// Whether the model cannot look at pictures. Services word this differently.
    pub fn refuses_pictures(&self) -> bool {
        let Self::Failed { message, .. } = self else {
            return false;
        };
        let message = message.to_lowercase();
        let about_pictures = message.contains("image") || message.contains("vision");
        message.contains("image_url")
            || about_pictures && message.contains("not support")
            || message.contains("unknown variant") && message.contains("image")
    }

    /// Whether the service does not accept the thoughts in earlier answers,
    /// which happens when something before them was changed.
    pub fn refuses_thoughts(&self) -> bool {
        let Self::Failed { status, message } = self else {
            return false;
        };
        *status == 400 && message.contains("signature") && message.contains("thinking")
    }
}

/// Stops work from another thread.
#[derive(Clone)]
pub struct Cancel {
    own: watch::Sender<bool>,
    /// For a part of something larger, which can be a part itself.
    wholes: Vec<watch::Sender<bool>>,
}

impl Default for Cancel {
    fn default() -> Self {
        Self {
            own: watch::Sender::new(false),
            wholes: vec![],
        }
    }
}

impl Cancel {
    /// Stops only a part of the work, and also stops with the whole.
    pub fn part(&self) -> Self {
        let mut wholes = self.wholes.clone();
        wholes.push(self.own.clone());
        Self {
            wholes,
            ..Self::default()
        }
    }

    pub fn cancel(&self) {
        self.own.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.own.borrow() || self.wholes.iter().any(|whole| *whole.borrow())
    }

    /// Waits until the work is stopped.
    pub async fn cancelled(&self) {
        let sent = async |sender: &watch::Sender<bool>| {
            // This cannot fail: the sender is in `self`.
            _ = sender.subscribe().wait_for(|cancelled| *cancelled).await;
        };
        let all = self.wholes.iter().chain([&self.own]);
        let mut all: Vec<_> = all.map(|sender| Box::pin(sent(sender))).collect();
        poll_fn(|cx| {
            let is_sent = all.iter_mut().any(|one| one.as_mut().poll(cx).is_ready());
            if is_sent {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
    }
}

/// Asks a model something and waits for the answer. Call it from a thread that
/// may be busy for minutes. Cancelling also ends the connection, which stops
/// the model from writing on.
pub fn ask(
    model: &Model,
    key: &str,
    request: &Request<'_>,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Partial),
) -> Result<Answer, Error> {
    run(cancel, answer(model, key, request, progress))
}

/// Waits for work until it is done or people stop it.
pub(crate) fn run<T>(
    cancel: &Cancel,
    work: impl Future<Output = Result<T, Error>>,
) -> Result<T, Error> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| Error::Broken(e.to_string()))?;
    let done = runtime.block_on(async {
        tokio::select! {
            biased;
            () = cancel.cancelled() => Err(Error::Cancelled),
            done = work => done,
        }
    });
    // Looking up an address cannot be interrupted, and is not worth waiting for.
    runtime.shutdown_background();
    done
}

/// Connections to a service that can be quiet for so long.
pub(crate) fn client(silence: Duration) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(CONNECTING)
        .read_timeout(silence)
        // A redirect could send the key to another server.
        .redirect(reqwest::redirect::Policy::none())
        .build()
}

pub(crate) fn unreachable(model: &Model, e: reqwest::Error) -> Error {
    if e.is_timeout() && !e.is_connect() {
        return Error::Silent;
    }
    // The full address could hold a key, so it is not repeated.
    let e = e.without_url();
    let reason = if e.is_connect() {
        "nothing answers there".into()
    } else {
        e.to_string()
    };
    Error::Unreachable {
        address: model.address.clone(),
        reason,
    }
}

async fn answer(
    model: &Model,
    key: &str,
    request: &Request<'_>,
    progress: &mut dyn FnMut(Partial),
) -> Result<Answer, Error> {
    let (read, path, mut body): (fn(&Value, &mut Draft) -> _, _, _) = match model.speaks() {
        Protocol::Anthropic => (anthropic::read, "messages", anthropic::body(model, request)),
        Protocol::Responses => (
            responses::read,
            "responses",
            responses::body(model, request),
        ),
        _ => (chat::read, "chat/completions", chat::body(model, request)),
    };
    let address = model.address_of(path);
    let unreachable = |e| unreachable(model, e);
    let client = client(SILENCE).map_err(unreachable)?;

    let mut retries = 0;
    let mut response = loop {
        let post = client.post(&address).json(&body);
        let post = match model.speaks() {
            Protocol::Anthropic => anthropic::headers(post, model, key),
            _ => with_bearer(post, key),
        };
        let response = post.send().await.map_err(unreachable)?;
        let status = response.status();
        if status.is_success() {
            break response;
        }
        let wait = wait_before_retry(&response, retries);
        let message = message_in(&response.text().await.unwrap_or_default());
        let failed = Error::Failed {
            status: status.as_u16(),
            message,
        };
        if let Error::Failed { message, .. } = &failed
            && status == StatusCode::BAD_REQUEST
            && !failed.refuses_thoughts()
            && drop_unknown(&mut body, message)
        {
            continue;
        }
        match wait.filter(|_| is_busy(status) && retries < RETRIES) {
            Some(wait) => sleep(wait).await,
            None => return Err(failed),
        }
        retries += 1;
    };

    let mut draft = Draft::default();
    let mut lines = Lines::default();
    let mut shown = (0, 0);
    while !draft.is_over {
        let next = response.chunk();
        let chunk = if draft.is_done {
            let Ok(chunk) = timeout(LENGTH, next).await else {
                break;
            };
            chunk
        } else {
            next.await
        };
        let chunk = match chunk {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(_) if draft.is_done => break,
            Err(e) if e.is_timeout() => return Err(Error::Silent),
            Err(e) => return Err(Error::Broken(e.without_url().to_string())),
        };
        for event in lines.add(&chunk) {
            if event == "[DONE]" {
                (draft.is_done, draft.is_over) = (true, true);
                continue;
            }
            let event: Value = serde_json::from_str(&event)
                .map_err(|_| Error::Broken("the service sent something that is not JSON".into()))?;
            read(&event, &mut draft)?;
        }
        let now = draft.partial();
        if shown != (now.thoughts.len(), now.letters) {
            shown = (now.thoughts.len(), now.letters);
            progress(now);
        }
    }
    draft.finish(&model.address)
}

/// Whether asking again later can help.
pub(crate) fn is_busy(status: StatusCode) -> bool {
    status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error()
}

pub(crate) fn with_bearer(post: RequestBuilder, key: &str) -> RequestBuilder {
    if key.is_empty() {
        post
    } else {
        post.bearer_auth(key)
    }
}

/// How long to wait before asking again, or `None` if the service wants a
/// longer wait than people would accept.
pub(crate) fn wait_before_retry(response: &Response, retries: u32) -> Option<Duration> {
    let asked = response.headers().get("retry-after");
    let seconds = asked.and_then(|v| v.to_str().ok()?.parse().ok());
    let seconds: u64 = seconds.unwrap_or(2 << retries);
    (seconds <= LONGEST_WAIT).then(|| Duration::from_secs(seconds))
}

/// Settings that not every model knows, and what errors call them. They help,
/// but it works without.
const OPTIONAL: &[(&str, &str)] = &[
    ("temperature", "temperature"),
    ("reasoning_effort", "reasoning_effort"),
    ("enable_thinking", "enable_thinking"),
    ("stream_options", "stream_options"),
    ("include", "ncrypted content"),
    ("reasoning", "reasoning"),
    ("thinking", "thinking"),
    ("fallbacks", "fallbacks"),
    ("cache_control", "cache_control"),
];

/// Removes the optional setting that an error is about. Which models take which
/// settings changes with every release, so there is no list of them here.
fn drop_unknown(body: &mut Value, message: &str) -> bool {
    let Some(body) = body.as_object_mut() else {
        return false;
    };
    let unknown = OPTIONAL
        .iter()
        .find(|(name, words)| message.contains(words) && body.contains_key(*name));
    unknown.is_some_and(|(name, _)| body.remove(*name).is_some())
}

/// The readable part of an error answer.
pub(crate) fn message_in(body: &str) -> String {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let error = parsed.as_ref().and_then(|v| v.get("error").or(Some(v)));
    let message = error.and_then(|e| e.get("message").unwrap_or(e).as_str());
    let message = message.unwrap_or(body).trim();
    match message.char_indices().nth(500) {
        Some((end, _)) => format!("{}...", &message[..end]),
        None => message.to_string(),
    }
}

pub(crate) fn data_url(jpeg: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", BASE64_STANDARD.encode(jpeg))
}

/// The answer as far as it has been written.
#[derive(Default)]
pub(crate) struct Draft {
    pub text: String,
    pub thoughts: String,
    pub calls: Vec<DraftCall>,
    pub ending: Ending,
    pub tokens: Option<u64>,
    /// The parts of the answer to give back unchanged, if any.
    pub original: Vec<Value>,
    /// The answer is complete, though something about it may follow.
    pub is_done: bool,
    /// Nothing follows.
    pub is_over: bool,
}

pub(crate) struct DraftCall {
    /// Tells apart the calls that are being written.
    pub place: String,
    /// What the service calls this call.
    pub id: String,
    pub name: String,
    pub input: String,
}

/// How some local models start thinking in the middle of their answer.
const THINK: &str = "<think>";

impl Draft {
    /// The most recent call in this place.
    pub fn call(&mut self, place: &str) -> Option<&mut DraftCall> {
        self.calls.iter_mut().rev().find(|c| c.place == place)
    }

    pub fn start_call(&mut self, place: &str, id: &str, name: &str) {
        self.calls.push(DraftCall {
            place: place.into(),
            // Not every local server names its calls.
            id: if id.is_empty() { new_id() } else { id.into() },
            name: name.into(),
            input: String::new(),
        });
    }

    /// The thoughts and the answer itself.
    fn thoughts_and_text(&self) -> (&str, &str) {
        let thinks = self.text.trim_start().strip_prefix(THINK);
        match thinks.map(|rest| rest.split_once("</think>").unwrap_or((rest, ""))) {
            Some((thoughts, text)) => (thoughts.trim(), text.trim_start()),
            None => (&self.thoughts, &self.text),
        }
    }

    fn partial(&self) -> Partial<'_> {
        let (thoughts, text) = self.thoughts_and_text();
        let calls: usize = self.calls.iter().map(|c| c.input.len()).sum();
        Partial {
            thoughts,
            text,
            tool: self.calls.last().map(|c| c.name.as_str()),
            letters: text.len() + calls,
        }
    }

    fn finish(self, from: &str) -> Result<Answer, Error> {
        if !self.is_done {
            return Err(Error::Broken("it ended halfway".into()));
        }
        let (thoughts, text) = self.thoughts_and_text();
        let (thoughts, text) = (thoughts.to_string(), text.to_string());
        let finished = |call: DraftCall| ToolCall {
            input: input_of(&call.input),
            id: call.id,
            name: call.name,
        };
        Ok(Answer {
            text,
            thoughts,
            calls: self.calls.into_iter().map(finished).collect(),
            ending: self.ending,
            tokens: self.tokens,
            original: (!self.original.is_empty()).then(|| Original {
                from: from.into(),
                blocks: self.original,
            }),
        })
    }
}

/// What a model wrote for a tool, or the text if that is not an object.
pub(crate) fn input_of(text: &str) -> Result<Value, String> {
    let written = if text.trim().is_empty() { "{}" } else { text };
    let input = serde_json::from_str(written).ok().filter(Value::is_object);
    input.ok_or_else(|| text.to_string())
}

pub(crate) fn new_id() -> String {
    Uuid::new_v4().simple().to_string()
}

/// Starts a new paragraph, unless it is the first one.
pub(crate) fn new_paragraph(text: &mut String) {
    if !text.is_empty() {
        *text += "\n\n";
    }
}

/// Puts the events of a stream back together from the pieces that arrive.
#[derive(Default)]
struct Lines {
    rest: Vec<u8>,
}

impl Lines {
    fn add(&mut self, chunk: &[u8]) -> Vec<String> {
        self.rest.extend_from_slice(chunk);
        let Some(end) = self.rest.iter().rposition(|b| *b == b'\n') else {
            return Vec::new();
        };
        let lines: Vec<u8> = self.rest.drain(..=end).collect();
        String::from_utf8_lossy(&lines)
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(|data| data.trim().to_string())
            .filter(|data| !data.is_empty())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parts_of_parts_stop_with_the_whole() {
        let whole = Cancel::default();
        let (part, other) = (whole.part(), whole.part());
        let smallest = part.part();
        other.cancel();
        assert!(!whole.is_cancelled() && !smallest.is_cancelled());
        whole.cancel();
        assert!(part.is_cancelled() && smallest.is_cancelled());
        // This would wait forever otherwise.
        let stopped = run(&smallest, std::future::pending::<Result<(), Error>>());
        assert_eq!(stopped, Err(Error::Cancelled));
    }

    #[test]
    fn events_are_put_back_together() {
        let mut lines = Lines::default();
        let stream = "event: a\r\ndata: {\"x\":\"é\"}\r\n\r\n: ping\ndata:[DONE]\n\n";
        let one_by_one: Vec<String> = stream.bytes().flat_map(|b| lines.add(&[b])).collect();
        assert_eq!(one_by_one, ["{\"x\":\"é\"}", "[DONE]"]);
        assert_eq!(Lines::default().add(stream.as_bytes()), one_by_one);
    }

    #[test]
    fn errors_show_their_message() {
        assert_eq!(
            message_in(r#"{"error":{"message":"no such model"}}"#),
            "no such model"
        );
        assert_eq!(message_in(r#"{"error":"no such model"}"#), "no such model");
        assert_eq!(message_in(r#"{"message":"busy"}"#), "busy");
        assert_eq!(message_in("<html>"), "<html>");
        assert_eq!(message_in(&"é".repeat(600)).chars().count(), 503);
    }

    #[test]
    fn refused_pictures_are_recognized() {
        let failed = |message: &str| Error::Failed {
            status: 400,
            message: message.into(),
        };
        for message in [
            "unknown variant `image_url`, expected `text`",
            "This model does not support image input",
            "Vision is not supported",
        ] {
            assert!(failed(message).refuses_pictures(), "{message}");
        }
        assert!(!failed("temperature is not supported").refuses_pictures());
        assert!(!Error::Silent.refuses_pictures());
    }

    #[test]
    fn only_settings_the_error_names_are_dropped() {
        let mut body = json!({"model": "m", "temperature": 1, "reasoning_effort": "low"});
        assert!(drop_unknown(&mut body, "`temperature` is deprecated"));
        assert_eq!(body, json!({"model": "m", "reasoning_effort": "low"}));
        assert!(!drop_unknown(&mut body, "`temperature` is deprecated"));
        assert!(!drop_unknown(&mut body, "unknown model"));
    }

    #[test]
    fn thoughts_in_the_answer_are_kept_apart() {
        let split = |text: &str| {
            let draft = Draft {
                text: text.into(),
                ..Draft::default()
            };
            let (thoughts, text) = draft.thoughts_and_text();
            (thoughts.to_string(), text.to_string())
        };
        let is = |thoughts: &str, text: &str| (thoughts.to_string(), text.to_string());
        assert_eq!(split("\n<think>\nHm"), is("Hm", ""));
        assert_eq!(split("<think>\nHm\n</think>\n\nYes"), is("Hm", "Yes"));
        assert_eq!(split("Use <think>"), is("", "Use <think>"));
    }

    #[test]
    fn tools_only_get_objects() {
        assert_eq!(input_of(""), Ok(json!({})));
        assert_eq!(input_of("{\"a\": 1}"), Ok(json!({"a": 1})));
        assert_eq!(input_of("[1]"), Err("[1]".into()));
        assert_eq!(input_of("{\"a"), Err("{\"a".into()));
    }
}

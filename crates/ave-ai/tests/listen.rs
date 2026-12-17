//! Sends sound to a pretend service.

mod common;

use std::path::PathBuf;

use ave_ai::{Cancel, Error, Model, Protocol, listen};
use common::{Reply, Server};
use serde_json::{Value, json};

fn sound() -> PathBuf {
    // What is in it does not matter to the service.
    let path = std::env::temp_dir().join(format!("ave-listen-{}.flac", std::process::id()));
    std::fs::write(&path, "sound").unwrap();
    path
}

fn answer() -> Value {
    json!({"segments": [{"start": 0, "end": 1, "text": "Hello"}]})
}

#[test]
fn a_service_is_asked_for_words() {
    let server = Server::new(vec![Reply::json(&answer())]);
    let model = server.model(Protocol::Auto);
    let cancel = Cancel::default();
    let heard = listen(&model, "secret", &sound(), Some("de"), &cancel).unwrap();
    assert_eq!(heard.segments[0].text, "Hello");
    let asked = &server.asked.lock().unwrap()[0];
    assert_eq!(asked.path, "/v1/audio/transcriptions");
    assert!(asked.headers.contains("authorization: bearer secret"));
    assert_eq!(asked.body["model"], json!(["test-model"]));
    assert_eq!(asked.body["language"], json!(["de"]));
    assert_eq!(asked.body["response_format"], json!(["verbose_json"]));
    let both = json!(["word", "segment"]);
    assert_eq!(asked.body["timestamp_granularities[]"], both);
    assert!(asked.body["file"][0].as_str().unwrap().ends_with(".flac"));
}

#[test]
fn models_get_what_they_know() {
    let refused = Reply::error(400, "timestamp_granularities is not supported");
    let server = Server::new(vec![refused, Reply::json(&answer())]);
    let model = server.model(Protocol::Auto);
    let cancel = Cancel::default();
    listen(&model, "", &sound(), None, &cancel).unwrap();
    assert!(server.body(1).get("timestamp_granularities[]").is_none());

    let model = Model {
        model: "gpt-4o-transcribe-diarize".into(),
        ..model
    };
    listen(&model, "", &sound(), None, &cancel).unwrap();
    assert_eq!(server.body(2)["response_format"], json!(["diarized_json"]));
    assert_eq!(server.body(2)["chunking_strategy"], json!(["auto"]));
}

#[test]
fn problems_are_told() {
    let cancel = Cancel::default();
    let server = Server::new(vec![
        Reply {
            headers: "retry-after: 0\r\n",
            ..Reply::error(429, "slow down")
        },
        Reply::error(401, "no such key"),
        Reply::json(&json!({"text": "No times"})),
    ]);
    let model = server.model(Protocol::Auto);
    let failed = listen(&model, "", &sound(), None, &cancel);
    assert!(matches!(failed, Err(Error::Failed { status: 401, .. })));
    assert_eq!(server.count(), 2);
    let failed = listen(&model, "", &sound(), None, &cancel);
    assert!(matches!(failed, Err(Error::Broken(_))));
    cancel.cancel();
    let stopped = listen(&model, "", &sound(), None, &cancel);
    assert_eq!(stopped, Err(Error::Cancelled));
}

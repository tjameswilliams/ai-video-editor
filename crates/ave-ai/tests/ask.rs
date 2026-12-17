//! Asks a prepared service questions in every protocol.

mod common;

use std::thread;
use std::time::{Duration, Instant};

use ave_ai::{
    Answer, Cancel, Ending, Error, Message, Model, Part, Partial, Protocol, Request, Tool,
    ToolCall, ToolResult, ask,
};
use common::{Reply, Server};
use serde_json::{Value, json};

fn question() -> Message {
    Message::User(vec![Part::Text("Look".into()), Part::Jpeg(vec![1, 2, 3])])
}

fn ask_all(
    model: &Model,
    messages: &[Message],
    cancel: &Cancel,
    progress: &mut dyn FnMut(Partial),
) -> Result<Answer, Error> {
    let tool = Tool {
        name: "submit",
        description: "Hands it in".into(),
        input: json!({"type": "object"}),
    };
    let request = Request {
        system: "Be brief",
        messages,
        tools: &[tool],
        thinks: messages.len() > 1,
    };
    ask(model, "secret", &request, cancel, progress)
}

fn get(model: &Model) -> Result<Answer, Error> {
    ask_all(model, &[question()], &Cancel::default(), &mut |_| {})
}

/// Goes on after `answer`, and returns the question as the service got it.
fn go_on(server: &Server, protocol: Protocol, answer: Answer) -> Value {
    let results = answer.calls.iter().map(|call| ToolResult {
        call: call.id.clone(),
        text: "Done".into(),
        pictures: vec![vec![4].into()],
        failed: false,
    });
    let results = Message::Results(results.collect());
    let messages = [question(), Message::Model(answer), results];
    let model = server.model(protocol);
    ask_all(&model, &messages, &Cancel::default(), &mut |_| {}).unwrap();
    server.body(server.count() - 1)
}

fn submitted(answer: &Answer) {
    assert_eq!(answer.text, "Here it is");
    assert_eq!(answer.calls[0].id, "t");
    assert_eq!(answer.calls[0].name, "submit");
    assert_eq!(answer.calls[0].input, Ok(json!({"a": "é"})));
    assert_eq!(answer.ending, Ending::Finished);
    assert_eq!(answer.tokens, Some(120));
}

#[test]
fn anthropic() {
    let server = Server::new(vec![Reply::events(&[
        json!({"type": "message_start", "message":
            {"usage": {"input_tokens": 10, "cache_read_input_tokens": 90}}}),
        json!({"type": "content_block_start", "index": 0, "content_block":
            {"type": "thinking", "thinking": "", "signature": ""}}),
        json!({"type": "content_block_delta", "index": 0,
            "delta": {"type": "thinking_delta", "thinking": "Hm"}}),
        json!({"type": "content_block_delta", "index": 0,
            "delta": {"type": "signature_delta", "signature": "xyz"}}),
        json!({"type": "content_block_start", "index": 1, "content_block":
            {"type": "text", "text": ""}}),
        json!({"type": "content_block_delta", "index": 1,
            "delta": {"type": "text_delta", "text": "Here it is"}}),
        json!({"type": "content_block_start", "index": 2,
            "content_block": {"type": "tool_use", "id": "t", "name": "submit", "input": {}}}),
        json!({"type": "content_block_delta", "index": 2,
            "delta": {"type": "input_json_delta", "partial_json": "{\"a\":"}}),
        json!({"type": "content_block_delta", "index": 2,
            "delta": {"type": "input_json_delta", "partial_json": "\"é\"}"}}),
        json!({"type": "content_block_stop", "index": 2}),
        json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 20}}),
        json!({"type": "message_stop"}),
    ])]);
    let answer = get(&server.model(Protocol::Anthropic)).unwrap();
    submitted(&answer);
    assert_eq!(answer.thoughts, "Hm");

    let asked = server.asked.lock().unwrap();
    assert_eq!(asked[0].path, "/v1/messages");
    assert!(asked[0].headers.contains("x-api-key: secret"));
    assert!(asked[0].headers.contains("anthropic-version: 2026-10-21"));
    let body = &asked[0].body;
    assert_eq!(body["system"][0]["text"], "Be brief");
    assert_eq!(body["messages"][0]["content"][1]["source"]["data"], "AQID");
    assert_eq!(body["tools"][0]["input_schema"], json!({"type": "object"}));
    // Only Anthropic itself knows these.
    assert!(body.get("fallbacks").is_none());
    assert!(body["tools"][0].get("eager_input_streaming").is_none());
    drop(asked);

    // What it thought goes back untouched.
    let body = go_on(&server, Protocol::Anthropic, answer);
    let expected = json!([
        {"type": "thinking", "thinking": "Hm", "signature": "xyz"},
        {"type": "text", "text": "Here it is"},
        {"type": "tool_use", "id": "t", "name": "submit", "input": {"a": "é"}},
    ]);
    assert_eq!(
        body["messages"][1],
        json!({"role": "assistant", "content": expected})
    );
    let result = &body["messages"][2]["content"][0];
    assert_eq!(result["tool_use_id"], "t");
    assert_eq!(result["content"][1]["source"]["data"], "BA==");
}

#[test]
fn answers_of_other_services_can_be_continued() {
    let server = Server::new(vec![Reply::events(&[
        json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
        json!({"type": "message_stop"}),
    ])]);
    let mut answer = Answer::default();
    answer.text = "Look \n".into();
    answer.calls.push(ToolCall {
        id: "t".into(),
        name: "submit".into(),
        input: Err("{\"a".into()),
    });
    let body = go_on(&server, Protocol::Anthropic, answer);
    let expected = json!([
        {"type": "text", "text": "Look"},
        {"type": "tool_use", "id": "t", "name": "submit", "input": {"INVALID_JSON": "{\"a"}},
    ]);
    assert_eq!(body["messages"][1]["content"], expected);
}

#[test]
fn chat() {
    let piece = |delta: Value| json!({"choices": [{"delta": delta}]});
    let call = |call: Value| piece(json!({"tool_calls": [call]}));
    let server = Server::new(vec![Reply::events(&[
        piece(json!({"role": "assistant", "reasoning_content": "Hm"})),
        piece(json!({"content": "Here it is"})),
        call(
            json!({"index": 0, "id": "t", "function": {"name": "submit", "arguments": ""},
            "extra_content": {"signature": "s"}}),
        ),
        call(json!({"index": 0, "function": {"arguments": "{\"a\":"}})),
        call(json!({"index": 0, "id": "t", "function": {"arguments": "\"é\"}"}})),
        // A server that numbers every call 0.
        call(json!({"index": 0, "id": "y", "function": {"name": "more", "arguments": "{\"b"}})),
        json!({"choices": [{"delta": {}, "finish_reason": "tool_calls"}]}),
        json!({"choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 20}}),
    ])]);
    let answer = get(&server.model(Protocol::Auto)).unwrap();
    submitted(&answer);
    assert_eq!(answer.thoughts, "Hm");
    assert_eq!(answer.calls[1].name, "more");
    assert_eq!(answer.calls[1].input, Err("{\"b".into()));

    let asked = server.asked.lock().unwrap();
    assert_eq!(asked[0].path, "/v1/chat/completions");
    assert!(asked[0].headers.contains("authorization: bearer secret"));
    let picture = &asked[0].body["messages"][1]["content"][1]["image_url"]["url"];
    assert_eq!(picture, "data:image/jpeg;base64,AQID");
    assert!(asked[0].body.get("temperature").is_none());
    drop(asked);

    let body = go_on(&server, Protocol::Auto, answer);
    let said = &body["messages"][2];
    assert_eq!(said["content"], "Here it is");
    let call = &said["tool_calls"][0];
    assert_eq!(call["function"]["arguments"], "{\"a\":\"é\"}");
    assert_eq!(call["extra_content"]["signature"], "s");
    assert!(said["tool_calls"][1].get("extra_content").is_none());
    assert_eq!(
        body["messages"][3],
        json!({"role": "tool", "tool_call_id": "t", "content": "Done"})
    );
    // Pictures come after all results.
    assert_eq!(body["messages"][5]["role"], "user");
    assert_eq!(body["messages"][5]["content"][1]["type"], "image_url");
    assert!(body.get("enable_thinking").is_none());
}

#[test]
fn a_service_that_never_says_how_long_the_conversation_is() {
    let end = json!({"choices": [{"delta": {"content": "Yes"}, "finish_reason": "stop"}]});
    let server = Server::new(vec![Reply {
        hangs: true,
        ..Reply::events(&[end])
    }]);
    let started = Instant::now();
    let answer = get(&server.model(Protocol::Chat)).unwrap();
    assert_eq!((answer.text.as_str(), answer.tokens), ("Yes", None));
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn responses() {
    let item = |kind: &str, arguments: &str| {
        json!({"type": kind, "output_index": 1, "item":
            {"type": "function_call", "call_id": "t", "name": "submit", "arguments": arguments}})
    };
    let server = Server::new(vec![Reply::events(&[
        json!({"type": "response.output_text.delta", "output_index": 0, "delta": "Here it is"}),
        item("response.output_item.added", ""),
        json!({"type": "response.function_call_arguments.delta", "output_index": 1, "delta": "{"}),
        item("response.output_item.done", "{\"a\":\"é\"}"),
        json!({"type": "response.output_item.done", "output_index": 2, "item":
            {"type": "reasoning", "id": "lost"}}),
        json!({"type": "response.output_item.done", "output_index": 3, "item":
            {"type": "reasoning", "encrypted_content": "e"}}),
        json!({"type": "response.completed", "response": {"usage": {"total_tokens": 120}}}),
    ])]);
    let answer = get(&server.model(Protocol::Responses)).unwrap();
    submitted(&answer);
    let asked = server.asked.lock().unwrap();
    assert_eq!(asked[0].path, "/v1/responses");
    assert_eq!(asked[0].body["input"][1]["content"][0]["text"], "Look");
    drop(asked);

    let body = go_on(&server, Protocol::Responses, answer);
    let kinds = body["input"].as_array().unwrap().iter();
    let kinds: Vec<_> = kinds.map(|i| i["type"].as_str().unwrap_or("-")).collect();
    let expected = [
        "-",
        "-",
        "function_call",
        "reasoning",
        "function_call_output",
        "-",
    ];
    assert_eq!(kinds, expected);
    assert_eq!(body["input"][4]["call_id"], "t");
}

#[test]
fn unknown_settings_are_dropped_and_busy_services_asked_again() {
    let busy = Reply {
        headers: "retry-after: 0\r\n",
        ..Reply::error(429, "busy")
    };
    let server = Server::new(vec![
        Reply::error(400, "Unsupported parameter: 'temperature'"),
        Reply::error(400, "reasoning_effort: extra inputs are not permitted"),
        busy,
        Reply::chat("ok", &[]),
    ]);
    let model = Model {
        temperature: Some(0.5),
        ..server.model(Protocol::Chat)
    };
    assert_eq!(get(&model).unwrap().text, "ok");
    assert_eq!(server.body(0)["temperature"], 0.5);
    let last = server.body(3);
    assert!(last.get("temperature").is_none() && last.get("reasoning_effort").is_none());
    assert_eq!(last["enable_thinking"], false);
}

#[test]
fn long_waits_and_lasting_errors_are_reported() {
    let later = Reply {
        headers: "retry-after: 3600\r\n",
        ..Reply::error(429, "come back")
    };
    let server = Server::new(vec![later]);
    let failed = |status, message: &str| {
        Err(Error::Failed {
            status,
            message: message.into(),
        })
    };
    assert_eq!(get(&server.model(Protocol::Chat)), failed(429, "come back"));
    assert_eq!(server.count(), 1);

    let again = Reply {
        headers: "retry-after: 0\r\n",
        ..Reply::error(503, "down")
    };
    let server = Server::new(vec![again]);
    assert_eq!(get(&server.model(Protocol::Chat)), failed(503, "down"));
    assert_eq!(server.count(), 4);

    let server = Server::new(vec![Reply::error(401, "Incorrect key: sec***")]);
    let error = get(&server.model(Protocol::Anthropic)).unwrap_err();
    assert!(!error.to_string().contains("sec*"), "{error}");
}

#[test]
fn redirects_are_not_followed() {
    let headers = "location: http://127.0.0.1:9/\r\n";
    let server = Server::new(vec![Reply {
        headers,
        ..Reply::error(307, "moved")
    }]);
    let error = get(&server.model(Protocol::Anthropic)).unwrap_err();
    assert!(
        matches!(error, Error::Failed { status: 307, .. }),
        "{error}"
    );
}

#[test]
fn answers_that_end_badly_are_not_used() {
    let chat = |event: Value| {
        let server = Server::new(vec![Reply::events(&[event])]);
        get(&server.model(Protocol::Chat))
    };
    let half = chat(json!({"choices": [{"delta": {"content": "Her"}}]}));
    assert!(matches!(half, Err(Error::Broken(_))), "{half:?}");
    let failed = chat(json!({"error": {"message": "out of memory"}}));
    assert_eq!(failed, Err(Error::Broken("out of memory".into())));
    let long = chat(json!({"choices": [{"delta": {"content": "Her"}, "finish_reason": "length"}]}));
    assert_eq!(long.unwrap().ending, Ending::CutOff);

    let declined = json!({"type": "message_delta", "delta":
        {"stop_reason": "refusal", "stop_details": {"explanation": "Not this"}}});
    let server = Server::new(vec![Reply::events(&[declined])]);
    let answer = get(&server.model(Protocol::Anthropic));
    assert_eq!(answer, Err(Error::Declined("Not this".into())));
}

#[test]
fn nothing_there() {
    let model = Model {
        address: "http://127.0.0.1:9/v1".into(),
        ..Model::default()
    };
    let error = get(&model).unwrap_err().to_string();
    assert_eq!(
        error,
        "Could not connect to http://127.0.0.1:9/v1: nothing answers there"
    );
    let model = Model {
        address: "not an address".into(),
        ..Model::default()
    };
    assert!(matches!(get(&model), Err(Error::Unreachable { .. })));
}

#[test]
fn stopping_ends_the_connection_at_once() {
    let start = Reply::events(&[json!({"choices": [{"delta": {"content": "Her"}}]})]);
    let server = Server::new(vec![Reply {
        hangs: true,
        ..start
    }]);
    let cancel = Cancel::default();
    let mut seen = Vec::new();
    let started = Instant::now();
    let answer = ask_all(
        &server.model(Protocol::Chat),
        &[question()],
        &cancel,
        &mut |p| {
            seen.push(p.text.to_string());
            let cancel = cancel.clone();
            thread::spawn(move || cancel.cancel());
        },
    );
    assert_eq!(answer, Err(Error::Cancelled));
    assert_eq!(seen, ["Her"]);
    assert!(started.elapsed() < Duration::from_secs(5));
    while *server.hung_up.lock().unwrap() == 0 {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "still connected"
        );
        thread::sleep(Duration::from_millis(5));
    }
    // Once stopped, nothing more is asked.
    let answer = ask_all(
        &server.model(Protocol::Chat),
        &[question()],
        &cancel,
        &mut |_| {},
    );
    assert_eq!(answer, Err(Error::Cancelled));
    assert_eq!(server.count(), 1);
}

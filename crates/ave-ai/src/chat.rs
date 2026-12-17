//! The `chat/completions` API that most services and local servers offer.

use serde_json::{Value, json};

use crate::ask::{Draft, Error, Request, data_url, message_in};
use crate::message::{Answer, Ending, Message, Part, ToolResult};
use crate::settings::Model;

/// Some local servers refuse more than fits in the model.
pub const MOST_OUTPUT: u32 = 16_384;

pub fn body(model: &Model, request: &Request) -> Value {
    let mut messages = vec![json!({"role": "system", "content": request.system})];
    for message in request.messages {
        match message {
            Message::User(parts) => {
                messages.push(json!({"role": "user", "content": content(parts)}));
            }
            Message::Model(answer) => messages.push(said(model, answer)),
            Message::Results(results) => {
                messages.extend(results.iter().map(|result| {
                    json!({"role": "tool", "tool_call_id": result.call, "content": result.text})
                }));
                if let Some(parts) = pictures_in(results) {
                    messages.push(json!({"role": "user", "content": content(&parts)}));
                }
            }
        }
    }
    let mut body = json!({
        "model": model.model,
        "max_tokens": model.max_output.unwrap_or(MOST_OUTPUT),
        "stream": true,
        "stream_options": {"include_usage": true},
        "messages": messages,
    });
    if !request.thinks {
        // Two ways to ask for the same: local models can think for minutes
        // about every line of code.
        body["enable_thinking"] = false.into();
        body["reasoning_effort"] = "low".into();
    }
    if let Some(temperature) = model.temperature {
        body["temperature"] = temperature.into();
    }
    if !request.tools.is_empty() {
        let tool = |tool: &crate::Tool| {
            json!({"type": "function", "function": {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.input,
            }})
        };
        body["tools"] = request.tools.iter().map(tool).collect();
    }
    body
}

fn content(parts: &[Part]) -> Value {
    let part = |part: &Part| match part {
        Part::Text(text) => json!({"type": "text", "text": text}),
        Part::Jpeg(jpeg) => json!({"type": "image_url", "image_url": {"url": data_url(jpeg)}}),
    };
    // Not every server takes a list, so plain words are sent as words.
    let words: Option<Vec<&str>> = parts
        .iter()
        .map(|part| match part {
            Part::Text(text) => Some(text.as_str()),
            Part::Jpeg(_) => None,
        })
        .collect();
    match words {
        Some(words) => words.join("\n\n").into(),
        None => parts.iter().map(part).collect(),
    }
}

/// Tools can only answer with words here, so people show the pictures.
pub fn pictures_in(results: &[ToolResult]) -> Option<Vec<Part>> {
    let pictures = results.iter().flat_map(|r| &r.pictures);
    let pictures: Vec<Part> = pictures.map(|p| Part::Jpeg(p.jpeg.clone())).collect();
    let words = Part::Text("The pictures that the tools gave:".into());
    (!pictures.is_empty()).then(|| [vec![words], pictures].concat())
}

fn said(model: &Model, answer: &Answer) -> Value {
    let mut message = json!({"role": "assistant", "content": answer.text});
    let extras = answer.original_from(&model.address).unwrap_or_default();
    let calls = answer.calls.iter().enumerate().map(|(i, call)| {
        let input = call.valid_input().to_string();
        let mut value = json!({
            "id": call.id,
            "type": "function",
            "function": {"name": call.name, "arguments": input},
        });
        if let Some(extra) = extras.get(i).filter(|extra| !extra.is_null()) {
            value["extra_content"] = extra.clone();
        }
        value
    });
    let calls: Vec<Value> = calls.collect();
    if !calls.is_empty() {
        message["tool_calls"] = calls.into();
    }
    message
}

pub fn read(event: &Value, draft: &mut Draft) -> Result<(), Error> {
    if event.get("error").is_some_and(|e| !e.is_null()) {
        return Err(Error::Broken(message_in(&event.to_string())));
    }
    let used = &event["usage"];
    if let (Some(read), Some(written)) = (
        used["prompt_tokens"].as_u64(),
        used["completion_tokens"].as_u64(),
    ) {
        draft.tokens = Some(read + written);
        // Some services count along with every piece, others only at the end.
        draft.is_over = draft.is_done;
    }
    let choice = &event["choices"][0];
    let delta = &choice["delta"];
    draft.text += delta["content"].as_str().unwrap_or_default();
    for name in ["reasoning_content", "reasoning"] {
        if let Some(thoughts) = delta[name].as_str() {
            draft.thoughts += thoughts;
            break;
        }
    }
    for piece in delta["tool_calls"].as_array().into_iter().flatten() {
        let index = piece["index"].to_string();
        let name = piece["function"]["name"].as_str().unwrap_or_default();
        let id = piece["id"].as_str().unwrap_or_default();
        // Some servers number every call 0, so a new id also starts a new call.
        let known = draft
            .calls
            .iter()
            .rposition(|c| c.place == index && (id.is_empty() || c.id == id));
        let known = known.unwrap_or_else(|| {
            draft.start_call(&index, id, name);
            draft.calls.len() - 1
        });
        let input = &piece["function"]["arguments"];
        draft.calls[known].input += &match input {
            Value::String(text) => text.clone(),
            Value::Null => String::new(),
            whole => whole.to_string(),
        };
        // Google's models refuse to go on without this.
        let extra = &piece["extra_content"];
        if !extra.is_null() {
            draft.original.resize(draft.calls.len(), Value::Null);
            draft.original[known] = extra.clone();
        }
    }
    match choice["finish_reason"].as_str() {
        Some("length") => draft.ending = Ending::CutOff,
        Some("content_filter") => return Err(Error::Declined(String::new())),
        _ => {}
    }
    if choice["finish_reason"].is_string() {
        draft.is_done = true;
    }
    Ok(())
}

//! The Messages API of Anthropic.

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use reqwest::RequestBuilder;
use serde_json::{Value, json};

use crate::ask::{Draft, Error, Request, input_of, new_paragraph};
use crate::message::{Answer, Ending, Message, Part, ToolCall, ToolResult, valid_input};
use crate::settings::Model;

const VERSION: &str = "2026-10-21";
const FALLBACKS: &str = "server-side-fallback-2026-07-01";
/// Thinking counts too, and scripts can be long.
const MOST_OUTPUT: u32 = 32_000;

/// Models whose safety rules sometimes stop harmless requests. The service can
/// then pass the question on to another model itself.
fn has_fallbacks(model: &Model) -> bool {
    let name = model.model.as_str();
    let names = ["claude-fable-5", "claude-opus-5", "claude-sonnet-5-5"];
    model.is_anthropic() && names.iter().any(|n| name.starts_with(n))
}

pub fn headers(post: RequestBuilder, model: &Model, key: &str) -> RequestBuilder {
    let post = post
        .header("anthropic-version", VERSION)
        .header("x-api-key", key);
    if has_fallbacks(model) {
        post.header("anthropic-beta", FALLBACKS)
    } else {
        post
    }
}

/// The temperature is left out: this version of the service refuses it.
pub fn body(model: &Model, request: &Request) -> Value {
    let message = |message: &Message| match message {
        Message::User(parts) => {
            let content: Vec<Value> = parts.iter().map(part).collect();
            json!({"role": "user", "content": content})
        }
        Message::Model(answer) => json!({"role": "assistant", "content": blocks(model, answer)}),
        Message::Results(results) => {
            let content: Vec<Value> = results.iter().map(result).collect();
            json!({"role": "user", "content": content})
        }
    };
    let messages: Vec<Value> = request.messages.iter().map(message).collect();
    let mut body = json!({
        "model": model.model,
        "max_tokens": model.max_output.unwrap_or(MOST_OUTPUT),
        "stream": true,
        "system": [{
            "type": "text",
            "text": request.system,
            "cache_control": {"type": "ephemeral"},
        }],
        "messages": messages,
    });
    if !request.tools.is_empty() {
        let tool = |tool: &crate::Tool| {
            let mut value = json!({
                "name": tool.name,
                "description": tool.description,
                "input_schema": tool.input,
            });
            // Sends long inputs as they are written. Other services that speak
            // this protocol may not know it.
            if model.is_anthropic() {
                value["eager_input_streaming"] = true.into();
            }
            value
        };
        body["tools"] = request.tools.iter().map(tool).collect();
    }
    if has_fallbacks(model) {
        body["fallbacks"] = "default".into();
    }
    if request.thinks && model.is_anthropic() {
        body["thinking"] = json!({"type": "adaptive", "display": "summarized"});
        // The next question repeats everything up to here.
        body["cache_control"] = json!({"type": "ephemeral"});
    }
    body
}

fn part(part: &Part) -> Value {
    match part {
        Part::Text(text) => json!({"type": "text", "text": text}),
        Part::Jpeg(jpeg) => picture(jpeg),
    }
}

fn picture(jpeg: &[u8]) -> Value {
    json!({"type": "image", "source": {
        "type": "base64",
        "media_type": "image/jpeg",
        "data": BASE64_STANDARD.encode(jpeg),
    }})
}

fn blocks(model: &Model, answer: &Answer) -> Vec<Value> {
    if let Some(original) = answer.original_from(&model.address) {
        return original.to_vec();
    }
    let call = |call: &ToolCall| {
        json!({
            "type": "tool_use",
            "id": call.id,
            "name": call.name,
            "input": call.valid_input(),
        })
    };
    // Empty text is refused.
    let text = (!answer.text.trim().is_empty())
        .then(|| json!({"type": "text", "text": answer.text.trim_end()}));
    text.into_iter()
        .chain(answer.calls.iter().map(call))
        .collect()
}

fn result(result: &ToolResult) -> Value {
    let mut content = vec![json!({"type": "text", "text": result.text})];
    content.extend(result.pictures.iter().map(|p| picture(&p.jpeg)));
    json!({
        "type": "tool_result",
        "tool_use_id": result.call,
        "content": content,
        "is_error": result.failed,
    })
}

pub fn read(event: &Value, draft: &mut Draft) -> Result<(), Error> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
    let index = event["index"].to_string();
    match event["type"].as_str().unwrap_or_default() {
        "message_start" => {
            let used = &event["message"]["usage"];
            let parts = [
                "input_tokens",
                "cache_creation_input_tokens",
                "cache_read_input_tokens",
            ];
            let parts = parts.iter().filter_map(|part| used[*part].as_u64());
            draft.tokens = Some(parts.sum()).filter(|tokens| *tokens > 0);
        }
        "content_block_start" => {
            let block = &event["content_block"];
            match block["type"].as_str().unwrap_or_default() {
                "tool_use" => draft.start_call(&index, &text(&block["id"]), &text(&block["name"])),
                "text" => new_paragraph(&mut draft.text),
                "thinking" => new_paragraph(&mut draft.thoughts),
                _ => {}
            }
            draft.original.push(block.clone());
        }
        "content_block_delta" => {
            let delta = &event["delta"];
            let mut add = |field: &str, words: &str| {
                if let Some(block) = draft.original.last_mut() {
                    block[field] = (text(&block[field]) + words).into();
                }
            };
            match delta["type"].as_str().unwrap_or_default() {
                "text_delta" => {
                    let words = text(&delta["text"]);
                    add("text", &words);
                    draft.text += &words;
                }
                "thinking_delta" => {
                    let words = text(&delta["thinking"]);
                    add("thinking", &words);
                    draft.thoughts += &words;
                }
                "signature_delta" => add("signature", &text(&delta["signature"])),
                "input_json_delta" => {
                    if let Some(call) = draft.call(&index) {
                        call.input += &text(&delta["partial_json"]);
                    }
                }
                _ => {}
            }
        }
        "content_block_stop" => {
            if let Some(call) = draft.call(&index) {
                let input = valid_input(&input_of(&call.input));
                if let Some(block) = draft.original.last_mut() {
                    block["input"] = input;
                }
            }
        }
        "message_delta" => {
            if let Some(written) = event["usage"]["output_tokens"].as_u64() {
                draft.tokens = draft.tokens.map(|read| read + written);
            }
            match event["delta"]["stop_reason"].as_str() {
                Some("max_tokens" | "model_context_window_exceeded") => {
                    draft.ending = Ending::CutOff;
                }
                Some("refusal") => {
                    let details = &event["delta"]["stop_details"]["explanation"];
                    return Err(Error::Declined(text(details)));
                }
                _ => {}
            }
        }
        "message_stop" => (draft.is_done, draft.is_over) = (true, true),
        "error" => return Err(Error::Broken(text(&event["error"]["message"]))),
        _ => {}
    }
    Ok(())
}

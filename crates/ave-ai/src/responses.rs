//! The Responses API of OpenAI. Its newer models refuse tools anywhere else.

use serde_json::{Value, json};

use crate::ask::{Draft, Error, Request, data_url, new_paragraph};
use crate::chat::{MOST_OUTPUT, pictures_in};
use crate::message::{Answer, Ending, Message, Part};
use crate::settings::Model;

pub fn body(model: &Model, request: &Request) -> Value {
    let mut input = vec![json!({"role": "system", "content": request.system})];
    let user = |parts: &[Part]| {
        let content: Vec<Value> = parts.iter().map(part).collect();
        json!({"role": "user", "content": content})
    };
    for message in request.messages {
        match message {
            Message::User(parts) => input.push(user(parts)),
            Message::Model(answer) => input.extend(said(model, answer)),
            Message::Results(results) => {
                input.extend(results.iter().map(|result| {
                    json!({
                        "type": "function_call_output",
                        "call_id": result.call,
                        "output": result.text,
                    })
                }));
                input.extend(pictures_in(results).map(|parts| user(&parts)));
            }
        }
    }
    let mut body = json!({
        "model": model.model,
        "max_output_tokens": model.max_output.unwrap_or(MOST_OUTPUT),
        "stream": true,
        // Nothing has to be kept on their side.
        "store": false,
        "input": input,
        "reasoning": {"effort": "low"},
    });
    if request.thinks {
        body["reasoning"] = json!({"summary": "auto"});
        // Its thoughts, for it to read again in the next question.
        body["include"] = json!(["reasoning.encrypted_content"]);
    }
    if let Some(temperature) = model.temperature {
        body["temperature"] = temperature.into();
    }
    if !request.tools.is_empty() {
        let tool = |tool: &crate::Tool| {
            json!({
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.input,
                // Otherwise settings that may be left out are not allowed.
                "strict": false,
            })
        };
        body["tools"] = request.tools.iter().map(tool).collect();
    }
    body
}

fn part(part: &Part) -> Value {
    match part {
        Part::Text(text) => json!({"type": "input_text", "text": text}),
        Part::Jpeg(jpeg) => json!({"type": "input_image", "image_url": data_url(jpeg)}),
    }
}

fn said(model: &Model, answer: &Answer) -> Vec<Value> {
    if let Some(original) = answer.original_from(&model.address) {
        return original.to_vec();
    }
    let text = (!answer.text.is_empty()).then(|| {
        let content = json!([{"type": "output_text", "text": answer.text}]);
        json!({"type": "message", "role": "assistant", "content": content})
    });
    let calls = answer.calls.iter().map(|call| {
        json!({
            "type": "function_call",
            "call_id": call.id,
            "name": call.name,
            "arguments": call.valid_input().to_string(),
        })
    });
    text.into_iter().chain(calls).collect()
}

pub fn read(event: &Value, draft: &mut Draft) -> Result<(), Error> {
    let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
    let index = event["output_index"].to_string();
    let item = &event["item"];
    match event["type"].as_str().unwrap_or_default() {
        "response.output_text.delta" => draft.text += &text(&event["delta"]),
        "response.reasoning_summary_part.added" => new_paragraph(&mut draft.thoughts),
        "response.reasoning_summary_text.delta" => draft.thoughts += &text(&event["delta"]),
        "response.output_item.added" if item["type"] == "message" => {
            new_paragraph(&mut draft.text);
        }
        "response.output_item.added" if item["type"] == "function_call" => {
            draft.start_call(&index, &text(&item["call_id"]), &text(&item["name"]));
        }
        "response.function_call_arguments.delta" => {
            if let Some(call) = draft.call(&index) {
                call.input += &text(&event["delta"]);
            }
        }
        "response.output_item.done" => {
            if item["type"] == "function_call"
                && let Some(call) = draft.call(&index)
            {
                call.input = text(&item["arguments"]);
            }
            // Thoughts that cannot be read back would be looked up there, where
            // nothing is kept.
            if item["type"] != "reasoning" || item["encrypted_content"].is_string() {
                draft.original.push(item.clone());
            }
        }
        "response.refusal.done" => return Err(Error::Declined(text(&event["refusal"]))),
        "response.completed" => {
            draft.tokens = event["response"]["usage"]["total_tokens"].as_u64();
            (draft.is_done, draft.is_over) = (true, true);
        }
        "response.incomplete" => {
            if event["response"]["incomplete_details"]["reason"] == "content_filter" {
                return Err(Error::Declined(String::new()));
            }
            draft.ending = Ending::CutOff;
            (draft.is_done, draft.is_over) = (true, true);
        }
        "response.failed" => {
            return Err(Error::Broken(text(&event["response"]["error"]["message"])));
        }
        "error" => return Err(Error::Broken(text(&event["message"]))),
        _ => {}
    }
    Ok(())
}

//! What tools take: describing it to models, and checking what they give.

use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

/// Describes an object. Fields whose name ends in `*` are needed.
pub fn object(fields: &[(&str, Value)]) -> Value {
    let name = |field: &str| field.trim_end_matches('*').to_string();
    let needed: Vec<String> = fields
        .iter()
        .filter(|(field, _)| field.ends_with('*'))
        .map(|(field, _)| name(field))
        .collect();
    let fields: Map<String, Value> = fields
        .iter()
        .map(|(field, schema)| (name(field), schema.clone()))
        .collect();
    json!({"type": "object", "properties": fields, "required": needed})
}

pub fn text(about: &str) -> Value {
    json!({"type": "string", "description": about})
}

pub fn number(about: &str) -> Value {
    json!({"type": "number", "description": about})
}

pub fn switch(about: &str) -> Value {
    json!({"type": "boolean", "description": about})
}

pub fn one_of(about: &str, options: &[&str]) -> Value {
    json!({"type": "string", "enum": options, "description": about})
}

pub fn list(about: &str, items: Value) -> Value {
    json!({"type": "array", "items": items, "description": about})
}

/// Any object, such as the settings of a graphic.
pub fn settings(about: &str) -> Value {
    json!({"type": "object", "description": about})
}

/// Checks what a model gave against the description. Harmless mistakes, such
/// as a number in quotes, are repaired.
pub fn check(given: Value, schema: &Value) -> Result<Value, String> {
    checked(given, schema, "")
}

pub fn parse<T: DeserializeOwned>(input: Value) -> Result<T, String> {
    serde_json::from_value(input).map_err(|e| e.to_string())
}

fn checked(given: Value, schema: &Value, path: &str) -> Result<Value, String> {
    let wanted = schema["type"].as_str().unwrap_or_default();
    // Models without much practice put everything in quotes.
    let given = match &given {
        Value::String(text) if wanted != "string" => {
            serde_json::from_str(text.trim()).unwrap_or(given)
        }
        Value::Number(number) if wanted == "string" => number.to_string().into(),
        _ => given,
    };
    let wrong = |what: &str| format!("`{path}` has to be {what}, not {given}");
    match wanted {
        "number" if !given.is_number() => Err(wrong("a number")),
        "boolean" if !given.is_boolean() => Err(wrong("true or false")),
        "string" => {
            let Some(text) = given.as_str() else {
                return Err(wrong("text"));
            };
            let Some(options) = schema["enum"].as_array() else {
                return Ok(given);
            };
            let mut options = options.iter().filter_map(Value::as_str);
            let same = |option: &&str| option.eq_ignore_ascii_case(text);
            match options.clone().find(same) {
                Some(option) => Ok(option.into()),
                None => {
                    let first = options.next().unwrap_or_default().to_string();
                    let all = options.fold(first, |all, option| all + ", " + option);
                    Err(wrong(&format!("one of {all}")))
                }
            }
        }
        "array" => {
            // One thing instead of a list of one.
            let items = match given {
                Value::Array(items) => items,
                single => vec![single],
            };
            let items = items.into_iter().enumerate();
            items
                .map(|(i, item)| checked(item, &schema["items"], &format!("{path}[{i}]")))
                .collect()
        }
        "object" => {
            let Value::Object(given) = given else {
                return Err(wrong("an object"));
            };
            let Some(fields) = schema["properties"].as_object() else {
                return Ok(given.into());
            };
            let inside = |name: &str| match path {
                "" => name.to_string(),
                path => format!("{path}.{name}"),
            };
            let mut result = Map::new();
            for (name, value) in given {
                let Some(schema) = fields.get(&name) else {
                    let mut known: Vec<&str> = fields.keys().map(String::as_str).collect();
                    known.sort_unstable();
                    return Err(format!(
                        "There is no `{}`. There are: {}",
                        inside(&name),
                        known.join(", ")
                    ));
                };
                if !value.is_null() {
                    let value = checked(value, schema, &inside(&name))?;
                    result.insert(name, value);
                }
            }
            let needed = schema["required"].as_array().into_iter().flatten();
            let mut missing = needed
                .filter_map(Value::as_str)
                .filter(|name| !result.contains_key(*name));
            match missing.next() {
                Some(name) => Err(format!("`{}` is missing", inside(name))),
                None => Ok(result.into()),
            }
        }
        _ => Ok(given),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn schema() -> Value {
        object(&[
            ("clip*", text("Which")),
            ("at", number("When")),
            ("loud", switch("How")),
            ("kind", one_of("What", &["fadeBlack", "push"])),
            (
                "steps",
                list("All", object(&[("text*", text("What to do"))])),
            ),
            ("settings", settings("Any")),
        ])
    }

    #[test]
    fn harmless_mistakes_are_repaired() {
        let given = json!({
            "clip": 12, "at": "1.5", "loud": "true", "kind": "FADEBLACK",
            "steps": {"text": "Cut"}, "settings": "{\"a\": null}",
        });
        let wanted = json!({
            "clip": "12", "at": 1.5, "loud": true, "kind": "fadeBlack",
            "steps": [{"text": "Cut"}], "settings": {"a": null},
        });
        assert_eq!(check(given, &schema()), Ok(wanted));
        let nothing = json!({"clip": "a", "at": null});
        assert_eq!(check(nothing, &schema()), Ok(json!({"clip": "a"})));
    }

    #[test]
    fn other_mistakes_are_explained() {
        for (given, words) in [
            (json!({}), "`clip` is missing"),
            (
                json!({"clip": "a", "at": "soon"}),
                "`at` has to be a number, not \"soon\"",
            ),
            (
                json!({"clip": "a", "when": 1}),
                "There is no `when`. There are: at, clip",
            ),
            (
                json!({"clip": "a", "kind": "fly"}),
                "one of fadeBlack, push",
            ),
            (
                json!({"clip": "a", "steps": [{}]}),
                "`steps[0].text` is missing",
            ),
            (json!({"clip": {}}), "`clip` has to be text"),
        ] {
            let error = check(given, &schema()).unwrap_err();
            assert!(error.contains(words), "{error}");
        }
    }
}

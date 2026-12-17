//! What the nodes of a ComfyUI server take.

use serde_json::Value;

use crate::workflow::{Field, Role, Takes, Workflow};

/// Larger limits say nothing.
const ENDLESS: f64 = 1e6;
/// Lists of models can have hundreds of files.
const MOST_OPTIONS: usize = 40;

/// One input as ComfyUI describes it.
struct Input<'a> {
    name: &'a str,
    is_needed: bool,
    takes: &'a str,
    options: Vec<String>,
    more: &'a Value,
}

fn inputs(node: &Value) -> Vec<Input<'_>> {
    let mut found = vec![];
    for (part, is_needed) in [("required", true), ("optional", false)] {
        let all = node["input"][part].as_object().into_iter().flatten();
        for (name, spec) in all {
            let (takes, more) = (&spec[0], &spec[1]);
            // Older servers give the options in place of the type.
            let options = takes.as_array().or(more["options"].as_array());
            let options = options.into_iter().flatten();
            found.push(Input {
                name,
                is_needed,
                takes: takes.as_str().unwrap_or("COMBO"),
                options: options.map(as_text).collect(),
                more,
            });
        }
    }
    found
}

fn as_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

/// Nodes with all of these words in their name, category or description.
pub fn search(nodes: &Value, words: &str, most: usize) -> Vec<String> {
    let words = words.to_lowercase();
    let words: Vec<&str> = words.split_whitespace().collect();
    let mut found = vec![];
    for (class, node) in nodes.as_object().into_iter().flatten() {
        let text = |name: &str| node[name].as_str().unwrap_or_default();
        let (name, category) = (text("display_name"), text("category"));
        let title = format!("{class} {name}").to_lowercase();
        let all = format!("{title} {category} {}", text("description")).to_lowercase();
        if words.iter().all(|w| all.contains(w)) {
            let in_title = words.iter().filter(|w| title.contains(*w)).count();
            let line = match name.is_empty() || name == class {
                true => format!("{class} ({category})"),
                false => format!("{class}: {name} ({category})"),
            };
            found.push((std::cmp::Reverse(in_title), class.len(), line));
        }
    }
    found.sort();
    found.into_iter().take(most).map(|f| f.2).collect()
}

/// A node with its inputs and outputs, for a model to read.
pub fn explain(nodes: &Value, class: &str) -> Option<String> {
    let node = nodes.get(class)?;
    let mut text = class.to_string();
    if let Some(about) = node["description"].as_str().filter(|d| !d.is_empty()) {
        text += &format!("\n{about}");
    }
    text += "\nInputs:";
    for input in inputs(node) {
        let more = input.more;
        let mut line = format!("\n- {} ({}", input.name, input.takes);
        if !input.is_needed {
            line += ", optional";
        }
        for (name, word) in [("default", "usually"), ("min", "from"), ("max", "to")] {
            match &more[name] {
                Value::Null => {}
                Value::String(s) if s.is_empty() => {}
                value => line += &format!(", {word} {value}"),
            }
        }
        line.push(')');
        if let Some(about) = more["tooltip"].as_str() {
            line += &format!(": {about}");
        }
        if !input.options.is_empty() {
            let shown = input.options.iter().take(MOST_OPTIONS);
            line += &format!(
                "\n  one of {}",
                shown.cloned().collect::<Vec<_>>().join(", ")
            );
            if input.options.len() > MOST_OPTIONS {
                line += &format!(" and {} more", input.options.len() - MOST_OPTIONS);
            }
        }
        if let Some(most) = room(more) {
            line += &format!("\n  a numbered list with room for {most}");
        }
        text += &line;
    }
    let outputs = node["output"].as_array().into_iter().flatten();
    let names = &node["output_name"];
    let outputs = outputs.enumerate().map(|(i, takes)| {
        let takes = takes.as_str().unwrap_or("COMBO");
        match names[i].as_str().filter(|n| *n != takes) {
            Some(name) => format!("{i}: {takes} {name}"),
            None => format!("{i}: {takes}"),
        }
    });
    let outputs: Vec<String> = outputs.collect();
    if !outputs.is_empty() {
        text += &format!("\nOutputs: {}", outputs.join(", "));
    }
    Some(text)
}

/// How many inputs a list that grows can have.
fn room(more: &Value) -> Option<u64> {
    more["template"]["max"].as_u64()
}

/// Adds the options and limits that the server knows of to the fields.
pub fn refine(workflow: &mut Workflow, nodes: &Value) {
    let fps = workflow.known_frame_rate();
    for field in &mut workflow.fields {
        let Some(spot) = field.spots.first() else {
            continue;
        };
        let Some(node) = workflow.graph.node(&spot.node) else {
            continue;
        };
        let inputs = inputs(&nodes[node.class]);
        // `images.image_0` is in the list `images`.
        let name = match field.role.is_list() {
            true => spot.input.split('.').next().unwrap_or_default(),
            false => &spot.input,
        };
        let Some(input) = inputs.iter().find(|i| i.name == name) else {
            continue;
        };
        if field.role.is_list() {
            let room = room(input.more).map(|m| m as usize);
            field.most = field.most.or(room).filter(|m| *m > field.spots.len());
            continue;
        }
        refine_one(field, input, fps);
    }
}

fn refine_one(field: &mut Field, input: &Input, fps: Option<f64>) {
    if field.takes == Takes::Text && field.role == Role::Other && !input.options.is_empty() {
        field.takes = Takes::Choice;
    }
    if field.takes == Takes::Choice && field.options.is_empty() {
        field.options = input.options.clone();
    }
    let is_number = matches!(field.takes, Takes::Number | Takes::Whole);
    if !is_number || field.role == Role::Seed {
        return;
    }
    let per_second = match (field.in_frames, fps) {
        (false, _) => 1.0,
        (true, Some(fps)) => fps,
        // Better no limits than wrong ones.
        (true, None) => return,
    };
    let limit = |name: &str| {
        let limit = input.more[name].as_f64().filter(|n| n.abs() < ENDLESS);
        limit.map(|n| n / per_second)
    };
    field.min = limit("min").or(field.min);
    field.max = limit("max").or(field.max);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Graph, Spot, describe};
    use serde_json::json;

    fn nodes() -> Value {
        json!({
            "Images": {
                "display_name": "Join images", "category": "image", "description": "Makes one of many",
                "input": {
                    "required": {
                        "way": [["side", "grid"], {}],
                        "images": ["COMFY_AUTOGROW_V3", {"template": {"prefix": "image_", "min": 1, "max": 9}}],
                        "width": ["INT", {"default": 512, "min": 16, "max": 4096}]
                    },
                    "optional": {"look": ["COMBO", {"options": ["a", "b"], "tooltip": "How it looks"}], "height": ["INT", {}]}
                },
                "output": ["IMAGE", "INT"], "output_name": ["IMAGE", "count"]
            },
            "SaveImage": {"display_name": "Save", "category": "image", "input": {}}
        })
    }

    #[test]
    fn nodes_are_found_and_explained() {
        assert_eq!(
            search(&nodes(), "IMAGE join", 5),
            ["Images: Join images (image)"]
        );
        assert_eq!(search(&nodes(), "image", 5).len(), 2);
        assert_eq!(explain(&nodes(), "Other"), None);
        let text = explain(&nodes(), "Images").unwrap();
        for part in [
            "- way (COMBO)\n  one of side, grid",
            "- look (COMBO, optional): How it looks\n  one of a, b",
            "- width (INT, usually 512, from 16, to 4096)",
            "room for 9",
            "Outputs: 0: IMAGE, 1: INT count",
        ] {
            assert!(text.contains(part), "{part} is not in {text}");
        }
    }

    #[test]
    fn fields_get_limits_and_options() {
        let graph = json!({
            "1": {"class_type": "SaveImage", "inputs": {"images": ["2", 0]}},
            "2": {"class_type": "Images", "inputs": {"prompt": "x", "way": "side", "width": 64, "height": 64, "images.image_0": ["3", 0]}},
            "3": {"class_type": "LoadImage", "inputs": {"image": "a.png"}}
        });
        let mut workflow = describe("x", Graph::from_value(graph).unwrap());
        workflow.fields.push(Field {
            key: "way".into(),
            spots: vec![Spot::new("2", "way")],
            ..Field::default()
        });
        refine(&mut workflow, &nodes());
        let width = workflow.field(Role::Width).unwrap();
        assert_eq!((width.min, width.max), (Some(16.0), Some(4096.0)));
        assert_eq!(workflow.field(Role::Pictures).unwrap().room(), 9);
        let way = workflow.field_named("way").unwrap();
        assert_eq!((way.takes, way.options.len()), (Takes::Choice, 2));
    }
}

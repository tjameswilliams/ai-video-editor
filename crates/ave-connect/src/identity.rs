//! What a workflow tells about the models in it, for whoever finds out how to
//! write prompts for them.

use std::collections::BTreeSet;

use serde_json::Value;

use crate::graph::Graph;

const MODELS: [&str; 7] = ["safetensors", "ckpt", "pt", "pth", "gguf", "sft", "bin"];
/// Shorter texts are settings, and not prompts.
const SHORTEST_PROMPT: usize = 40;
const LONGEST_PROMPT: usize = 900;
const MOST_PROMPTS: usize = 4;
/// With so little guidance, models pay no attention to negative prompts.
const DISTILLED: f64 = 1.5;

/// The models of a workflow, what is special about how it uses them, and the
/// prompts it was saved with.
pub fn identity(graph: &Graph) -> String {
    let (mut models, mut facts) = (BTreeSet::new(), BTreeSet::new());
    let mut prompts = vec![];
    let nodes = graph.nodes();
    for node in &nodes {
        for (name, value) in node.values() {
            let Some(text) = value.as_str() else { continue };
            let ending = text
                .rsplit_once('.')
                .map(|(_, ending)| ending.to_lowercase());
            let is_model = ending.is_some_and(|e| MODELS.contains(&e.as_str()));
            let name = name.to_lowercase();
            if is_model {
                let is_lora = node.class.to_lowercase().contains("lora") || name.contains("lora");
                let strength = ["strength_model", "strength"].map(|s| node.input(s));
                let strength = strength.into_iter().flatten().find_map(Value::as_f64);
                models.insert(match (is_lora, strength) {
                    (true, Some(strength)) => format!("LoRA {text}, strength {strength}"),
                    (true, None) => format!("LoRA {text}"),
                    (false, _) => format!("{text} ({} of {})", name, node.class),
                });
            } else if ["text", "prompt", "value"].iter().any(|n| name.contains(n))
                && text.chars().count() > SHORTEST_PROMPT
                && prompts.len() < MOST_PROMPTS
            {
                let start: String = text.chars().take(LONGEST_PROMPT).collect();
                prompts.push(format!("{}: {start}", node.title));
            }
        }
        match node.class {
            "TextGenerate" => _ = facts.insert(
                "A language model in the workflow (TextGenerate) rewrites the prompt first. What people write is material for that, not the final prompt.".to_string(),
            ),
            "ConditioningZeroOut" => _ = facts.insert(
                "The negative prompt is made empty (ConditioningZeroOut), so negative prompts do nothing.".into(),
            ),
            _ => {}
        }
        if let Some(guidance) = node.input("cfg").and_then(Value::as_f64) {
            let steps = node.input("steps").and_then(Value::as_f64);
            let steps = steps.map(|s| format!(", {s} steps")).unwrap_or_default();
            let weak = match guidance <= DISTILLED {
                true => ". With so little guidance, negative prompts do next to nothing",
                false => "",
            };
            facts.insert(format!("{}: cfg {guidance}{steps}{weak}.", node.class));
        }
    }
    let mut text = String::new();
    let mut part = |heading: &str, lines: Vec<String>| {
        if !lines.is_empty() {
            text += &format!("{heading}:\n- {}\n", lines.join("\n- "));
        }
    };
    part("Model files", models.into_iter().collect());
    part("How they are used", facts.into_iter().collect());
    part("Prompts it was saved with", prompts);
    let classes: BTreeSet<&str> = nodes.iter().map(|n| n.class).collect();
    let classes = classes.into_iter().collect::<Vec<_>>().join(", ");
    text += &format!("Kinds of nodes: {classes}\n");
    text
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn models_and_what_is_special_are_told() {
        let prompt = "A slow shot of a harbor at dawn, with gulls over the water";
        let graph = json!({
            "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "wan2.2_i2v.safetensors"}},
            "2": {"class_type": "LoraLoader", "inputs": {"lora_name": "fast.safetensors", "strength_model": 0.8, "model": ["1", 0]}},
            "3": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt}, "_meta": {"title": "Positive"}},
            "4": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["3", 0]}},
            "5": {"class_type": "KSampler", "inputs": {"cfg": 1.0, "steps": 4, "model": ["2", 0], "scheduler": "simple"}},
        });
        let text = identity(&Graph::from_value(graph).unwrap());
        for part in [
            "- wan2.2_i2v.safetensors (unet_name of UNETLoader)",
            "- LoRA fast.safetensors, strength 0.8",
            "negative prompts do nothing",
            "KSampler: cfg 1, 4 steps. With so little guidance",
            &format!("- Positive: {prompt}"),
            "Kinds of nodes: CLIPTextEncode, ConditioningZeroOut",
        ] {
            assert!(text.contains(part), "{part} is not in:\n{text}");
        }
    }
}

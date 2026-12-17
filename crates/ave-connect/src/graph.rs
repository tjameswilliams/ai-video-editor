//! Workflows as ComfyUI runs them: nodes that read from each other.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Graph(Map<String, Value>);

/// One input of one node.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Spot {
    pub node: String,
    pub input: String,
}

impl Spot {
    pub fn new(node: &str, input: &str) -> Self {
        Self {
            node: node.into(),
            input: input.into(),
        }
    }

    /// Reads `12.text`. Ids of nodes have no dots, names of inputs can.
    pub fn read(text: &str) -> Option<Self> {
        let (node, input) = text.trim().split_once('.')?;
        Some(Self::new(node, input))
    }
}

impl std::fmt::Display for Spot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.node, self.input)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Node<'a> {
    pub id: &'a str,
    pub class: &'a str,
    /// What people called it. ComfyUI fills in the kind of node by itself.
    pub title: &'a str,
    inputs: Option<&'a Map<String, Value>>,
}

impl<'a> Node<'a> {
    /// The inputs, by their names.
    pub fn inputs(&self) -> impl Iterator<Item = (&'a str, &'a Value)> + use<'a> {
        let mut inputs: Vec<_> = self.inputs.into_iter().flatten().collect();
        inputs.sort_by_key(|(name, _)| in_order(name));
        inputs
            .into_iter()
            .map(|(name, value)| (name.as_str(), value))
    }

    pub fn input(&self, name: &str) -> Option<&'a Value> {
        self.inputs?.get(name)
    }

    /// Inputs that hold a value of their own.
    pub fn values(&self) -> impl Iterator<Item = (&'a str, &'a Value)> + use<'a> {
        self.inputs().filter(|(_, value)| source(value).is_none())
    }

    /// Inputs that read from other nodes, with the ids of those.
    pub fn links(&self) -> impl Iterator<Item = (&'a str, &'a str)> + use<'a> {
        self.inputs()
            .filter_map(|(name, value)| Some((name, source(value)?)))
    }

    pub fn spot(&self, input: &str) -> Spot {
        Spot::new(self.id, input)
    }
}

/// The node that an input reads from. Nothing if it holds a value.
pub fn source(input: &Value) -> Option<&str> {
    match input.as_array()?.as_slice() {
        [node, output] if output.is_number() => node.as_str(),
        _ => None,
    }
}

/// Sorts `image_2` before `image_10`, also in ids such as `105:15`.
pub fn in_order(text: &str) -> Vec<(u64, String)> {
    let mut parts = vec![];
    let mut rest = text;
    while !rest.is_empty() {
        let word = rest
            .find(|c: char| c.is_ascii_digit())
            .unwrap_or(rest.len());
        let (text, after) = rest.split_at(word);
        let digits = after
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(after.len());
        let (number, after) = after.split_at(digits);
        // Words come after numbers, and a missing number comes first.
        if !text.is_empty() {
            parts.push((u64::MAX, text.to_string()));
        }
        if !number.is_empty() {
            parts.push((number.parse().unwrap_or(u64::MAX), String::new()));
        }
        rest = after;
    }
    parts
}

impl Graph {
    /// Reads a workflow that was exported from ComfyUI.
    pub fn read(text: &str) -> Result<Self, String> {
        let not_one = "This is not a ComfyUI workflow";
        let value: Value = serde_json::from_str(text).map_err(|_| not_one)?;
        Self::from_value(value)
    }

    pub fn from_value(value: Value) -> Result<Self, String> {
        let not_one = "This is not a ComfyUI workflow";
        let Value::Object(mut nodes) = value else {
            return Err(not_one.into());
        };
        if nodes.get("nodes").is_some_and(Value::is_array) {
            return Err(
                "This is a workflow for ComfyUI's own window. In ComfyUI, use Export (API) in \
                 the menu of the workflow, and add that file"
                    .into(),
            );
        }
        // As it is sent to ComfyUI.
        if let Some(Value::Object(inner)) = nodes.get_mut("prompt")
            && !inner.contains_key("class_type")
        {
            nodes = std::mem::take(inner);
        }
        let is_node = |node: &Value| node["class_type"].is_string();
        if nodes.is_empty() || !nodes.values().all(is_node) {
            return Err(not_one.into());
        }
        Ok(Self(nodes))
    }

    pub fn to_value(&self) -> Value {
        Value::Object(self.0.clone())
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// All nodes, in the order of their ids.
    pub fn nodes(&self) -> Vec<Node<'_>> {
        let mut ids: Vec<&String> = self.0.keys().collect();
        ids.sort_by_key(|id| in_order(id));
        ids.into_iter().filter_map(|id| self.node(id)).collect()
    }

    pub fn node(&self, id: &str) -> Option<Node<'_>> {
        let (id, node) = self.0.get_key_value(id)?;
        let class = node["class_type"].as_str().unwrap_or_default();
        Some(Node {
            id,
            class,
            title: node["_meta"]["title"].as_str().unwrap_or(class),
            inputs: node["inputs"].as_object(),
        })
    }

    pub fn get(&self, spot: &Spot) -> Option<&Value> {
        self.node(&spot.node)?.input(&spot.input)
    }

    fn inputs(&mut self, node: &str) -> Option<&mut Map<String, Value>> {
        self.0.get_mut(node)?.get_mut("inputs")?.as_object_mut()
    }

    /// Returns whether there is such a node.
    pub fn set(&mut self, spot: &Spot, value: Value) -> bool {
        let Some(inputs) = self.inputs(&spot.node) else {
            return false;
        };
        inputs.insert(spot.input.clone(), value);
        true
    }

    /// Takes an input away.
    pub fn unset(&mut self, spot: &Spot) {
        if let Some(inputs) = self.inputs(&spot.node) {
            inputs.remove(&spot.input);
        }
    }

    pub fn remove(&mut self, node: &str) {
        self.0.remove(node);
    }

    /// Copies a node. Returns the id of the copy.
    pub fn copy(&mut self, node: &str) -> Option<String> {
        let copy = self.0.get(node)?.clone();
        let id = (1..)
            .map(|n| format!("{node}_{n}"))
            .find(|id| !self.0.contains_key(id))?;
        self.0.insert(id.clone(), copy);
        Some(id)
    }

    /// The inputs that read from a node.
    pub fn readers(&self, node: &str) -> Vec<Spot> {
        let read = |n: Node| -> Vec<Spot> {
            n.links()
                .filter(|(_, from)| *from == node)
                .map(|(input, _)| n.spot(input))
                .collect()
        };
        self.nodes().into_iter().flat_map(read).collect()
    }

    /// Nodes that this one needs, the nearest first, without itself.
    pub fn before(&self, node: &str) -> Vec<Node<'_>> {
        let mut seen = HashSet::from([node.to_string()]);
        let mut found: Vec<Node> = vec![];
        let mut next: Vec<Node> = self.node(node).into_iter().collect();
        while !next.is_empty() {
            let mut after = vec![];
            for node in next {
                for (_, from) in node.links() {
                    if seen.insert(from.into())
                        && let Some(from) = self.node(from)
                    {
                        after.push(from);
                    }
                }
            }
            found.extend(&after);
            next = after;
        }
        found
    }

    /// The graph in a few lines for a model to read, or only the nodes with
    /// certain words in them.
    pub fn in_words(&self, search: &str) -> String {
        let search = search.trim().to_lowercase();
        let mut text = String::new();
        for node in self.nodes() {
            let mut line = format!("#{} {}", node.id, node.class);
            if node.title != node.class {
                line += &format!(" {:?}", node.title);
            }
            for (name, value) in node.inputs() {
                line += &match source(value) {
                    Some(from) => format!("\n  {name} <- #{from}:{}", value[1]),
                    None => format!("\n  {name} = {}", shortened(value)),
                };
            }
            if search.is_empty() || line.to_lowercase().contains(&search) {
                let readers: Vec<String> = self
                    .readers(node.id)
                    .iter()
                    .map(|r| format!("#{r}"))
                    .collect();
                let readers = match readers.is_empty() {
                    true => "nothing, so it is an end".into(),
                    false => readers.join(", "),
                };
                text += &format!("{line}\n  read by {readers}\n");
            }
        }
        text
    }
}

const LONGEST_VALUE: usize = 160;

/// A value for a model to read. Prompts in workflows can be long.
pub fn shortened(value: &Value) -> Value {
    match value.as_str() {
        Some(text) if text.chars().count() > LONGEST_VALUE => {
            let start: String = text.chars().take(LONGEST_VALUE).collect();
            json!(format!("{start}... ({} letters)", text.chars().count()))
        }
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_in_names_are_sorted_as_numbers() {
        let sorted = |mut names: Vec<&'static str>| {
            names.sort_by_key(|n| in_order(n));
            names
        };
        let ids = vec!["9", "10", "105:4", "105:15"];
        assert_eq!(sorted(vec!["105:15", "10", "105:4", "9"]), ids);
        let names = vec!["image", "image_2", "image_10", "seed"];
        assert_eq!(sorted(vec!["seed", "image_10", "image_2", "image"]), names);
    }

    #[test]
    fn only_exported_workflows_are_read() {
        let window = Graph::read(r#"{"nodes": [], "links": []}"#);
        assert!(window.unwrap_err().contains("Export (API)"));
        for wrong in ["", "[]", "{}", r#"{"1": {}}"#, r#"{"a": 1}"#] {
            assert_eq!(
                Graph::read(wrong),
                Err("This is not a ComfyUI workflow".into())
            );
        }
        let node = r#"{"1": {"class_type": "SaveImage", "inputs": {}}}"#;
        let graph = Graph::read(node).unwrap();
        assert_eq!(Graph::read(&format!(r#"{{"prompt": {node}}}"#)), Ok(graph));
    }

    #[test]
    fn links_are_told_from_lists() {
        assert_eq!(source(&json!(["12", 0])), Some("12"));
        for value in [json!(["a", "b"]), json!([1, 2]), json!("12"), json!([])] {
            assert_eq!(source(&value), None);
        }
    }
}

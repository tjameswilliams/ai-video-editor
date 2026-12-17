//! Tools for a model that helps to set up a workflow: what can be set in it,
//! and where that goes.

use ave_ai::{Asked, Cancel, Output, Tool, Tools};
use ave_connect::{Comfy, Field, Kind, Role, Spot, Takes, Workflow, explain, trial};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::input::{check, list, number, object, one_of, parse, switch, text};

/// What the model has to know.
pub const ARRANGING: &str = include_str!("arrange.md");

/// Letters of a workflow to show at once.
const LONGEST_GRAPH: usize = 40_000;

pub struct Arranger<'a> {
    pub workflow: Workflow,
    pub comfy: Comfy,
    /// Is told about every change.
    tell: &'a mut dyn FnMut(&Workflow),
}

impl<'a> Arranger<'a> {
    pub fn new(workflow: Workflow, comfy: Comfy, tell: &'a mut dyn FnMut(&Workflow)) -> Self {
        Self {
            workflow,
            comfy,
            tell,
        }
    }

    /// What people ask, with what the model has to know about the workflow.
    /// `is_first` if the model has not seen it before.
    pub fn asked(workflow: &Workflow, text: &str, is_first: bool) -> Asked {
        let mut context = inputs_of(workflow);
        if is_first {
            let graph = workflow.graph.in_words("");
            context += "\n\nThe workflow:\n";
            context += &match graph.chars().count() > LONGEST_GRAPH {
                true => {
                    let start: String = graph.chars().take(LONGEST_GRAPH).collect();
                    format!("{start}\n... and more. Use find_nodes for the rest.")
                }
                false => graph,
            };
        }
        Asked {
            text: text.into(),
            context,
            ..Asked::default()
        }
    }

    fn change(&mut self, workflow: Workflow) {
        self.workflow = workflow;
        (self.tell)(&self.workflow);
    }

    fn explain(&mut self, input: Value, cancel: &Cancel) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Input {
            node: String,
        }
        let Input { node } = parse(input)?;
        // People and models say the number as often as the name.
        let name = node.trim().trim_start_matches('#');
        let class = match self.workflow.graph.node(name) {
            Some(node) => node.class.to_string(),
            None => name.into(),
        };
        // Comfy remembers them after the first time.
        let nodes = self.comfy.nodes(cancel);
        let nodes = nodes.map_err(|e| format!("{e}. Go on with what the workflow itself tells"))?;
        explain(&nodes, &class).ok_or_else(|| format!("ComfyUI has no node {class}"))
    }

    fn set_input(&mut self, input: Value) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Input {
            key: String,
            label: Option<String>,
            role: Option<String>,
            takes: Option<String>,
            sets: Option<Vec<String>>,
            most: Option<f64>,
            needed: Option<bool>,
            about: Option<String>,
            usual: Option<String>,
            min: Option<f64>,
            max: Option<f64>,
            options: Option<Vec<String>>,
            in_frames: Option<bool>,
        }
        let input: Input = parse(input)?;
        let mut workflow = self.workflow.clone();
        let at = workflow.fields.iter().position(|f| f.key == input.key);
        let is_new = at.is_none();
        let at = at.unwrap_or_else(|| {
            workflow.fields.push(Field {
                key: input.key.clone(),
                label: input.key.replace('_', " "),
                ..Field::default()
            });
            workflow.fields.len() - 1
        });
        let field = &mut workflow.fields[at];
        if let Some(role) = input.role {
            let known = Role::ALL.iter().find(|(name, _)| *name == role);
            field.role = known.ok_or("There is no such role")?.1;
        }
        if let Some(takes) = input.takes {
            let known = Takes::ALL.iter().find(|(name, _)| *name == takes);
            field.takes = known.ok_or("Inputs cannot take that")?.1;
        }
        field.takes = field.role.takes().unwrap_or(field.takes);
        if let Some(label) = input.label {
            field.label = label.trim().into();
        }
        if let Some(sets) = input.sets {
            let spots = sets.iter().map(|s| {
                Spot::read(s.trim().trim_start_matches('#')).ok_or_else(|| {
                    format!("{s} is not a node and one of its inputs, as in 12.text")
                })
            });
            field.spots = spots.collect::<Result<_, _>>()?;
        }
        if let Some(most) = input.most {
            field.most = (most >= 1.0).then_some(most as usize);
        }
        if let Some(about) = input.about {
            field.about = about.trim().into();
        }
        if let Some(options) = input.options {
            field.options = options;
        }
        if let Some(usual) = input.usual {
            let usual = usual.trim();
            field.standard = match field.takes {
                _ if usual.is_empty() => None,
                takes if takes.is_file() => return Err("Files have no usual value".into()),
                Takes::Number | Takes::Whole | Takes::Switch => {
                    let value: Value = serde_json::from_str(usual).unwrap_or_default();
                    let fits = match field.takes {
                        Takes::Switch => value.is_boolean(),
                        _ => value.is_number(),
                    };
                    let problem = || format!("`usual` has to be a {}", field.takes.name());
                    Some(fits.then_some(value).ok_or_else(problem)?)
                }
                _ => Some(usual.into()),
            };
        }
        field.is_needed = input.needed.unwrap_or(field.is_needed);
        field.in_frames = input.in_frames.unwrap_or(field.in_frames);
        field.min = input.min.or(field.min);
        field.max = input.max.or(field.max);

        let about_it = |i: &ave_connect::Issue| i.field.as_deref() == Some(&input.key);
        let issues = workflow.issues();
        let wrong = issues.iter().find(|i| i.is_serious && about_it(i));
        if let Some(issue) = wrong {
            return Err(format!("Not changed. {}", issue.text));
        }
        let notes: String = issues
            .iter()
            .filter(|i| about_it(i))
            .map(|i| format!("\nNote: {}", i.text))
            .collect();
        let line = in_words(&workflow, &workflow.fields[at]);
        self.change(workflow);
        let done = if is_new { "Added" } else { "Changed" };
        Ok(format!("{done}:\n{line}{notes}"))
    }

    fn remove_input(&mut self, input: Value) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Input {
            key: String,
        }
        let Input { key } = parse(input)?;
        let mut workflow = self.workflow.clone();
        workflow.fields.retain(|f| f.key != key);
        if workflow.fields.len() == self.workflow.fields.len() {
            let keys: Vec<&str> = workflow.fields.iter().map(|f| f.key.as_str()).collect();
            return Err(format!("There is no {key}. There are: {}", keys.join(", ")));
        }
        self.change(workflow);
        Ok(format!("Removed {key}"))
    }

    fn set_workflow(&mut self, input: Value) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Input {
            kind: Option<String>,
            about: Option<String>,
            guide: Option<String>,
            frame_rate: Option<f64>,
            result_node: Option<String>,
        }
        let input: Input = parse(input)?;
        let mut workflow = self.workflow.clone();
        if let Some(kind) = input.kind {
            workflow.kind = Kind::named(&kind).ok_or("There is no such kind")?;
        }
        if let Some(about) = input.about {
            workflow.about = about.trim().into();
        }
        if let Some(guide) = input.guide {
            workflow.guide = guide.trim().into();
        }
        if let Some(fps) = input.frame_rate {
            if !(1.0..=240.0).contains(&fps) {
                return Err("The frame rate has to be from 1 to 240".into());
            }
            workflow.fps = Some(fps);
        }
        if let Some(node) = input.result_node {
            let node = node.trim().trim_start_matches('#');
            if !node.is_empty() && workflow.graph.node(node).is_none() {
                return Err(format!("There is no node #{node}"));
            }
            workflow.output = (!node.is_empty()).then(|| node.into());
        }
        self.change(workflow);
        Ok(inputs_of(&self.workflow))
    }

    fn try_inputs(&self) -> Result<String, String> {
        let (changes, idle) = trial(&self.workflow)?;
        let mut text = String::from("With made up values for every input, this changes:");
        for change in &changes {
            text += &format!("\n- {change}");
        }
        if changes.is_empty() {
            text += " nothing";
        }
        if !idle.is_empty() {
            text += &format!("\nThese inputs change nothing: {}", idle.join(", "));
        }
        for issue in self.workflow.issues() {
            text += &format!("\nNote: {}", issue.text);
        }
        Ok(text)
    }
}

/// The facts and inputs of a workflow, for the model to read.
fn inputs_of(workflow: &Workflow) -> String {
    let mut text = format!(
        "The workflow {:?}. Kind: {}. {} frames per second{}.",
        workflow.name,
        workflow.kind.name(),
        workflow.frames_per_second(),
        match workflow.fps {
            Some(_) => "",
            None => " (found by itself)",
        }
    );
    if let Some(output) = &workflow.output {
        text += &format!(" The result is from #{output}.");
    }
    text += &match workflow.about.trim() {
        "" => "\nNobody wrote yet when to use it.".into(),
        about => format!("\nWhen to use it: {about}"),
    };
    text += "\nInputs:";
    for field in &workflow.fields {
        text += &format!("\n{}", in_words(workflow, field));
    }
    if workflow.fields.is_empty() {
        text += " none";
    }
    for issue in workflow.issues() {
        text += &format!("\nNote: {}", issue.text);
    }
    text
}

fn in_words(workflow: &Workflow, field: &Field) -> String {
    let spots: Vec<String> = field.spots.iter().map(|s| format!("#{s}")).collect();
    let mut text = format!(
        "- {} ({:?}): {}, {}, sets {}",
        field.key,
        field.label,
        field.role.name(),
        field.takes.name(),
        spots.join(", ")
    );
    if field.is_needed {
        text += ", needed";
    }
    if field.in_frames {
        text += ", in frames";
    }
    if let Some(most) = field.most {
        text += &format!(", at most {most} files");
    }
    for (what, value) in [("from", field.min), ("to", field.max)] {
        if let Some(value) = value {
            text += &format!(", {what} {value}");
        }
    }
    if let Some(usual) = workflow
        .usual_value(field)
        .filter(|_| !field.takes.is_file())
    {
        text += &format!(", usually {}", ave_connect::shortened(&usual));
    }
    if !field.options.is_empty() {
        let shown: Vec<&str> = field.options.iter().take(12).map(String::as_str).collect();
        text += &format!(", one of {}", shown.join(", "));
        if field.options.len() > shown.len() {
            text += " and more";
        }
    }
    if !field.about.is_empty() {
        text += &format!(". {}", field.about);
    }
    text
}

impl Tools for Arranger<'_> {
    fn list(&self) -> Vec<Tool> {
        let roles = Role::ALL.map(|(name, _)| name);
        let takes = Takes::ALL.map(|(name, _)| name);
        let kinds = Kind::ALL.map(Kind::name);
        let tool = |name: &'static str, description: &'static str, input: Value| Tool {
            name,
            description: description.into(),
            input,
        };
        vec![
            tool(
                "find_nodes",
                "Finds nodes of the workflow: their values, what they read from, and what reads from them.",
                object(&[(
                    "words*",
                    text("Part of a number, name, title, input or value. Empty for all"),
                )]),
            ),
            tool(
                "explain_node",
                "What ComfyUI says about a node: its inputs with their units and limits, and which are optional.",
                object(&[("node*", text("Its name, or its number in the workflow"))]),
            ),
            tool(
                "set_input",
                "Adds an input, or changes the one with this key. What you leave out stays as it is.",
                object(&[
                    ("key*", text("What to call it, such as last_picture")),
                    ("label", text("The name that people see")),
                    ("role", one_of("What it is", &roles)),
                    (
                        "takes",
                        one_of("What it takes. Only with the role other", &takes),
                    ),
                    (
                        "sets",
                        list(
                            "Where the value goes: numbers of nodes with one of their inputs, such as 12.text. For lists of files the numbered inputs in their order",
                            json!({"type": "string"}),
                        ),
                    ),
                    (
                        "most",
                        number("For lists of files: how many the node takes at most"),
                    ),
                    ("needed", switch("Whether nothing can be made without it")),
                    ("about", text("What it does, and when to give it")),
                    (
                        "usual",
                        text(
                            "The value if nobody gives one. Empty for the value in the workflow. Lengths in seconds",
                        ),
                    ),
                    (
                        "min",
                        number("The smallest value. For sounds and videos their length in seconds"),
                    ),
                    ("max", number("The largest value")),
                    (
                        "options",
                        list("What to choose from", json!({"type": "string"})),
                    ),
                    (
                        "in_frames",
                        switch(
                            "Whether the workflow counts frames here. People give seconds either way",
                        ),
                    ),
                ]),
            ),
            tool(
                "remove_input",
                "Removes an input. Its value in the workflow stays.",
                object(&[("key*", text("Which"))]),
            ),
            tool(
                "set_workflow",
                "Changes what is known about the workflow itself.",
                object(&[
                    ("kind", one_of("What it makes out of what", &kinds)),
                    (
                        "about",
                        text("When to use it, in one or two sentences. An AI chooses by this"),
                    ),
                    (
                        "guide",
                        text("How to write prompts for it, if it needs anything special"),
                    ),
                    ("frame_rate", number("Frames per second of its videos")),
                    (
                        "result_node",
                        text("The number of the node with the result. Empty if any will do"),
                    ),
                ]),
            ),
            tool(
                "try_inputs",
                "Fills in made up values and tells which nodes that changes. Runs nothing.",
                object(&[]),
            ),
        ]
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        let tools = self.list();
        let tool = tools.iter().find(|t| t.name == name);
        let tool = tool.ok_or_else(|| format!("There is no tool {name}"))?;
        let input = check(input, &tool.input)?;
        let text = match name {
            "find_nodes" => {
                let words = input["words"].as_str().unwrap_or_default();
                let found = self.workflow.graph.in_words(words.trim_start_matches('#'));
                match found.is_empty() {
                    true => "No node has that".into(),
                    false => found,
                }
            }
            "explain_node" => self.explain(input, cancel)?,
            "set_input" => self.set_input(input)?,
            "remove_input" => self.remove_input(input)?,
            "set_workflow" => self.set_workflow(input)?,
            _ => self.try_inputs()?,
        };
        Ok(text.into())
    }
}

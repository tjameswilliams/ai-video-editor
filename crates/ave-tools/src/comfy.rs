//! Building and running workflows in ComfyUI itself.

use std::collections::BTreeMap;

use ave_ai::{Cancel, Output};
use ave_connect::{Comfy, Graph, Spot, Takes, describe, explain, file_input, refine, search};
use ave_core::edit::Edge;
use ave_core::model::new_id;
use ave_store::Origin;
use serde::Deserialize;
use serde_json::Value;
use tempfile::TempDir;

use crate::describe::media_line;
use crate::input::{object, parse, settings, text};
use crate::making::{COMFY, ComfySettings, add, comfy_for, run};
use crate::sources::Source;
use crate::{Def, Group, Toolbox};

type Done = Result<Output, String>;

pub const TOOLS: &[Def] = &[
    Def {
        name: "search_nodes",
        group: Group::Comfy,
        about: "Finds nodes that the ComfyUI of these people has, by words in their names and descriptions.",
        input: || object(&[("words*", text("Such as: load image"))]),
        run: search_nodes,
        label: "Search nodes",
    },
    Def {
        name: "explain_node",
        group: Group::Comfy,
        about: "Shows the inputs and outputs of a node, with the options it has on this ComfyUI.",
        input: || object(&[("node*", text("Its exact class, such as KSampler"))]),
        run: explain_node,
        label: "Read about a node",
    },
    Def {
        name: "list_models",
        group: Group::Comfy,
        about: "Shows the model files that this ComfyUI has.",
        input: || {
            object(&[(
                "kind",
                text("Such as checkpoints or loras. Without this, shows what kinds there are"),
            )])
        },
        run: list_models,
        label: "Read the models",
    },
    Def {
        name: "read_graph",
        group: Group::Comfy,
        about: "Shows the nodes of a workflow in the API format of ComfyUI, to change and run it with run_graph.",
        input: || object(&[("workflow*", text("The id or name of a workflow"))]),
        run: read_graph,
        label: "Read a workflow",
    },
    Def {
        name: "run_graph",
        group: Group::Comfy,
        about: "Runs a workflow that you wrote and puts what it makes in the media. Only for what the workflows of people cannot do. Use the API format of ComfyUI, and only nodes and models that are there.",
        input: || {
            object(&[
                (
                    "graph*",
                    settings(
                        "Nodes by their numbers, such as {\"3\": {\"class_type\": \"KSampler\", \"inputs\": {\"model\": [\"4\", 0]}}}",
                    ),
                ),
                (
                    "files",
                    settings(
                        "Files and clips to load, by node and input, such as {\"10.image\": \"logo\"}",
                    ),
                ),
                ("name", text("What to call the result")),
                (
                    "save_as",
                    text(
                        "Also adds it to the workflows of people, under this name. Only if they want that",
                    ),
                ),
            ])
        },
        run: run_graph,
        label: "Run a workflow",
    },
];

impl Toolbox {
    fn comfy(&self) -> Result<Comfy, String> {
        let settings: Option<ComfySettings> = self.library(|l| l.setting(COMFY))?;
        Ok(comfy_for(&Default::default(), settings.unwrap_or_default()))
    }
}

#[derive(Deserialize)]
struct Words {
    words: String,
}

fn search_nodes(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    const MOST: usize = 30;
    let Words { words } = parse(input)?;
    let nodes = tools.comfy()?.nodes(cancel).map_err(|e| e.to_string())?;
    let found = search(&nodes, &words, MOST);
    Ok(match found.is_empty() {
        true => "No node has all of these words. Try fewer".to_string(),
        false => found.join("\n"),
    }
    .into())
}

#[derive(Deserialize)]
struct Node {
    node: String,
}

fn explain_node(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let Node { node } = parse(input)?;
    let nodes = tools.comfy()?.nodes(cancel).map_err(|e| e.to_string())?;
    let found = explain(&nodes, node.trim());
    let found = found.ok_or_else(|| format!("There is no node {node}. Use search_nodes"))?;
    Ok(found.into())
}

#[derive(Deserialize)]
struct Models {
    #[serde(default)]
    kind: String,
}

fn list_models(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let Models { kind } = parse(input)?;
    let found = tools.comfy()?.models(kind.trim(), cancel);
    let found = found.map_err(|e| e.to_string())?;
    Ok(match found.is_empty() {
        true => "There are none".to_string(),
        false => found.join("\n"),
    }
    .into())
}

#[derive(Deserialize)]
struct ReadGraph {
    workflow: String,
}

fn read_graph(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ReadGraph { workflow } = parse(input)?;
    let workflow = tools.workflow(&workflow)?;
    Ok(workflow.graph.to_value().to_string().into())
}

#[derive(Deserialize)]
struct RunGraph {
    graph: Value,
    #[serde(default)]
    files: BTreeMap<String, String>,
    name: Option<String>,
    save_as: Option<String>,
}

fn run_graph(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: RunGraph = parse(input)?;
    let comfy = tools.comfy()?;
    let mut graph = Graph::from_value(wish.graph)?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let parts = temporary.path().join("parts");
    std::fs::create_dir(&parts).map_err(|e| e.to_string())?;
    let (media, timeline, folder) = (tools.media()?, tools.timeline()?, tools.media_folder()?);
    let mut origin = Origin {
        tool: "run_graph".into(),
        ..Origin::default()
    };
    for (spot, given) in &wish.files {
        let place = Spot::read(spot).ok_or_else(|| format!("{spot} is not a node and input"))?;
        let mut kinds = Takes::FILES.into_iter();
        let takes = kinds.find(|t| file_input(&graph, &place.node, *t) == Some(&place.input));
        let takes = takes.ok_or_else(|| {
            format!("#{spot} does not load a file. Give it a name there first, such as \"x.png\"")
        })?;
        let source = Source::find(given, takes, Edge::End, &media, &timeline)?;
        let file = source.file(takes, &folder, None, &parts, cancel)?;
        let name = comfy.upload(&file, cancel).map_err(|e| e.to_string())?;
        graph.set(&place, name.into());
        origin.sources.push(source.item.id);
    }
    let files = run(&comfy, &graph, None, temporary.path(), cancel, &mut |_| {})?;
    let name = wish.name.or(wish.save_as.clone());
    let name = name.unwrap_or_else(|| "Generated".into());
    let json = Some(graph.to_value().to_string());
    let items = add(&*tools.host, &tools.project, &files, &name, &origin, json)?;
    let mut text = String::from("Made:");
    for item in &items {
        text += &format!("\n{}", media_line(item));
    }
    if let Some(name) = wish.save_as.filter(|n| !n.trim().is_empty()) {
        let mut workflow = describe(name.trim(), graph);
        if let Ok(nodes) = comfy.nodes(cancel) {
            refine(&mut workflow, &nodes);
        }
        workflow.id = new_id();
        let id = workflow.id.clone();
        tools.library(move |l| l.save_workflow(&id, &workflow))?;
        text += &format!("\nThe workflow {name:?} was added.");
    }
    Ok(text.into())
}

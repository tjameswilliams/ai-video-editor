//! Finding out on the web how to write prompts for a workflow.

use ave_ai::{
    Access, Agent, AgentError, Asked, Cancel, Entry, Error, Event, Keys, Output, Tool, Tools,
};
use ave_connect::{Workflow, identity};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::generate::field_line;
use crate::input::{check, list, object, parse, text};
use crate::{Host, all, web};

/// What the model has to know.
const LEARNING: &str = include_str!("learn.md");
/// Searches and pages. More of them cost more and tell the same again.
const MOST_LOOKS: usize = 24;
/// A shorter guide leaves something out.
const SHORTEST_GUIDE: usize = 200;

/// What was found out about a workflow.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Learned {
    /// When to use it.
    pub about: String,
    /// How to write prompts for it.
    pub guide: String,
    /// Addresses of the pages that it is from.
    pub sources: Vec<String>,
}

impl Learned {
    pub fn put_in(&self, workflow: &mut Workflow) {
        workflow.about.clone_from(&self.about);
        workflow.guide.clone_from(&self.guide);
        workflow.sources.clone_from(&self.sources);
    }
}

/// Has a model find out how to write prompts for a workflow. This takes
/// minutes. `tell` hears what it does.
pub fn learn(
    workflow: &Workflow,
    host: &dyn Host,
    keys: &dyn Keys,
    model: &Access,
    cancel: &Cancel,
    tell: &mut dyn FnMut(String),
) -> Result<Learned, String> {
    tell("Thinking".into());
    // Nothing is left to do once the guide is there.
    let own = cancel.part();
    let mut learner = Learner {
        host,
        keys,
        looks: 0,
        learned: None,
        done: own.clone(),
        tell,
    };
    let mut log = vec![Entry::Asked(asked(workflow))];
    let agent = Agent {
        model,
        eyes: None,
        instructions: LEARNING,
        is_blind: false,
    };
    let mut hear = |_: Event| {};
    let ended = agent.run(&mut log, &mut learner, &mut Vec::new, &own, &mut hear);
    if let Some(learned) = learner.learned {
        return Ok(learned);
    }
    Err(match ended {
        Err(AgentError::Ask(Error::Cancelled)) => "Stopped".into(),
        Err(e) => e.to_string(),
        Ok(()) => format!(
            "{} wrote no guide. Perhaps it cannot use tools. Try another model",
            model.model.name
        ),
    })
}

fn asked(workflow: &Workflow) -> Asked {
    let mut context = format!(
        "The workflow {:?}. Kind: {}.\n",
        workflow.name,
        workflow.kind.name()
    );
    let fields = workflow.fields.iter().map(|f| field_line(workflow, f));
    context += &format!("Inputs:\n{}\n", fields.collect::<Vec<_>>().join("\n"));
    for (what, text) in [
        ("When to use it, as its owner wrote it", &workflow.about),
        ("Added to every prompt by itself", &workflow.added),
    ] {
        if !text.trim().is_empty() {
            context += &format!("{what}: {}\n", text.trim());
        }
    }
    context += &identity(&workflow.graph);
    if !workflow.guide().is_empty() {
        context += &format!(
            "\nThe guide that is there already, which works:\n\n{}\n",
            workflow.guide()
        );
    }
    Asked {
        text: "Find out how to write prompts for this workflow, and save the guide.".into(),
        context,
        ..Asked::default()
    }
}

struct Learner<'a> {
    host: &'a dyn Host,
    keys: &'a dyn Keys,
    looks: usize,
    learned: Option<Learned>,
    /// Ends the work when the guide is there.
    done: Cancel,
    tell: &'a mut dyn FnMut(String),
}

const SAVE: &str = "save_guide";

impl Tools for Learner<'_> {
    fn list(&self) -> Vec<Tool> {
        let of_web = all().filter(|d| ["search_web", "read_webpage"].contains(&d.name));
        let of_web = of_web.map(|d| Tool {
            name: d.name,
            description: d.about.into(),
            input: (d.input)(),
        });
        let save = Tool {
            name: SAVE,
            description: "Saves what you found out. Use it once, at the end.".into(),
            input: object(&[
                (
                    "when*",
                    text("When to use the workflow, in one or two sentences"),
                ),
                ("guide*", text("The whole guide, as Markdown")),
                (
                    "sources",
                    list(
                        "Addresses of the pages that you used",
                        json!({"type": "string"}),
                    ),
                ),
            ]),
        };
        of_web.chain([save]).collect()
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        let tools = self.list();
        let tool = tools.iter().find(|t| t.name == name);
        let tool = tool.ok_or_else(|| format!("There is no tool {name}"))?;
        let input = check(input, &tool.input)?;
        if name == SAVE {
            return self.save(input);
        }
        if self.looks >= MOST_LOOKS {
            return Err("That was enough to read. Write the guide with what you have".into());
        }
        self.looks += 1;
        let about = |key: &str| input[key].as_str().unwrap_or_default().to_string();
        if name == "search_web" {
            (self.tell)(format!("Searching for {}", about("words")));
            web::search(self.host, self.keys, input, cancel)
        } else {
            (self.tell)(format!("Reading {}", about("address")));
            web::read(input, cancel)
        }
    }

    fn unfinished(&mut self) -> Option<String> {
        let missing = self.learned.is_none();
        missing
            .then(|| "The guide is not saved yet. Use save_guide now, with what you have.".into())
    }
}

impl Learner<'_> {
    fn save(&mut self, input: Value) -> Result<Output, String> {
        #[derive(Deserialize)]
        struct Input {
            when: String,
            guide: String,
            #[serde(default)]
            sources: Vec<String>,
        }
        let input: Input = parse(input)?;
        let (about, guide) = (input.when.trim(), input.guide.trim());
        if about.is_empty() || guide.len() < SHORTEST_GUIDE {
            return Err("Give `when`, and the whole guide with all its parts".into());
        }
        let is_page = |s: &String| s.starts_with("https://") || s.starts_with("http://");
        self.learned = Some(Learned {
            about: about.into(),
            guide: guide.into(),
            sources: input.sources.into_iter().filter(is_page).collect(),
        });
        self.done.cancel();
        Ok("Saved".to_string().into())
    }
}

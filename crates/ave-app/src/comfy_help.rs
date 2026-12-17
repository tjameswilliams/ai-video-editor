//! An AI that sets up what can be set in a workflow, and asks if it is not
//! clear.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Agent, AgentError, Cancel, Entry, Error, Event, Keys, Model};
use ave_connect::{Comfy, Workflow};
use ave_tools::{ARRANGING, Arranger};

use crate::ai::access;

/// The talk about one workflow.
#[derive(Default)]
pub struct Help {
    log: Vec<Entry>,
    /// What the AI does now. Nothing if it is done.
    pub doing: Option<(Cancel, String)>,
    pub problem: Option<String>,
}

pub enum Message {
    Doing(String),
    Added(Entry),
    Changed(Box<Workflow>),
    /// Why it ended, if not well and not because people stopped it.
    Ended(Option<String>),
}

impl Drop for Help {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Help {
    /// Asks for something. What comes of it has to be given to
    /// [`Self::hear`].
    pub fn ask(
        &mut self,
        workflow: &Workflow,
        text: &str,
        comfy: Comfy,
        model: Model,
        keys: Arc<dyn Keys>,
    ) -> async_channel::Receiver<Message> {
        let asked = Arranger::asked(workflow, text, self.log.is_empty());
        self.log.push(Entry::Asked(asked));
        let (mut log, workflow) = (self.log.clone(), workflow.clone());
        let cancel = Cancel::default();
        self.doing = Some((cancel.clone(), "Thinking".into()));
        self.problem = None;
        let (tell, told) = async_channel::unbounded();
        thread::spawn(move || {
            let send = |message| _ = tell.try_send(message);
            let work = || -> Result<(), Option<String>> {
                let model = access(model, &*keys).map_err(Some)?;
                let mut changed = |w: &Workflow| send(Message::Changed(Box::new(w.clone())));
                let mut tools = Arranger::new(workflow, comfy, &mut changed);
                let agent = Agent {
                    model: &model,
                    eyes: None,
                    instructions: ARRANGING,
                    is_blind: false,
                };
                let mut hear = |event: Event| match event {
                    Event::Added(entry) => send(Message::Added(entry.clone())),
                    Event::Started(call, _) => send(Message::Doing(in_words(&call.name).into())),
                    Event::Finished(_) => send(Message::Doing("Thinking".into())),
                    _ => {}
                };
                let done = agent.run(&mut log, &mut tools, &mut Vec::new, &cancel, &mut hear);
                done.map_err(|e| match e {
                    AgentError::Ask(Error::Cancelled) => None,
                    e => Some(e.to_string()),
                })
            };
            // Without an end, the form would wait for one forever.
            let ended = catch_unwind(AssertUnwindSafe(work));
            let ended = ended
                .unwrap_or_else(|_| Err(Some("Something went wrong in the app itself".into())));
            send(Message::Ended(ended.err().flatten()));
        });
        told
    }

    /// Takes a message. Returns the workflow if the AI changed it.
    pub fn hear(&mut self, message: Message) -> Option<Workflow> {
        match message {
            Message::Doing(what) => {
                if let Some((_, doing)) = &mut self.doing {
                    *doing = what;
                }
            }
            Message::Added(entry) => self.log.push(entry),
            Message::Changed(workflow) => return Some(*workflow),
            Message::Ended(problem) => {
                self.doing = None;
                self.problem = problem;
            }
        }
        None
    }

    pub fn stop(&self) {
        if let Some((cancel, _)) = &self.doing {
            cancel.cancel();
        }
    }

    /// What the AI said last, since people asked the last time.
    pub fn said(&self) -> Option<&str> {
        let since = self.log.iter().rev();
        let mut since = since.take_while(|e| !matches!(e, Entry::Asked(_)));
        since.find_map(|entry| match entry {
            Entry::Answered(answer) if !answer.text.trim().is_empty() => Some(answer.text.trim()),
            _ => None,
        })
    }
}

fn in_words(tool: &str) -> &'static str {
    match tool {
        "find_nodes" | "explain_node" => "Reading the workflow",
        "try_inputs" => "Trying the inputs",
        _ => "Changing the inputs",
    }
}

//! Lets a prepared model work with tools.

mod common;

use std::thread;
use std::time::Duration;

use ave_ai::{
    Access, Agent, AgentError, Asked, Cancel, Ending, Entry, Error, Event, Model, Output, Protocol,
    Tool, Tools,
};
use common::{Reply, Server};
use serde_json::{Value, json};

/// Writes down what it is asked to do.
#[derive(Default)]
struct Notes {
    used: Vec<String>,
    unfinished: Option<String>,
}

impl Tools for Notes {
    fn list(&self) -> Vec<Tool> {
        let tool = |name| Tool {
            name,
            description: "Test".into(),
            input: json!({"type": "object"}),
        };
        vec![
            tool("note_down"),
            tool("break_it"),
            tool("look"),
            tool("wait_long"),
        ]
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        self.used.push(format!("{name} {input}"));
        match name {
            "break_it" => Err("It is broken".into()),
            "look" => Ok(Output {
                text: "Here".into(),
                pictures: vec![vec![1, 2, 3].into()],
            }),
            "wait_long" => {
                while !cancel.is_cancelled() {
                    thread::sleep(Duration::from_millis(1));
                }
                Err("stopped".into())
            }
            _ => Ok(format!("Noted {}", self.used.len()).into()),
        }
    }

    fn unfinished(&mut self) -> Option<String> {
        self.unfinished.take()
    }
}

fn asked(text: &str) -> Asked {
    Asked {
        text: text.into(),
        ..Asked::default()
    }
}

struct Chat {
    access: Access,
    eyes: Option<Access>,
    log: Vec<Entry>,
    tools: Notes,
    cancel: Cancel,
    /// What people ask while it is busy.
    more: Vec<Asked>,
    /// What was told about, in short.
    told: Vec<String>,
}

impl Chat {
    fn new(server: &Server) -> Self {
        Self {
            access: access(server.model(Protocol::Chat)),
            eyes: None,
            log: vec![Entry::Asked(asked("Note it"))],
            tools: Notes::default(),
            cancel: Cancel::default(),
            more: Vec::new(),
            told: Vec::new(),
        }
    }

    fn run_with(&mut self, on: &mut dyn FnMut(&Event)) -> Result<(), AgentError> {
        let agent = Agent {
            model: &self.access,
            eyes: self.eyes.as_ref(),
            instructions: "Take notes",
            is_blind: false,
        };
        let (told, more) = (&mut self.told, &mut self.more);
        let before = self.log.clone();
        let mut copy = before;
        let result = agent.run(
            &mut self.log,
            &mut self.tools,
            &mut || std::mem::take(more),
            &self.cancel,
            &mut |event| {
                on(&event);
                match event {
                    Event::Writing(partial) => told.push(format!("writing {}", partial.text)),
                    Event::Added(entry) => copy.push(entry.clone()),
                    Event::Changed(i, entry) => copy[i] = entry.clone(),
                    Event::Started(call, _) => told.push(format!("started {}", call.name)),
                    Event::Finished(result) => told.push(format!("finished {}", result.text)),
                    Event::Summarizing => told.push("summarizing".into()),
                    Event::CannotSee => told.push("blind".into()),
                }
            },
        );
        // Whoever listens can keep a copy of the log.
        assert_eq!(copy, self.log);
        result
    }

    fn run(&mut self) -> Result<(), AgentError> {
        self.run_with(&mut |_| {})
    }

    fn last_text(&self) -> &str {
        match self.log.last() {
            Some(Entry::Answered(answer)) => &answer.text,
            other => panic!("{other:?}"),
        }
    }
}

fn access(model: Model) -> Access {
    Access {
        model,
        key: String::new(),
    }
}

fn said(body: &Value) -> Vec<String> {
    let messages = body["messages"].as_array().unwrap().iter().skip(1);
    let text = |m: &Value| format!("{}: {}", m["role"].as_str().unwrap(), m["content"]);
    messages.map(text).collect()
}

#[test]
fn it_uses_tools_until_it_is_done() {
    let server = Server::new(vec![
        Reply::chat(
            "First",
            &[("note_down", json!({"a": 1})), ("break_it", json!({}))],
        ),
        Reply::chat("Done", &[]),
    ]);
    let mut chat = Chat::new(&server);
    chat.run().unwrap();
    assert_eq!(chat.tools.used, ["note_down {\"a\":1}", "break_it {}"]);
    assert_eq!(chat.last_text(), "Done");
    assert_eq!(
        chat.told,
        [
            "writing First",
            "started note_down",
            "finished Noted 1",
            "started break_it",
            "finished It is broken",
            "writing Done"
        ]
    );
    assert_eq!(
        said(&server.body(1)),
        [
            "user: \"Note it\"",
            "assistant: \"First\"",
            "tool: \"Noted 1\"",
            "tool: \"It is broken\""
        ]
    );
    let Entry::Results(results) = &chat.log[2] else {
        panic!()
    };
    assert_eq!([results[0].failed, results[1].failed], [false, true]);
}

#[test]
fn wrong_calls_are_explained_to_the_model() {
    let broken = json!({"choices": [{"finish_reason": "stop", "delta": {"tool_calls": [
        {"index": 0, "id": "a", "function": {"name": "note_down", "arguments": "{\"a"}},
        {"index": 1, "id": "b", "function": {"name": "fly", "arguments": "{}"}},
    ]}}]});
    let cut_off = json!({"choices": [{"finish_reason": "length", "delta": {"tool_calls": [
        {"index": 0, "id": "c", "function": {"name": "note_down", "arguments": "{}"}},
    ]}}]});
    let server = Server::new(vec![
        Reply::events(&[broken]),
        Reply::events(&[cut_off]),
        Reply::chat("Sorry", &[]),
    ]);
    let mut chat = Chat::new(&server);
    chat.run().unwrap();
    assert!(chat.tools.used.is_empty());
    let last = said(&server.body(2)).join("\n");
    for words in [
        "JSON object",
        "no tool fly. There are: note_down",
        "was cut off",
    ] {
        assert!(last.contains(words), "{words}: {last}");
    }
}

#[test]
fn it_gives_up_when_nothing_works() {
    let server = Server::new(vec![Reply::chat("", &[("break_it", json!({}))])]);
    let mut chat = Chat::new(&server);
    assert_eq!(chat.run(), Err(AgentError::Failing("It is broken".into())));
    assert_eq!(server.count(), 5);
}

#[test]
fn people_can_add_something_while_it_works() {
    let server = Server::new(vec![
        Reply::chat("Done", &[]),
        Reply::chat("Also done", &[]),
    ]);
    let mut chat = Chat::new(&server);
    chat.log.push(Entry::Reminded("Be quick".into()));
    chat.more = vec![asked("In red")];
    chat.run().unwrap();
    assert_eq!(server.count(), 1);
    // Messages in a row are sent as one.
    assert_eq!(
        said(&server.body(0)),
        ["user: \"Note it\\n\\nBe quick\\n\\nIn red\""]
    );
}

#[test]
fn it_is_reminded_of_what_it_planned_and_promised() {
    let server = Server::new(vec![
        Reply::chat("I'll use note_down for this.", &[]),
        Reply::chat("Half of it is done", &[]),
        Reply::chat("All done", &[]),
    ]);
    let mut chat = Chat::new(&server);
    chat.tools.unfinished = Some("Step 2 is left".into());
    chat.run().unwrap();
    assert_eq!(chat.last_text(), "All done");
    assert!(said(&server.body(1))[2].contains("nothing was done"));
    assert!(said(&server.body(2))[4].contains("Step 2 is left"));

    // Questions are for people.
    let server = Server::new(vec![Reply::chat("Shall I go on?", &[])]);
    let mut chat = Chat::new(&server);
    chat.tools.unfinished = Some("Step 2 is left".into());
    chat.run().unwrap();
    assert_eq!(server.count(), 1);
}

#[test]
fn stopping_keeps_what_was_written() {
    let start = Reply::events(&[json!({"choices": [{"delta": {"content": "Half"}}]})]);
    let server = Server::new(vec![Reply {
        hangs: true,
        ..start
    }]);
    let mut chat = Chat::new(&server);
    let cancel = chat.cancel.clone();
    let stopped = chat.run_with(&mut |event| {
        if matches!(event, Event::Writing(_)) {
            cancel.cancel();
        }
    });
    assert_eq!(stopped, Err(AgentError::Ask(Error::Cancelled)));
    let Some(Entry::Answered(answer)) = chat.log.last() else {
        panic!()
    };
    assert_eq!(
        (answer.text.as_str(), answer.ending),
        ("Half", Ending::Stopped)
    );
}

#[test]
fn stopping_a_tool_or_everything() {
    let calls = [("wait_long", json!({})), ("note_down", json!({}))];
    let server = Server::new(vec![Reply::chat("", &calls), Reply::chat("Fine", &[])]);
    let stop = |event: &Event| {
        if let Event::Started(call, cancel) = event
            && call.name == "wait_long"
        {
            let cancel = cancel.clone();
            thread::spawn(move || cancel.cancel());
        }
    };
    let mut chat = Chat::new(&server);
    chat.run_with(&mut |event| stop(event)).unwrap();
    assert_eq!(chat.tools.used, ["wait_long {}", "note_down {}"]);
    assert!(said(&server.body(1))[2].contains("People stopped this"));

    // Every call has a result, so that the chat can go on later.
    let server = Server::new(vec![Reply::chat("", &calls)]);
    let mut chat = Chat::new(&server);
    let cancel = chat.cancel.clone();
    let result = chat.run_with(&mut |event| {
        if matches!(event, Event::Started(..)) {
            cancel.cancel();
        }
    });
    assert_eq!(result, Err(AgentError::Ask(Error::Cancelled)));
    assert_eq!(chat.tools.used, ["wait_long {}"]);
    let Some(Entry::Results(results)) = chat.log.last() else {
        panic!()
    };
    assert_eq!(results.len(), 2);
}

#[test]
fn pictures_are_described_for_models_that_cannot_see() {
    let server = Server::new(vec![
        Reply::chat("", &[("look", json!({}))]),
        Reply::error(400, "This model does not support image input"),
        Reply::chat("I see a cat", &[]),
    ]);
    let eyes = Server::new(vec![Reply::chat("A cat", &[])]);
    let mut chat = Chat::new(&server);
    chat.eyes = Some(access(eyes.model(Protocol::Chat)));
    chat.run().unwrap();
    assert!(chat.told.contains(&"blind".into()));
    assert!(eyes.body(0).to_string().contains("image_url"));
    let last = server.body(2).to_string();
    assert!(
        last.contains("A cat") && !last.contains("image_url"),
        "{last}"
    );
}

#[test]
fn long_chats_are_summarized_on_the_way() {
    let long = "word ".repeat(400);
    let server = Server::new(vec![
        Reply::chat("", &[("note_down", json!({"text": long}))]),
        Reply::chat("", &[("note_down", json!({"text": long}))]),
        Reply::chat("Two notes were made", &[]),
        Reply::chat("Done", &[]),
    ]);
    let mut chat = Chat::new(&server);
    chat.access.model.context = Some(1200);
    chat.run().unwrap();
    assert!(chat.told.contains(&"summarizing".into()));
    let summary = said(&server.body(2));
    assert!(summary.last().unwrap().contains("Write a summary"));
    let after = said(&server.body(3));
    assert_eq!(after.len(), 1);
    assert!(after[0].contains("Two notes were made") && after[0].contains("Note it"));
    assert_eq!(chat.last_text(), "Done");
}

#[test]
fn thoughts_that_no_longer_fit_are_left_out() {
    let thinks = |text: &str| {
        Reply::events(&[
            json!({"type": "content_block_start", "index": 0, "content_block":
                {"type": "thinking", "thinking": "", "signature": "xyz"}}),
            json!({"type": "content_block_start", "index": 1, "content_block":
                {"type": "text", "text": ""}}),
            json!({"type": "content_block_delta", "index": 1,
                "delta": {"type": "text_delta", "text": text}}),
            json!({"type": "message_stop"}),
        ])
    };
    let server = Server::new(vec![
        thinks("One"),
        Reply::error(
            400,
            "messages.1.content.0: Invalid `signature` in `thinking` block.",
        ),
        thinks("Two"),
    ]);
    let mut chat = Chat::new(&server);
    chat.access.model.protocol = Protocol::Anthropic;
    chat.run().unwrap();
    chat.log.push(Entry::Asked(asked("And now?")));
    // The copy that others keep still has the thoughts, so it is not compared.
    let agent = Agent {
        model: &chat.access,
        eyes: None,
        instructions: "",
        is_blind: false,
    };
    let mut none = Vec::new;
    agent
        .run(
            &mut chat.log,
            &mut chat.tools,
            &mut none,
            &chat.cancel,
            &mut |_| {},
        )
        .unwrap();
    assert_eq!(chat.last_text(), "Two");
    assert!(server.body(1).to_string().contains("xyz"));
    assert!(!server.body(2).to_string().contains("xyz"));
}

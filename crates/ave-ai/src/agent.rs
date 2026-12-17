//! A model that works in steps: it uses tools, sees what they give back, and
//! goes on until it is done.

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ask::{Cancel, Error, Partial, Request, Tool, ask};
use crate::author::Access;
use crate::message::{Answer, Ending, Message, Part, Picture, ToolCall, ToolResult, tokens_in};

/// Answers for one thing that people ask. Far more than any work takes.
const MOST_ROUNDS: u32 = 500;
/// Steps in a row in which nothing worked.
const MOST_FAILURES: u32 = 5;
/// Times it is told to go on by itself.
const MOST_REMINDERS: u32 = 5;
/// The part of a model's room that a conversation may fill.
const FULL: f64 = 0.8;
/// A shorter conversation is not worth a summary.
const LEAST_TO_SUMMARIZE: usize = 5;
/// The most letters that a tool may give back.
const LONGEST_RESULT: usize = 20_000;

/// One thing in the log of a chat. Logs only ever get longer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Entry {
    Asked(Asked),
    /// Something that the app told the model by itself.
    Reminded(String),
    Answered(Answer),
    Results(Vec<ToolResult>),
    /// All that came before, in short. Models see nothing from before this.
    Summary(Summary),
}

/// What people asked.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Asked {
    pub text: String,
    pub pictures: Vec<Picture>,
    pub documents: Vec<Document>,
    /// What the model has to know about the project at this moment.
    pub context: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Document {
    pub name: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    pub text: String,
    /// What the model was working on, word for word. Nothing if it was done.
    pub unfinished: Option<String>,
}

/// What the model can use.
pub trait Tools {
    fn list(&self) -> Vec<Tool>;

    /// Uses a tool. This may take long, but not after `cancel`.
    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String>;

    /// What to tell the model when it stops while there is more to do.
    fn unfinished(&mut self) -> Option<String> {
        None
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Output {
    pub text: String,
    pub pictures: Vec<Picture>,
}

impl From<String> for Output {
    fn from(text: String) -> Self {
        Self {
            text,
            pictures: Vec::new(),
        }
    }
}

pub enum Event<'a> {
    Writing(Partial<'a>),
    /// This is new in the log.
    Added(&'a Entry),
    /// This replaces the entry at that place.
    Changed(usize, &'a Entry),
    /// A tool is at work, and can be stopped by itself.
    Started(&'a ToolCall, Cancel),
    Finished(&'a ToolResult),
    Summarizing,
    /// The model turns out not to take pictures.
    CannotSee,
}

#[derive(Clone, Debug, PartialEq)]
pub enum AgentError {
    Ask(Error),
    Failing(String),
    Endless,
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ask(e) => e.fmt(f),
            Self::Failing(problem) => write!(
                f,
                "Stopped, because {MOST_FAILURES} steps in a row failed. The last problem: {problem}"
            ),
            Self::Endless => write!(f, "Stopped after {MOST_ROUNDS} steps"),
        }
    }
}

impl std::error::Error for AgentError {}

impl From<Error> for AgentError {
    fn from(e: Error) -> Self {
        Self::Ask(e)
    }
}

pub struct Agent<'a> {
    pub model: &'a Access,
    /// Describes pictures if the model itself cannot see them.
    pub eyes: Option<&'a Access>,
    pub instructions: &'a str,
    /// Whether the model is known not to take pictures.
    pub is_blind: bool,
}

impl Agent<'_> {
    /// Goes on with a chat until the model is done. `steer` gives what people
    /// asked in the meantime. After an error the log is fit to go on with.
    pub fn run(
        mut self,
        log: &mut Vec<Entry>,
        tools: &mut dyn Tools,
        steer: &mut dyn FnMut() -> Vec<Asked>,
        cancel: &Cancel,
        tell: &mut dyn FnMut(Event),
    ) -> Result<(), AgentError> {
        let list = tools.list();
        let mut failures = 0;
        let mut reminders = 0;
        let mut was_nudged = false;
        for _ in 0..MOST_ROUNDS {
            for asked in steer() {
                add(log, Entry::Asked(asked), tell);
            }
            if self.is_full(log, &list) {
                tell(Event::Summarizing);
                let summary = self.summary_of(log, &list, cancel)?;
                add(log, Entry::Summary(summary), tell);
            }
            let answer = self.answer(log, &list, cancel, tell)?;
            if answer.is_empty() {
                // Some models have nothing to add after their last tool.
                return Ok(());
            }
            let (text, calls) = (answer.text.clone(), answer.calls.clone());
            let was_cut_off = answer.ending == Ending::CutOff;
            add(log, Entry::Answered(answer), tell);

            if !calls.is_empty() {
                let results = use_tools(&calls, was_cut_off, &list, tools, cancel, tell);
                let problem = results.iter().all(|r| r.failed).then(|| results.last());
                let problem = problem.flatten().map(|r| r.text.clone());
                add(log, Entry::Results(results), tell);
                if cancel.is_cancelled() {
                    return Err(Error::Cancelled.into());
                }
                match problem {
                    Some(problem) if failures + 1 == MOST_FAILURES => {
                        return Err(AgentError::Failing(problem));
                    }
                    Some(_) => failures += 1,
                    None => failures = 0,
                }
                continue;
            }

            let more = steer();
            if !more.is_empty() {
                for asked in more {
                    add(log, Entry::Asked(asked), tell);
                }
                continue;
            }
            let reminder = if was_cut_off {
                Some("Your answer was cut off. Go on where it stopped.".into())
            } else if !was_nudged && only_talks(&text, &list) {
                was_nudged = true;
                Some(
                    "You said what you would do, but nothing was done. Use the tool now, or say \
                     why not."
                        .into(),
                )
            } else if text.trim_end().ends_with('?') {
                None
            } else {
                tools.unfinished()
            };
            match reminder.filter(|_| reminders < MOST_REMINDERS) {
                Some(reminder) => add(log, Entry::Reminded(reminder), tell),
                None => return Ok(()),
            }
            reminders += 1;
        }
        Err(AgentError::Endless)
    }

    /// Asks the model for its next answer.
    fn answer(
        &mut self,
        log: &mut Vec<Entry>,
        tools: &[Tool],
        cancel: &Cancel,
        tell: &mut dyn FnMut(Event),
    ) -> Result<Answer, Error> {
        let mut could_recall = true;
        loop {
            if self.is_blind {
                self.describe_pictures(log, cancel, tell)?;
            }
            let messages = messages_in(log, self.is_blind);
            let mut written = String::new();
            let answer = self.ask(&messages, tools, cancel, &mut |partial| {
                partial.text.clone_into(&mut written);
                tell(Event::Writing(partial));
            });
            match answer {
                Err(e) if !self.is_blind && e.refuses_pictures() => {
                    self.is_blind = true;
                    tell(Event::CannotSee);
                }
                Err(e) if could_recall && e.refuses_thoughts() => {
                    could_recall = false;
                    for entry in log.iter_mut() {
                        if let Entry::Answered(answer) = entry {
                            answer.forget_thoughts();
                        }
                    }
                }
                Err(Error::Cancelled) => {
                    // What people could read already is part of the chat.
                    if !written.trim().is_empty() {
                        let answer = Answer {
                            text: written,
                            ending: Ending::Stopped,
                            ..Answer::default()
                        };
                        add(log, Entry::Answered(answer), tell);
                    }
                    return Err(Error::Cancelled);
                }
                answer => return answer,
            }
        }
    }

    fn ask(
        &self,
        messages: &[Message],
        tools: &[Tool],
        cancel: &Cancel,
        progress: &mut dyn FnMut(Partial),
    ) -> Result<Answer, Error> {
        let request = Request {
            system: self.instructions,
            messages,
            tools,
            thinks: true,
        };
        let Access { model, key } = self.model;
        ask(model, key, &request, cancel, progress)
    }

    fn is_full(&self, log: &[Entry], tools: &[Tool]) -> bool {
        let visible = &log[start_of(log)..];
        if visible.len() < LEAST_TO_SUMMARIZE {
            return false;
        }
        let tokens = tokens_of(log, self.instructions, tools);
        tokens as f64 > self.model.model.room() as f64 * FULL
    }

    /// Has the model write down what the next one has to know.
    fn summary_of(&self, log: &[Entry], tools: &[Tool], cancel: &Cancel) -> Result<Summary, Error> {
        let mut messages = messages_in(log, self.is_blind);
        append(
            &mut messages,
            vec![Part::Text(include_str!("summary.md").into())],
        );
        let mut answer = self.ask(&messages, tools, cancel, &mut |_| {});
        if matches!(
            answer,
            Err(Error::Failed {
                status: 400..=422,
                ..
            })
        ) {
            // Most likely it is too long, so leave out what takes most room.
            messages.iter_mut().for_each(shorten);
            answer = self.ask(&messages, tools, cancel, &mut |_| {});
        }
        let text = answer?.text.trim().to_string();
        if text.is_empty() {
            return Err(Error::Broken("the model wrote no summary".into()));
        }
        let is_done = matches!(log.last(), Some(Entry::Answered(a)) if a.calls.is_empty());
        let asked = log.iter().rev().find_map(|entry| match entry {
            Entry::Asked(asked) => Some(asked.text.clone()),
            Entry::Summary(summary) => summary.unfinished.clone(),
            _ => None,
        });
        Ok(Summary {
            text,
            unfinished: asked.filter(|_| !is_done),
        })
    }

    /// Has another model put into words what this one cannot see.
    fn describe_pictures(
        &self,
        log: &mut [Entry],
        cancel: &Cancel,
        tell: &mut dyn FnMut(Event),
    ) -> Result<(), Error> {
        let start = start_of(log);
        for (i, entry) in log.iter_mut().enumerate().skip(start) {
            let pictures: Vec<&mut Picture> = match entry {
                Entry::Asked(asked) => asked.pictures.iter_mut().collect(),
                Entry::Results(results) => {
                    results.iter_mut().flat_map(|r| &mut r.pictures).collect()
                }
                _ => Vec::new(),
            };
            let mut is_changed = false;
            for picture in pictures.into_iter().filter(|p| p.words.is_none()) {
                let words = match self.eyes {
                    Some(eyes) => describe(picture, eyes, cancel),
                    None => Err(Error::Broken("no model can look at pictures".into())),
                };
                picture.words = Some(match words {
                    Err(Error::Cancelled) => return Err(Error::Cancelled),
                    Err(e) => format!("You cannot see this picture. {e}"),
                    Ok(words) => words,
                });
                is_changed = true;
            }
            if is_changed {
                tell(Event::Changed(i, entry));
            }
        }
        Ok(())
    }
}

/// Replaces a finished conversation by its summary.
pub fn summarize(
    agent: &Agent,
    log: &[Entry],
    tools: &[Tool],
    cancel: &Cancel,
) -> Result<Entry, Error> {
    agent.summary_of(log, tools, cancel).map(Entry::Summary)
}

/// How much of a model's room a chat takes, in tokens.
pub fn tokens_of(log: &[Entry], instructions: &str, tools: &[Tool]) -> u64 {
    let visible = &log[start_of(log)..];
    let messages = messages_in(visible, false);
    // Services count the instructions and tools too.
    let is_counted = messages
        .iter()
        .any(|m| matches!(m, Message::Model(answer) if answer.tokens.is_some()));
    let extra = if is_counted {
        0
    } else {
        let tools = tools
            .iter()
            .map(|t| t.name.len() + t.description.len() + t.input.to_string().len());
        (instructions.len() + tools.sum::<usize>()) / 4
    };
    extra as u64 + tokens_in(&messages)
}

fn add(log: &mut Vec<Entry>, entry: Entry, tell: &mut dyn FnMut(Event)) {
    tell(Event::Added(&entry));
    log.push(entry);
}

/// Where the part of a log starts that models see.
fn start_of(log: &[Entry]) -> usize {
    let summary = log.iter().rposition(|e| matches!(e, Entry::Summary(_)));
    summary.unwrap_or(0)
}

/// What a model gets to see of a chat.
fn messages_in(log: &[Entry], is_blind: bool) -> Vec<Message> {
    let mut messages = Vec::new();
    for entry in &log[start_of(log)..] {
        match entry {
            Entry::Asked(asked) => append(&mut messages, parts_of(asked, is_blind)),
            Entry::Reminded(text) => append(&mut messages, vec![Part::Text(text.clone())]),
            Entry::Answered(answer) => messages.push(Message::Model(answer.clone())),
            Entry::Results(results) => {
                let mut results = results.clone();
                if is_blind {
                    for result in &mut results {
                        for picture in std::mem::take(&mut result.pictures) {
                            result.text += &format!("\n\n{}", in_words(&picture));
                        }
                    }
                }
                messages.push(Message::Results(results));
            }
            Entry::Summary(summary) => {
                let mut text = format!(
                    "This conversation was getting long. This is what happened so far:\n\n{}",
                    summary.text
                );
                if let Some(asked) = &summary.unfinished {
                    text += &format!(
                        "\n\nYou were still working on this request:\n\n{asked}\n\nGo on with it."
                    );
                }
                append(&mut messages, vec![Part::Text(text)]);
            }
        }
    }
    messages
}

/// Adds words of people. Not every local model takes two messages in a row.
fn append(messages: &mut Vec<Message>, mut parts: Vec<Part>) {
    match messages.last_mut() {
        Some(Message::User(last)) => last.append(&mut parts),
        _ => messages.push(Message::User(parts)),
    }
}

fn parts_of(asked: &Asked, is_blind: bool) -> Vec<Part> {
    let mut parts = Vec::new();
    if !asked.context.is_empty() {
        parts.push(Part::Text(format!(
            "<project>\n{}\n</project>",
            asked.context.trim()
        )));
    }
    for Document { name, text } in &asked.documents {
        parts.push(Part::Text(format!(
            "<document name={name:?}>\n{text}\n</document>"
        )));
    }
    for picture in &asked.pictures {
        parts.push(if is_blind {
            Part::Text(in_words(picture))
        } else {
            Part::Jpeg(picture.jpeg.clone())
        });
    }
    if !asked.text.trim().is_empty() {
        parts.push(Part::Text(asked.text.clone()));
    }
    parts
}

fn in_words(picture: &Picture) -> String {
    let words = picture.words.as_deref().unwrap_or("not described");
    format!("<picture>\n{words}\n</picture>")
}

fn describe(picture: &Picture, eyes: &Access, cancel: &Cancel) -> Result<String, Error> {
    let question = "Describe this picture for someone who edits a video with it and cannot see \
                    it: what is in it and where, any text word for word, the colors and the mood. \
                    At most 150 words.";
    let parts = vec![
        Part::Jpeg(picture.jpeg.clone()),
        Part::Text(question.into()),
    ];
    let request = Request {
        system: "You describe pictures.",
        messages: &[Message::User(parts)],
        tools: &[],
        thinks: false,
    };
    let answer = ask(&eyes.model, &eyes.key, &request, cancel, &mut |_| {})?;
    Ok(answer.text.trim().to_string())
}

/// Uses tools one after another, as each can depend on the one before it.
fn use_tools(
    calls: &[ToolCall],
    was_cut_off: bool,
    list: &[Tool],
    tools: &mut dyn Tools,
    cancel: &Cancel,
    tell: &mut dyn FnMut(Event),
) -> Vec<ToolResult> {
    let mut results = Vec::new();
    for call in calls {
        let output = if cancel.is_cancelled() {
            Err("People stopped this before it started.".into())
        } else if was_cut_off {
            Err(
                "Your answer was cut off, so nothing was done. Use fewer tools at once, or give \
                 them less text."
                    .into(),
            )
        } else if !list.iter().any(|tool| tool.name == call.name) {
            let names: Vec<_> = list.iter().map(|tool| tool.name).collect();
            let names = names.join(", ");
            Err(format!(
                "There is no tool {}. There are: {names}",
                call.name
            ))
        } else {
            match &call.input {
                Err(text) => Err(format!(
                    "The input has to be a JSON object, so nothing was done. You gave: {}",
                    cut(text, 500)
                )),
                Ok(input) => {
                    let part = cancel.part();
                    tell(Event::Started(call, part.clone()));
                    let output = tools.run(&call.name, input.clone(), &part);
                    if part.is_cancelled() && output.is_err() {
                        Err("People stopped this.".into())
                    } else {
                        output
                    }
                }
            }
        };
        let failed = output.is_err();
        let output = output.unwrap_or_else(Output::from);
        let result = ToolResult {
            call: call.id.clone(),
            text: cut(&output.text, LONGEST_RESULT),
            pictures: output.pictures,
            failed,
        };
        tell(Event::Finished(&result));
        results.push(result);
    }
    results
}

fn cut(text: &str, longest: usize) -> String {
    match text.char_indices().nth(longest) {
        Some((end, _)) => format!("{}\n(The rest was left out.)", &text[..end]),
        None => text.to_string(),
    }
}

/// Leaves out the parts of old messages that take most room.
fn shorten(message: &mut Message) {
    const LONGEST: usize = 600;
    match message {
        Message::User(parts) => {
            parts.retain(|part| matches!(part, Part::Text(_)));
            for part in parts {
                if let Part::Text(text) = part {
                    *text = cut(text, LONGEST * 5);
                }
            }
        }
        Message::Model(answer) => answer.forget_thoughts(),
        Message::Results(results) => {
            for result in results {
                result.text = cut(&result.text, LONGEST);
                result.pictures.clear();
            }
        }
    }
}

/// Whether a model without much practice wrote down a tool instead of using it.
fn only_talks(text: &str, tools: &[Tool]) -> bool {
    let is_question = text.trim_end().ends_with('?');
    let names_tool = |tool: &Tool| {
        // Names of a single word also occur in plain answers.
        tool.name.contains('_') && text.contains(tool.name)
    };
    let starts = [
        "I'll ",
        "I will ",
        "Let me ",
        "I'm going to ",
        "I\u{2019}ll ",
    ];
    let promises = starts.iter().any(|start| text.contains(start));
    let is_call = text.contains("\"name\"") || text.contains("<tool_call>");
    !is_question && (promises || is_call) && tools.iter().any(names_tool)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asked(text: &str) -> Entry {
        Entry::Asked(Asked {
            text: text.into(),
            ..Asked::default()
        })
    }

    #[test]
    fn models_see_everything_since_the_last_summary() {
        let picture = Picture {
            jpeg: vec![1],
            words: Some("A cat".into()),
        };
        let log = vec![
            asked("Old"),
            Entry::Summary(Summary {
                text: "Cut the intro".into(),
                unfinished: Some("Make it short".into()),
            }),
            Entry::Asked(Asked {
                text: "Look".into(),
                pictures: vec![picture.clone()],
                documents: vec![Document {
                    name: "a.txt".into(),
                    text: "Notes".into(),
                }],
                context: "Two tracks".into(),
            }),
            Entry::Results(vec![ToolResult {
                text: "Here".into(),
                pictures: vec![picture],
                ..ToolResult::default()
            }]),
        ];
        let messages = messages_in(&log, false);
        let [Message::User(parts), Message::Results(_)] = &messages[..] else {
            panic!("{messages:?}");
        };
        let Part::Text(summary) = &parts[0] else {
            panic!("{parts:?}")
        };
        assert!(summary.contains("Cut the intro") && summary.contains("Make it short"));
        assert_eq!(
            parts[1],
            Part::Text("<project>\nTwo tracks\n</project>".into())
        );
        assert_eq!(parts[3], Part::Jpeg(vec![1]));
        assert_eq!(parts[4], Part::Text("Look".into()));

        let messages = messages_in(&log, true);
        assert_eq!(
            tokens_in(&messages),
            tokens_in(&messages_in(&log[1..], true))
        );
        let saved = serde_json::to_string(&messages).unwrap();
        assert!(!saved.contains("jpeg"), "{saved}");
        assert_eq!(saved.matches("A cat").count(), 2);
    }

    #[test]
    fn promises_are_told_from_answers() {
        let tool = |name| Tool {
            name,
            description: "".into(),
            input: json!({}),
        };
        let tools = [tool("split_clip"), tool("delete")];
        for text in [
            "I'll use split_clip to cut it in two.",
            "{\"name\": \"split_clip\", \"arguments\": {}}",
        ] {
            assert!(only_talks(text, &tools), "{text}");
        }
        for text in [
            "I cut the clip in two with split_clip.",
            "Let me know what to delete.",
            "I'll use split_clip at 3 seconds, is that right?",
        ] {
            assert!(!only_talks(text, &tools), "{text}");
        }
    }
}

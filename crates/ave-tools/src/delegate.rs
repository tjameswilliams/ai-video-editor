//! Handing a whole task to another run of an AI model, which has only the tools
//! for it and gives back a summary. The model in the chat does not have to read
//! every step of that.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use ave_ai::{Access, Agent, AgentError, Asked, Cancel, Entry, Error, Event, Output, Tool, Tools};
use ave_core::model::TrackKind;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::describe::{Names, View, changes, media_line, short, view};
use crate::input::{number, object, parse, text};
use crate::{Def, Group, Toolbox, styles_in_words};

type Done = Result<Output, String>;

/// Tools that one helper may use. Whoever needs more goes in circles.
const MOST_STEPS: usize = 80;
const LONGEST_PROBLEM: usize = 240;
/// Problems to remember of each kind of helper in a project.
const MOST_LESSONS: usize = 5;
const REVIEW: &str = "Clips to review";

const TASK: &str = "Everything it has to know, as it sees nothing of this chat: what you need and for what, how it should be, and the ids or names of the files and clips that it is about";

pub const TOOLS: &[Def] = &[
    Def {
        name: "delegate_making",
        group: Group::Helping,
        about: "Gives a helper the task to make new media with workflows: it chooses the workflow, looks for references in the media, writes the prompts, and looks at the results. Use this for shots, pictures, music and speech where you would have to read a workflow and write long prompts yourself. Give one task at a time. The files are in the media then, not on the timeline.",
        input: || object(&[("task*", text(TASK))]),
        run: |tools, input, cancel| hand_over(tools, &MAKING, input, cancel),
        label: "A helper makes new media",
    },
    Def {
        name: "delegate_looking",
        group: Group::Helping,
        about: "Gives a helper the task to find something out about the footage, such as the best moments, everything that is said about a topic, or shots that fit a description. It reads and looks through all of it, and tells you only what matters, with times and ids. It changes nothing. Do it yourself if one or two tools are enough.",
        input: || object(&[("task*", text(TASK))]),
        run: |tools, input, cancel| hand_over(tools, &LOOKING, input, cancel),
        label: "A helper looks through the footage",
    },
    Def {
        name: "delegate_clip_search",
        group: Group::Helping,
        about: "Gives a helper the task to find real recordings on the web, of somebody who says something or of something that happened. It finds the moments, downloads only those, and puts them on a track of their own with markers, for people to choose from.",
        input: || {
            object(&[
                ("who*", text("Who or what has to be seen")),
                (
                    "moment*",
                    text("What they say, in substance, or what happens"),
                ),
                ("most", number("How many to find, from 1 to 5. Usually 2")),
                (
                    "notes",
                    text("What else is known, such as the year, the place or the program"),
                ),
            ])
        },
        run: search_clips,
        label: "A helper searches for clips",
    },
];

/// Who does the work that is handed over.
#[derive(Clone)]
pub struct Crew {
    pub model: Access,
    /// Describes pictures if the model itself cannot see them.
    pub eyes: Option<Access>,
    pub is_blind: bool,
    pub lessons: Arc<Lessons>,
}

/// What a helper does right now, for people to follow.
#[derive(Debug, Clone, PartialEq)]
pub enum HelperStep {
    Started { tool: String, input: Value },
    Ended { failed: bool },
}

struct Kind {
    name: &'static str,
    instructions: &'static str,
    tools: &'static [&'static str],
}

const MAKING: Kind = Kind {
    name: "making",
    instructions: include_str!("delegate/making.md"),
    tools: &[
        "list_workflows",
        "read_workflow",
        "generate",
        "generate_again",
        "make_picture",
        "save_part",
        "save_frame",
        "list_media",
        "look_at",
        "look_at_media",
        "get_timeline",
        "get_details",
        "read_transcript",
        "read_style_guide",
    ],
};

const LOOKING: Kind = Kind {
    name: "looking",
    instructions: include_str!("delegate/looking.md"),
    tools: &[
        "get_timeline",
        "get_details",
        "list_media",
        "look_at",
        "look_at_media",
        "find_in_picture",
        "find_scenes",
        "read_scenes",
        "search_scenes",
        "transcribe",
        "read_transcript",
        "search_transcript",
        "find_silence",
    ],
};

const HUNTING: Kind = Kind {
    name: "hunting",
    instructions: include_str!("delegate/hunting.md"),
    tools: &[
        "search_web",
        "read_webpage",
        "read_subtitles",
        "download_video",
        "list_media",
        "look_at_media",
        "transcribe",
        "read_transcript",
        "search_transcript",
        "get_timeline",
        "add_clip",
        "trim_item",
        "move_item",
        "delete_items",
        "add_marker",
    ],
};

/// What went wrong for helpers before, as long as the app runs. The next one
/// starts knowing nothing, and would run into the same wall.
#[derive(Default)]
pub struct Lessons(Mutex<HashMap<(String, &'static str), Vec<Lesson>>>);

#[derive(Debug, Clone, PartialEq)]
struct Lesson {
    tool: String,
    problem: String,
    /// Whether the tool worked later on.
    is_solved: bool,
}

impl Lessons {
    fn of(&self, project: &str, kind: &'static str) -> Vec<Lesson> {
        let all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let found = all.get(&(project.to_string(), kind));
        found.cloned().unwrap_or_default()
    }

    /// Remembers the newest ones. `worked` are tools that had no problem.
    fn learn(&self, project: &str, kind: &'static str, new: &[Lesson], worked: &[String]) {
        let mut all = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let known = all.entry((project.to_string(), kind)).or_default();
        known.retain(|old| {
            let same = |l: &Lesson| l.tool == old.tool && l.problem == old.problem;
            !new.iter().any(same)
        });
        for old in known.iter_mut().filter(|old| worked.contains(&old.tool)) {
            old.is_solved = true;
        }
        known.splice(0..0, new.iter().cloned());
        known.truncate(MOST_LESSONS);
    }
}

fn in_words(lessons: &[Lesson]) -> String {
    let mut text = String::from("What went wrong for helpers before you:\n");
    for Lesson {
        tool,
        problem,
        is_solved,
    } in lessons
    {
        text += &match is_solved {
            true => format!("- {tool}: {problem:?}. It worked later, so use it.\n"),
            false => format!(
                "- {tool}: {problem:?}. It never worked. Do not do the same again: change what the error names, take another way, or report that it is not possible.\n"
            ),
        };
    }
    text
}

/// The tools of a helper, and what came of using them.
struct Few<'a> {
    tools: &'a mut Toolbox,
    kind: &'a Kind,
    steps: usize,
    /// How often each tool was used, in the order of their first use.
    used: Vec<(String, usize)>,
    lessons: Vec<Lesson>,
}

impl Tools for Few<'_> {
    fn list(&self) -> Vec<Tool> {
        let is_here = |tool: &Tool| self.kind.tools.contains(&tool.name);
        let mut tools = self.tools.list();
        tools.retain(is_here);
        tools
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        if !self.kind.tools.contains(&name) {
            return Err(format!("There is no tool {name}"));
        }
        if self.steps >= MOST_STEPS {
            return Err("You have taken too many steps. Write your last message now".into());
        }
        self.steps += 1;
        match self.used.iter_mut().find(|(tool, _)| tool == name) {
            Some((_, count)) => *count += 1,
            None => self.used.push((name.into(), 1)),
        }
        self.tools.host.show_help(HelperStep::Started {
            tool: name.into(),
            input: input.clone(),
        });
        let done = self.tools.run(name, input, cancel);
        let failed = done.is_err();
        self.tools.host.show_help(HelperStep::Ended { failed });
        if !cancel.is_cancelled() {
            self.note(name, done.as_ref().err());
        }
        done
    }
}

impl Few<'_> {
    /// Keeps the first problem of every tool, and whether it worked at last.
    fn note(&mut self, tool: &str, problem: Option<&String>) {
        let known = self.lessons.iter_mut().find(|l| l.tool == tool);
        match (known, problem) {
            (Some(lesson), problem) => lesson.is_solved = problem.is_none(),
            (None, Some(problem)) => self.lessons.push(Lesson {
                tool: tool.into(),
                problem: problem.chars().take(LONGEST_PROBLEM).collect(),
                is_solved: false,
            }),
            (None, None) => {}
        }
    }
}

fn hand_over(tools: &mut Toolbox, kind: &Kind, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        task: String,
    }
    let Wish { task } = parse(input)?;
    if task.trim().is_empty() {
        return Err("Say what the task is".into());
    }
    work(tools, kind, task, cancel)
}

/// Runs a helper until its task is done.
fn work(tools: &mut Toolbox, kind: &Kind, task: String, cancel: &Cancel) -> Done {
    let crew = tools.crew.clone();
    let crew = crew.ok_or("There are no helpers here. Do it yourself")?;
    let (media, timeline) = (tools.media()?, tools.timeline()?);
    let name = {
        let id = tools.project.clone();
        tools.library(move |l| l.project(&id))?.name
    };
    let mut context = view(&View {
        project: &name,
        timeline: &timeline,
        media: &media,
        selected: &[],
        playhead: 0.0,
    });
    if kind.tools.contains(&"list_workflows") {
        let workflows = tools.run("list_workflows", json!({}), cancel);
        if let Ok(workflows) = workflows {
            context += &format!("The workflows:\n{}\n", workflows.text.trim());
        }
    }
    let known = crew.lessons.of(&tools.project, kind.name);
    if !known.is_empty() {
        context += &in_words(&known);
    }
    let mut instructions = format!(
        "{}\n{}",
        include_str!("delegate/common.md"),
        kind.instructions
    );
    instructions += &styles_in_words(&tools.styles()?);

    let mut log = vec![Entry::Asked(Asked {
        text: task,
        context,
        ..Asked::default()
    })];
    let mut few = Few {
        tools,
        kind,
        steps: 0,
        used: vec![],
        lessons: vec![],
    };
    let agent = Agent {
        model: &crew.model,
        eyes: crew.eyes.as_ref(),
        instructions: &instructions,
        is_blind: crew.is_blind,
    };
    let mut hear = |_: Event| {};
    let ended = agent.run(&mut log, &mut few, &mut Vec::new, cancel, &mut hear);
    let Few { used, lessons, .. } = few;
    let has_lesson = |tool: &String| lessons.iter().any(|l| l.tool == *tool);
    let worked = used.iter().map(|(tool, _)| tool.clone());
    let worked: Vec<String> = worked.filter(|t| !has_lesson(t)).collect();
    crew.lessons
        .learn(&tools.project, kind.name, &lessons, &worked);

    let said = match &ended {
        Ok(()) => last_words(&log),
        Err(AgentError::Ask(Error::Cancelled)) => "People stopped the helper.".into(),
        Err(e) => format!("The helper could not finish. {e}"),
    };
    let mut report = Report::new(said);
    report.add_used(&used);
    // What it says it did may not be all, or not be so.
    let (media_now, timeline_now) = (tools.media()?, tools.timeline()?);
    let is_new = |m: &&ave_store::MediaItem| media.iter().all(|old| old.id != m.id);
    let new: Vec<String> = media_now.iter().filter(is_new).map(media_line).collect();
    report.add("New files", &new);
    if timeline_now != timeline {
        let names = Names::new(&media_now);
        let changed = changes(&timeline, &timeline_now, &names);
        report.add("On the timeline", &[changed]);
    }
    let blocked = lessons.iter().filter(|l| !l.is_solved);
    let blocked = blocked.map(|l| format!("{}: {}", l.tool, l.problem));
    let blocked: Vec<String> = blocked.collect();
    report.add(
        "This did not work until the end. If it was needed, solve it before you give the task to another helper, or tell people",
        &blocked,
    );
    let did_something = !new.is_empty() || timeline_now != timeline;
    match ended {
        Err(_) if !did_something => Err(report.0),
        _ => Ok(report.0.into()),
    }
}

struct Report(String);

impl Report {
    fn new(said: String) -> Self {
        Self(said)
    }

    fn add(&mut self, heading: &str, lines: &[String]) {
        if !lines.is_empty() {
            self.0 += &format!("\n\n{heading}:\n{}", lines.join("\n"));
        }
    }

    fn add_used(&mut self, used: &[(String, usize)]) {
        if used.is_empty() {
            self.0 += "\n\n(It used no tools.)";
            return;
        }
        let used = used.iter().map(|(tool, count)| match count {
            1 => tool.clone(),
            count => format!("{tool} {count} times"),
        });
        let used: Vec<String> = used.collect();
        self.0 += &format!("\n\n(It used {}.)", used.join(", "));
    }
}

/// What the model said at the end.
fn last_words(log: &[Entry]) -> String {
    let mut answers = log.iter().rev().filter_map(|entry| match entry {
        Entry::Answered(answer) => Some(answer.text.trim()),
        _ => None,
    });
    let said = answers.find(|text| !text.is_empty());
    said.unwrap_or("The helper is done, but said nothing.")
        .into()
}

fn search_clips(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        who: String,
        moment: String,
        most: Option<f64>,
        notes: Option<String>,
    }
    let wish: Wish = parse(input)?;
    let most = wish.most.unwrap_or(2.0).round().clamp(1.0, 5.0);
    let is_review = |t: &&ave_core::model::Track| t.name == REVIEW && t.kind == TrackKind::Video;
    let before = tools.timeline()?;
    if !before.tracks.iter().any(|t| is_review(&t)) {
        tools.edit(|t| {
            t.add_track(TrackKind::Video, REVIEW);
            Ok(())
        })?;
    }
    let timeline = tools.timeline()?;
    let track = timeline.tracks.iter().find(is_review);
    let track = track.ok_or("The track for the clips is gone")?.id.clone();
    let mut task = format!(
        "Find recordings of: {}\nThe moment: {}\nAt most {most} of them.\nPut them on the track {} {REVIEW:?}.",
        wish.who.trim(),
        wish.moment.trim(),
        short(&track)
    );
    if let Some(notes) = wish.notes.filter(|n| !n.trim().is_empty()) {
        task += &format!("\nWhat else is known: {}", notes.trim());
    }
    let done = work(tools, &HUNTING, task, cancel);
    // An empty track would only be in the way.
    let is_empty = |t: &ave_core::model::Track| t.id == track && t.clips.is_empty();
    if tools.timeline()?.tracks.iter().any(is_empty) {
        tools.edit(move |t| Ok(t.delete_track(&track)?))?;
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers_have_only_tools_that_exist() {
        for kind in [&MAKING, &LOOKING, &HUNTING] {
            for tool in kind.tools {
                let def = crate::all().find(|d| d.name == *tool);
                let def = def.unwrap_or_else(|| panic!("{tool}"));
                assert_ne!(def.group, Group::Helping, "helpers have no helpers");
            }
            let common = include_str!("delegate/common.md");
            for text in [common, kind.instructions] {
                let named = text.split('`').skip(1).step_by(2);
                for word in named.filter(|w| w.contains('_')) {
                    assert!(kind.tools.contains(&word), "{word} of {}", kind.name);
                }
            }
        }
    }

    #[test]
    fn lessons_are_renewed_and_few() {
        let lesson = |tool: &str, problem: &str, is_solved| Lesson {
            tool: tool.into(),
            problem: problem.into(),
            is_solved,
        };
        let lessons = Lessons::default();
        let learn = |new: &[Lesson], worked: &[&str]| {
            let worked: Vec<String> = worked.iter().map(|w| w.to_string()).collect();
            lessons.learn("p", "making", new, &worked);
            lessons.of("p", "making")
        };
        learn(&[lesson("generate", "No memory", false)], &[]);
        let now = learn(&[lesson("generate", "No memory", true)], &[]);
        assert_eq!(now, [lesson("generate", "No memory", true)]);
        learn(&[lesson("save_part", "No sound", false)], &[]);
        let now = learn(&[], &["save_part"]);
        assert_eq!(now[0], lesson("save_part", "No sound", true));
        let many: Vec<_> = (0..9)
            .map(|i| lesson("look_at", &i.to_string(), false))
            .collect();
        assert_eq!(learn(&many, &[]).len(), MOST_LESSONS);
        assert_eq!(lessons.of("p", "looking"), []);
        let words = in_words(&lessons.of("p", "making"));
        assert!(words.contains("It never worked"), "{words}");
    }
}

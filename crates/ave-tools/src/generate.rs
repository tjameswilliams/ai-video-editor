//! Making new media with the workflows that people added, and out of parts of
//! other media.

use ave_ai::{Cancel, Output};
use ave_connect::{Field, Given, Takes, Workflow};
use ave_core::edit::Edge;
use ave_core::model::Timeline;
use ave_export::{Part, save_part as write_part, stills, video_end};
use ave_media::save_sound;
use ave_store::{MediaItem, MediaKind, Origin};
use serde::Deserialize;
use serde_json::Value;
use tempfile::TempDir;

use crate::describe::{media_line, num, short};
use crate::input::{number, object, parse, settings, switch, text};
use crate::making::{Done as Made, Wish, add, make, swap};
use crate::sources::{Source, Taken};
use crate::{Def, Group, Toolbox, paint};

type Done = Result<Output, String>;

/// How tools describe where files come from.
const SOURCE: &str = "A file or clip, by its id or name. Add @3.5 for one moment or @2-5 for a part: with files these are seconds in the file, with clips seconds on the timeline. A clip stands for the part of its file that it plays";

pub const TOOLS: &[Def] = &[
    Def {
        name: "list_workflows",
        group: Group::Generating,
        about: "Shows the workflows that can make new videos, pictures, music and speech, and when to use which.",
        input: || object(&[]),
        run: list_workflows,
        label: "Read the workflows",
    },
    Def {
        name: "read_workflow",
        group: Group::Generating,
        about: "Shows every input of one workflow and how to write prompts for it. Read this before you use a workflow for the first time in a chat.",
        input: || object(&[("workflow*", text("The id or name of a workflow"))]),
        run: read_workflow,
        label: "Read a workflow",
    },
    Def {
        name: "generate",
        group: Group::Generating,
        about: "Makes a new media file with a workflow. This takes from seconds to many minutes. The result is in the media, not on the timeline yet. Inputs that take files take the id or name of a file or clip. Add @3.5 for one moment or @2-5 for a part: with files these are seconds in the file, with clips seconds on the timeline. Where a picture is wanted, a video or clip gives its last frame, or its first one where the last picture is wanted.",
        input: || {
            object(&[
                ("workflow*", text("The id or name of a workflow")),
                (
                    "inputs*",
                    settings(
                        "Values by the names of the workflow's inputs. Lists of files are arrays, in the order in which the prompt counts them. Lengths are in seconds",
                    ),
                ),
                (
                    "name",
                    text("What to call the file. Usually the start of the prompt"),
                ),
                (
                    "shrink",
                    switch(
                        "Whether to make much too large videos smaller first. Ask people about this",
                    ),
                ),
            ])
        },
        run: generate,
        label: "Generate",
    },
    Def {
        name: "generate_again",
        group: Group::Generating,
        about: "Makes a file again with the workflow and inputs it was made with, except for what you change. Without a seed it looks different. The new file takes the place of the old one on the timeline, and the old one stays in the media. If a clip is given, only that clip changes.",
        input: || {
            object(&[
                (
                    "of*",
                    text("The id or name of a file that was generated, or the id of a clip of it"),
                ),
                (
                    "inputs",
                    settings("Only the inputs to change. null goes back to the usual value"),
                ),
                (
                    "shrink",
                    switch(
                        "Whether to make much too large videos smaller first. Ask people about this",
                    ),
                ),
            ])
        },
        run: generate_again,
        label: "Generate again",
    },
    Def {
        name: "save_part",
        group: Group::Generating,
        about: "Makes a new file from a part of a video or sound, such as the last frames of a shot that the next one should go on from.",
        input: || {
            object(&[
                ("of*", text(SOURCE)),
                (
                    "last_frames",
                    number("Only this many frames from its end, such as 10. These have no sound"),
                ),
                ("sound", switch("Whether to keep the sound. Usually true")),
                ("name", text("What to call the file")),
            ])
        },
        run: save_part,
        label: "Save a part",
    },
    Def {
        name: "save_frame",
        group: Group::Generating,
        about: "Makes a picture file from one frame of a file or clip, or of the whole video with its graphics and effects.",
        input: || {
            object(&[
                ("of", text(SOURCE)),
                (
                    "at",
                    number(
                        "Instead: seconds on the timeline, to save everything that is seen there",
                    ),
                ),
                ("name", text("What to call the file")),
            ])
        },
        run: save_frame,
        label: "Save a frame",
    },
];

impl Toolbox {
    /// The workflows that people want used.
    pub(crate) fn workflows(&self) -> Result<Vec<Workflow>, String> {
        let mut all: Vec<Workflow> = self.library(|l| l.workflows())?;
        all.retain(|w| !w.is_off);
        Ok(all)
    }

    pub(crate) fn workflow(&self, given: &str) -> Result<Workflow, String> {
        let all = self.workflows()?;
        let given = given.trim();
        let is_it = |w: &&Workflow| {
            let is_start = !given.is_empty() && w.id.starts_with(given);
            is_start || w.name.eq_ignore_ascii_case(given)
        };
        let found = all.iter().find(is_it).cloned();
        found.ok_or_else(|| format!("There is no workflow {given}. {}", names(&all)))
    }
}

fn names(all: &[Workflow]) -> String {
    let names: Vec<&str> = all.iter().map(|w| w.name.as_str()).collect();
    match names.is_empty() {
        true => NONE.into(),
        false => format!("There are: {}", names.join(", ")),
    }
}

const NO_GUIDE: &str = "Nobody wrote down yet how to write prompts for it. Write plain, whole sentences. If the results are poor, tell people that an AI can find out how to write prompts for it: in the settings, under ComfyUI, with Find out with AI.";

const NONE: &str = "There are no workflows yet. People can add workflows from ComfyUI in the settings, under ComfyUI";

fn list_workflows(tools: &mut Toolbox, _: Value, _: &Cancel) -> Done {
    let all = tools.workflows()?;
    if all.is_empty() {
        return Ok(NONE.to_string().into());
    }
    let mut text = String::new();
    for workflow in &all {
        text += &headline(workflow);
        let keys = workflow.fields.iter().map(|f| match f.is_needed {
            true => format!("{} (needed)", f.key),
            false => f.key.clone(),
        });
        text += &format!("\n  Inputs: {}\n", keys.collect::<Vec<_>>().join(", "));
    }
    Ok(text.into())
}

fn headline(workflow: &Workflow) -> String {
    let mut text = format!(
        "Workflow {} {:?}: {}",
        short(&workflow.id),
        workflow.name,
        workflow.kind.name()
    );
    if workflow.is_preferred {
        text += ", people prefer this one";
    }
    if workflow.kind.makes_own_sound() {
        text += ", its videos have their own sound";
    }
    if !workflow.can_run() {
        text += ", does not work until people set it up again";
    }
    if !workflow.about.trim().is_empty() {
        text += &format!("\n  {}", workflow.about.trim());
    }
    text
}

fn read_workflow(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Read {
        workflow: String,
    }
    let Read { workflow } = parse(input)?;
    let workflow = tools.workflow(&workflow)?;
    let mut text = headline(&workflow);
    text += "\nInputs:";
    for field in &workflow.fields {
        text += "\n";
        text += &field_line(&workflow, field);
    }
    if !workflow.added.trim().is_empty() {
        text += &format!(
            "\nThis is added to every prompt: {:?}",
            workflow.added.trim()
        );
    }
    text += &match workflow.guide() {
        "" => format!("\n\n{NO_GUIDE}"),
        guide => format!("\n\nHow to write prompts for it:\n\n{guide}"),
    };
    Ok(text.into())
}

/// An input for a model to read.
pub(crate) fn field_line(workflow: &Workflow, field: &Field) -> String {
    let mut line = format!("- {}: ", field.key);
    line += &match field.role.is_list() {
        true => format!("up to {} {}s", field.room(), field.takes.name()),
        false => field.takes.name().into(),
    };
    if field.is_needed {
        line += ", needed";
    }
    let unit = if field.takes.is_file() || field.in_frames {
        " seconds"
    } else {
        ""
    };
    match (field.min, field.max) {
        (Some(min), Some(max)) => line += &format!(", from {min} to {max}{unit}"),
        (Some(min), None) => line += &format!(", at least {min}{unit}"),
        (None, Some(max)) => line += &format!(", at most {max}{unit}"),
        (None, None) => {}
    }
    if !field.takes.is_file() {
        let usual = workflow.usual_value(field);
        let usual = usual.filter(|_| !field.is_needed && field.takes != Takes::Text);
        if let Some(usual) = usual {
            line += &format!(", usually {usual}");
        }
    }
    if !field.options.is_empty() {
        line += &format!(", one of {}", field.options.join(", "));
    }
    if !field.about.trim().is_empty() {
        line += &format!(". {}", field.about.trim());
    }
    line
}

/// Tells what was made.
fn made(workflow: &Workflow, made: &Made) -> String {
    let mut text = String::from("Made:");
    for item in &made.items {
        text += &format!("\n{}", media_line(item));
    }
    if let Some(seed) = made.seed {
        text += &format!("\nIts seed is {seed}.");
    }
    if workflow.kind.makes_own_sound() {
        text += "\nIt has its own sound, made for what is seen.";
    }
    for note in &made.notes {
        text += &format!("\nNote: {note}.");
    }
    text
}

#[derive(Deserialize)]
struct Generate {
    workflow: String,
    inputs: Given,
    name: Option<String>,
    shrink: Option<bool>,
}

fn generate(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: Generate = parse(input)?;
    let workflow = tools.workflow(&wish.workflow)?;
    let wish = Wish {
        workflow: workflow.clone(),
        given: wish.inputs,
        name: wish.name,
        shrink: wish.shrink,
    };
    let done = make(&*tools.host, &tools.project, wish, cancel, &mut |_| {})?;
    Ok(made(&workflow, &done).into())
}

#[derive(Deserialize)]
struct GenerateAgain {
    of: String,
    #[serde(default)]
    inputs: Given,
    shrink: Option<bool>,
}

fn generate_again(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let GenerateAgain { of, inputs, shrink } = parse(input)?;
    let (media, timeline) = (tools.media()?, tools.timeline()?);
    let source = match Source::find(&of, Takes::Video, Edge::End, &media, &timeline) {
        Ok(source) => source,
        // Pictures and sounds are found with what takes them.
        Err(e) => [Takes::Picture, Takes::Sound]
            .into_iter()
            .find_map(|takes| Source::find(&of, takes, Edge::End, &media, &timeline).ok())
            .ok_or(e)?,
    };
    if source.item.origin.tool == paint::TOOL {
        let new = paint::again(tools, &source.item, inputs, cancel)?;
        let text = format!("Made:\n{}", media_line(&new));
        return take_place(tools, source, new, text);
    }
    let all: Vec<Workflow> = tools.library(|l| l.workflows())?;
    let mut wish = wish_again(&source.item, &all)?;
    wish.shrink = shrink;
    for (name, value) in inputs {
        let key = match wish.workflow.field_named(&name) {
            Some(field) => field.key.clone(),
            None => name,
        };
        match value {
            Value::Null => _ = wish.given.remove(&key),
            value => _ = wish.given.insert(key, value),
        }
    }
    let workflow = wish.workflow.clone();
    let done = make(&*tools.host, &tools.project, wish, cancel, &mut |_| {})?;
    let text = made(&workflow, &done);
    match done.items.into_iter().next() {
        Some(new) => take_place(tools, source, new, text),
        None => Ok(text.into()),
    }
}

/// Puts new media where the old is on the timeline.
fn take_place(tools: &Toolbox, source: Source, new: MediaItem, mut text: String) -> Done {
    let only = source.clip.as_deref();
    let uses = swap(&mut tools.timeline()?, &source.item, &new, only);
    if uses.is_ok_and(|count| count > 0) {
        let changed = tools.edit(move |t| {
            swap(t, &source.item, &new, source.clip.as_deref())?;
            Ok(())
        })?;
        text += &format!("\nIt took the place of the old one:\n{}", changed.text);
    }
    Ok(text.into())
}

/// What an item was made with, to make it again.
pub fn wish_again(item: &MediaItem, workflows: &[Workflow]) -> Result<Wish, String> {
    let name = &item.details.name;
    let origin = &item.origin;
    let Some(made_with) = &origin.workflow_name else {
        return Err(format!("{name:?} was not made with a workflow"));
    };
    let by_id = |w: &&Workflow| Some(&w.id) == origin.workflow_id.as_ref();
    let found = workflows.iter().find(by_id);
    let found = found.or_else(|| workflows.iter().find(|w| w.name == *made_with));
    let workflow = found.ok_or_else(|| {
        format!("{name:?} was made with the workflow {made_with:?}, which is no longer there")
    })?;
    // Fields may have changed since then.
    let given = origin.settings.iter().filter_map(|(key, value)| {
        let field = workflow.fields.iter().find(|f| f.key == *key)?;
        Some((field.key.clone(), value.clone()))
    });
    Ok(Wish {
        workflow: workflow.clone(),
        given: given.collect(),
        name: Some(name.clone()),
        shrink: None,
    })
}

#[derive(Deserialize)]
struct SavePart {
    of: String,
    last_frames: Option<f64>,
    sound: Option<bool>,
    name: Option<String>,
}

fn save_part(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: SavePart = parse(input)?;
    let (media, timeline) = (tools.media()?, tools.timeline()?);
    // Videos have sound too, so this finds both.
    let source = Source::find(&wish.of, Takes::Sound, Edge::End, &media, &timeline)?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let file = tools.media_folder()?.join(&source.item.file);
    let mut span = match &source.taken {
        Taken::Span(span) => span.clone(),
        _ => 0.0..source.item.size.duration.unwrap_or(0.0),
    };
    let new = if source.item.kind == MediaKind::Audio {
        let new = temporary.path().join("part.wav");
        save_sound(&file, span, &new).map_err(|e| e.to_string())?;
        new
    } else {
        if let Some(frames) = wish.last_frames {
            let (end, frame) = video_end(&file).map_err(|e| e.to_string())?;
            span.end = span.end.min(end);
            span.start = (span.end - frames.round().max(1.0) * frame).max(span.start);
        }
        let part = Part {
            span,
            within: None,
            sound: wish.sound.unwrap_or(wish.last_frames.is_none()),
        };
        let new = temporary.path().join("part.mp4");
        write_part(&file, &part, &new, |_| !cancel.is_cancelled()).map_err(|e| e.to_string())?;
        new
    };
    let name = match wish.last_frames {
        Some(_) => format!("End of {}", source.item.details.name),
        None => format!("Part of {}", source.item.details.name),
    };
    let name = wish.name.unwrap_or(name);
    let origin = Origin {
        tool: "save_part".into(),
        sources: vec![source.item.id.clone()],
        source_clip: source.clip,
        ..Origin::default()
    };
    saved(tools, &new, &name, &origin)
}

/// Adds a file and tells about it.
pub(crate) fn saved(tools: &Toolbox, file: &std::path::Path, name: &str, origin: &Origin) -> Done {
    let files = [file.to_path_buf()];
    let items = add(&*tools.host, &tools.project, &files, name, origin, None)?;
    Ok(format!("Made:\n{}", media_line(&items[0])).into())
}

#[derive(Deserialize)]
struct SaveFrame {
    of: Option<String>,
    at: Option<f64>,
    name: Option<String>,
}

fn save_frame(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: SaveFrame = parse(input)?;
    let timeline = tools.timeline()?;
    let folder = tools.media_folder()?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let new = temporary.path().join("frame.png");
    let mut origin = Origin {
        tool: "save_frame".into(),
        ..Origin::default()
    };
    let name = match (&wish.of, wish.at) {
        (Some(of), None) => {
            let media = tools.media()?;
            let source = Source::find(of, Takes::Picture, Edge::End, &media, &timeline)?;
            let Taken::Moment(time) = source.taken else {
                return Err("This is a picture already".into());
            };
            let file = folder.join(&source.item.file);
            ave_export::save_frame(&file, time, &new).map_err(|e| e.to_string())?;
            origin.sources = vec![source.item.id.clone()];
            origin.source_clip = source.clip;
            format!("{} at {}", source.item.details.name, num(time))
        }
        (None, Some(at)) => {
            let still = frame_of(&timeline, folder, at)?;
            still.save(&new).map_err(|e| e.to_string())?;
            format!("Frame at {}", num(at))
        }
        _ => return Err("Give either `of` or `at`".into()),
    };
    saved(tools, &new, &wish.name.unwrap_or(name), &origin)
}

/// The whole picture at a time, as large as the project.
pub(crate) fn frame_of(
    timeline: &Timeline,
    folder: std::path::PathBuf,
    at: f64,
) -> Result<ave_export::Still, String> {
    let end = timeline.duration();
    if !(0.0..=end).contains(&at) || end <= 0.0 {
        return Err(format!(
            "{} is outside the video, which ends at {}",
            num(at),
            num(end)
        ));
    }
    let at = at.min(end - 0.5 / timeline.frame_rate);
    let longest = timeline.width.max(timeline.height);
    let mut stills =
        stills(timeline, move |f| folder.join(f), &[at], longest).map_err(|e| e.to_string())?;
    Ok(stills.remove(0))
}

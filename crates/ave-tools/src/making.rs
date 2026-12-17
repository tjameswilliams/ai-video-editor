//! Makes new media with ComfyUI workflows.

use std::path::{Path, PathBuf};

use ave_ai::Cancel;
use ave_connect::{
    Comfy, Field, Given, Graph, Kind, Makes, Progress, Role, Takes, Workflow, fill, oversized,
};
use ave_core::edit::Edge;
use ave_core::model::{Id, Timeline};
use ave_export::{Part, save_part, video_end};
use ave_store::{MediaDetails, MediaItem, MediaKind, NewMedia, Origin};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tempfile::TempDir;
use uuid::Uuid;

use crate::bring::bring_in;
use crate::sources::Source;
use crate::{Host, Refused, library};

/// The name of [`ComfySettings`] in the library.
pub const COMFY: &str = "comfy";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ComfySettings {
    /// Where ComfyUI runs. Nothing for the usual place.
    pub address: String,
}

/// What to make.
#[derive(Debug, Clone, Default)]
pub struct Wish {
    pub workflow: Workflow,
    /// Values by the keys of fields. Files are written as [`Source::find`]
    /// reads them.
    pub given: Given,
    pub name: Option<String>,
    /// Whether to bring videos down to the size of the result first, if they
    /// are much larger. Without an answer, that is an error.
    pub shrink: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Stage {
    #[default]
    Preparing,
    /// So many others go first.
    Waiting(usize),
    Working,
    Saving,
}

/// What came of a wish.
#[derive(Debug, Clone, PartialEq)]
pub struct Done {
    pub items: Vec<MediaItem>,
    pub seed: Option<i64>,
    /// What was not done as it was asked.
    pub notes: Vec<String>,
}

/// The sources that a field was given.
struct Files<'a> {
    field: &'a Field,
    sources: Vec<Source>,
}

/// Makes media and adds it to the project. This takes long.
pub fn make(
    host: &dyn Host,
    project: &str,
    mut wish: Wish,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Stage),
) -> Result<Done, String> {
    progress(Stage::Preparing);
    let id = project.to_string();
    let (media, timeline, folder, settings) = library(host, move |l| {
        let timeline = l.open_project(&id)?.timeline;
        let settings: Option<ComfySettings> = l.setting(COMFY)?;
        Ok((l.media(&id)?, timeline, l.file_path(""), settings))
    })?;
    let workflow = wish.workflow.clone();
    let mut notes = vec![];
    if let Some(note) = leave_out_voice(&workflow, &mut wish.given) {
        notes.push(note);
    }
    let files = find_files(&workflow, &wish.given, &media, &timeline)?;

    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let parts = temporary.path().join("parts");
    std::fs::create_dir(&parts).map_err(|e| e.to_string())?;
    let mut given = wish.given.clone();
    // To be written down with the result.
    let mut written = wish.given.clone();
    for Files { field, sources } in &files {
        let mut paths = vec![];
        for source in sources {
            let within = shrink(&workflow, &wish, field, source, &mut notes)?;
            let path = source.file(field.takes, &folder, within, &parts, cancel)?;
            paths.push(Value::from(path.to_string_lossy()));
        }
        let names = sources.iter().map(|s| Value::from(s.written()));
        replace(&mut given, &workflow, field, paths);
        replace(&mut written, &workflow, field, names.collect());
    }

    let comfy = comfy_for(&workflow, settings.unwrap_or_default());
    let seed = Uuid::new_v4().as_u128() as u32;
    let mut upload = |path: &Path| comfy.upload(path, cancel).map_err(|e| e.to_string());
    let filled = fill(&workflow, &given, seed, &mut upload)?;
    notes.extend(filled.notes.iter().cloned());
    let output = workflow.output.as_deref();
    let mut new_files = run(
        &comfy,
        &filled.graph,
        output,
        temporary.path(),
        cancel,
        progress,
    )?;
    if workflow.cut_frames > 0 && workflow.kind.makes() == Makes::Video {
        for (number, file) in new_files.iter_mut().enumerate() {
            let cut = temporary.path().join(format!("cut-{number}.mp4"));
            cut_end(file, workflow.cut_frames, &cut, cancel)?;
            *file = cut;
        }
    }

    let prompt = |role: Role| {
        let value = workflow
            .field(role)
            .and_then(|f| value_for(&workflow, &wish.given, f));
        value.and_then(Value::as_str).map(String::from)
    };
    let sources = files.iter().flat_map(|f| &f.sources);
    let mut source_ids: Vec<Id> = vec![];
    for source in sources.clone() {
        if !source_ids.contains(&source.item.id) {
            source_ids.push(source.item.id.clone());
        }
    }
    let origin = Origin {
        tool: "generate".into(),
        prompt: prompt(Role::Prompt),
        negative_prompt: prompt(Role::Negative),
        seed: filled.seed,
        workflow_id: Some(workflow.id.clone()).filter(|id| !id.is_empty()),
        workflow_name: Some(workflow.name.clone()),
        settings: written.into_iter().collect(),
        sources: source_ids,
        source_clip: sources.filter_map(|s| s.clip.clone()).next(),
    };
    let name = wish.name.filter(|n| !n.trim().is_empty());
    let name = name
        .or_else(|| origin.prompt.as_deref().map(first_words))
        .filter(|n| !n.is_empty())
        .unwrap_or(workflow.name);
    let graph = Some(filled.graph.to_value().to_string());
    let items = add(host, project, &new_files, name.trim(), &origin, graph)?;
    Ok(Done {
        items,
        seed: filled.seed,
        notes,
    })
}

/// Runs a graph and fetches what it made into `folder`.
pub(crate) fn run(
    comfy: &Comfy,
    graph: &Graph,
    output: Option<&str>,
    folder: &Path,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Stage),
) -> Result<Vec<PathBuf>, String> {
    let mut tell = |now: Progress| {
        progress(match now {
            Progress::Waiting(others) => Stage::Waiting(others),
            Progress::Working => Stage::Working,
        });
    };
    let made = comfy.run(graph, output, cancel, &mut tell);
    let made = made.map_err(|e| e.to_string())?;
    progress(Stage::Saving);
    let mut files = vec![];
    for (number, made) in made.iter().enumerate() {
        let extension = Path::new(&made.name).extension().unwrap_or_default();
        let name = format!("new-{number}.{}", extension.to_string_lossy());
        let path = folder.join(name);
        comfy
            .download(made, &path, cancel)
            .map_err(|e| e.to_string())?;
        files.push(path);
    }
    Ok(files)
}

pub(crate) fn comfy_for(workflow: &Workflow, settings: ComfySettings) -> Comfy {
    Comfy::new(match workflow.address.trim() {
        "" => &settings.address,
        own => own,
    })
}

/// Adds files that were made to the project. `graph` is what made them.
pub(crate) fn add(
    host: &dyn Host,
    project: &str,
    files: &[PathBuf],
    name: &str,
    origin: &Origin,
    graph: Option<String>,
) -> Result<Vec<MediaItem>, String> {
    let importer = library(host, |l| Ok(l.importer()))?;
    let mut items = vec![];
    for file in files {
        let (incoming, kind, size) =
            bring_in(&importer, file).map_err(|e| format!("The result: {e}"))?;
        let mut media = NewMedia {
            kind,
            details: MediaDetails::default(),
            size,
            origin: origin.clone(),
            workflow: graph.clone(),
        };
        let (project, name) = (project.to_string(), name.to_string());
        let item = library(host, move |l| {
            media.details.name = unused_name(&name, &l.media(&project)?);
            l.add_media(&project, incoming, &media)
        })?;
        items.push(item);
    }
    Ok(items)
}

/// Adds a number to a name that another file has, as models find files by name.
pub(crate) fn unused_name(name: &str, media: &[MediaItem]) -> String {
    let is_taken = |name: &str| {
        let mut names = media.iter().map(|m| &m.details.name);
        names.any(|n| n.eq_ignore_ascii_case(name))
    };
    if !is_taken(name) {
        return name.into();
    }
    let mut numbered = (2..).map(|n| format!("{name} {n}"));
    let free = numbered.find(|n| !is_taken(n));
    free.expect("there is no end to them")
}

/// A name from the start of a prompt.
pub(crate) fn first_words(prompt: &str) -> String {
    const MOST: usize = 40;
    // Structured prompts have a summary, with labels and marks that say nothing.
    let prompt = prompt
        .split_once("summary:")
        .map_or(prompt, |(_, rest)| rest);
    let mut inside = 0;
    let plain = prompt.chars().filter(|c| {
        match c {
            '<' | '[' => inside += 1,
            '>' | ']' if inside > 0 => {
                inside -= 1;
                return false;
            }
            _ => {}
        }
        inside == 0
    });
    let plain: String = plain.collect();
    let mut name = String::new();
    for word in plain.split_whitespace() {
        if !name.is_empty() && name.chars().count() + word.chars().count() >= MOST {
            break;
        }
        if !name.is_empty() {
            name.push(' ');
        }
        name += word;
    }
    let is_mark = |c: char| c.is_ascii_punctuation() && c != ')';
    name.trim_end_matches(is_mark).chars().take(80).collect()
}

/// What was given for a field, by any of its names.
fn value_for<'a>(workflow: &Workflow, given: &'a Given, field: &Field) -> Option<&'a Value> {
    let is_it = |name: &str| {
        workflow
            .field_named(name)
            .is_some_and(|f| f.key == field.key)
    };
    given
        .iter()
        .find(|(name, _)| is_it(name))
        .map(|(_, value)| value)
}

/// Replaces what was given for a field, under its real name.
fn replace(given: &mut Given, workflow: &Workflow, field: &Field, mut values: Vec<Value>) {
    given.retain(|name, _| {
        let named = workflow.field_named(name);
        named.is_none_or(|f| f.key != field.key)
    });
    let value = match field.role.is_list() {
        true => values.into(),
        false => values.remove(0),
    };
    given.insert(field.key.clone(), value);
}

/// Finds the files that were given for all fields, and checks them.
fn find_files<'a>(
    workflow: &'a Workflow,
    given: &Given,
    media: &[MediaItem],
    timeline: &Timeline,
) -> Result<Vec<Files<'a>>, String> {
    let mut files = vec![];
    for field in workflow.fields.iter().filter(|f| f.takes.is_file()) {
        let values = match value_for(workflow, given, field) {
            Some(Value::Array(list)) => list.clone(),
            Some(one) => vec![one.clone()],
            None => continue,
        };
        // To go over to the next scene, a video has to end as that begins.
        let edge = match field.role {
            Role::LastPicture => Edge::Start,
            _ => Edge::End,
        };
        let mut sources = vec![];
        for value in &values {
            let text = value.as_str().filter(|t| !t.trim().is_empty());
            let Some(text) = text else { continue };
            let source = Source::find(text, field.takes, edge, media, timeline)
                .map_err(|e| format!("`{}`: {e}", field.key))?;
            check_length(field, &source)?;
            sources.push(source);
        }
        if sources.is_empty() {
            continue;
        }
        if sources.len() > 1 && !field.role.is_list() {
            return Err(format!("`{}` takes one file", field.key));
        }
        files.push(Files { field, sources });
    }
    Ok(files)
}

fn check_length(field: &Field, source: &Source) -> Result<(), String> {
    /// Cut and encoded files are a frame longer than they should be.
    const TOLERANCE: f64 = 0.1;
    if field.takes == Takes::Picture {
        return Ok(());
    }
    let (seconds, name) = (source.seconds(), &source.item.details.name);
    let long = crate::describe::num(seconds);
    match (field.min, field.max) {
        (_, Some(most)) if seconds > most + TOLERANCE => Err(format!(
            "`{}` takes at most {most} seconds, and {name:?} is {long} long. Give a part of it, such as {name}@0-{most}",
            field.key
        )),
        (Some(least), _) if seconds < least - TOLERANCE => Err(format!(
            "`{}` takes at least {least} seconds, and {name:?} is only {long} long",
            field.key
        )),
        _ => Ok(()),
    }
}

/// The size to bring a video down to, if it is much larger than the result.
fn shrink(
    workflow: &Workflow,
    wish: &Wish,
    field: &Field,
    source: &Source,
    notes: &mut Vec<String>,
) -> Result<Option<(u32, u32)>, String> {
    let size = source.item.size;
    let (Takes::Video, Some(width), Some(height)) = (field.takes, size.width, size.height) else {
        return Ok(None);
    };
    let Some(fits) = oversized(workflow, &wish.given, (width, height)) else {
        return Ok(None);
    };
    let name = &source.item.details.name;
    let (now, then) = (
        format!("{width} x {height}"),
        format!("{} x {}", fits.0, fits.1),
    );
    match wish.shrink {
        Some(true) => {
            notes.push(format!("{name:?} was made smaller first, to fit {then}"));
            Ok(Some(fits))
        }
        Some(false) => Ok(None),
        None => Err(format!(
            "{name:?} is {now}, but this makes {then}. A smaller copy would be much faster and look the same. Ask people which they want, then use `shrink` with true or false"
        )),
    }
}

/// A voice with no words to say makes these models fill the video with sighs
/// and muttering.
fn leave_out_voice(workflow: &Workflow, given: &mut Given) -> Option<String> {
    if workflow.kind != Kind::References {
        return None;
    }
    let prompt = value_for(workflow, given, workflow.field(Role::Prompt)?)?;
    if !is_wordless_voice(prompt.as_str()?) {
        return None;
    }
    let sounds = workflow.field(Role::Sounds)?;
    let is_given = match value_for(workflow, given, sounds)? {
        Value::Array(list) => !list.is_empty(),
        _ => true,
    };
    given.retain(|name, _| {
        let named = workflow.field_named(name);
        named.is_none_or(|f| f.key != sounds.key)
    });
    is_given.then(|| {
        format!(
            "`{}` was left out, as the prompt uses it as a voice but has no <d> with words to say",
            sounds.key
        )
    })
}

/// Whether a prompt uses a sound as somebody's voice, but gives them no words.
/// Sounds can also be music, which needs none.
fn is_wordless_voice(prompt: &str) -> bool {
    const NEAR: usize = 120;
    let prompt = prompt.to_lowercase();
    if prompt.contains("<d>") {
        return false;
    }
    let is_speaker = |(at, _): (usize, &str)| {
        let rest = prompt[at + 2..].trim_start_matches(|c: char| c.is_ascii_digit());
        rest.starts_with(')') && rest.len() < prompt.len() - at - 2
    };
    if prompt.match_indices("(s").any(is_speaker) {
        return true;
    }
    let voices = ["voice", "vocal", "speaker", "timbre", "accent", "cadence"];
    prompt.lines().any(|line| {
        line.match_indices("<audio").any(|(at, _)| {
            let before: String = line[..at].chars().rev().take(NEAR).collect();
            let before: String = before.chars().rev().collect();
            let after: String = line[at..].chars().take(NEAR).collect();
            voices
                .iter()
                .any(|word| before.contains(word) || after.contains(word))
        })
    })
}

/// Writes a video without its last frames.
fn cut_end(from: &Path, frames: u32, to: &Path, cancel: &Cancel) -> Result<(), String> {
    let (end, frame) = video_end(from).map_err(|e| e.to_string())?;
    let part = Part {
        span: 0.0..(end - f64::from(frames) * frame).max(frame),
        within: None,
        sound: true,
    };
    save_part(from, &part, to, |_| !cancel.is_cancelled()).map_err(|e| e.to_string())
}

/// Shows new media where the old was, in one clip or graphic or wherever it is.
/// Returns in how many places.
pub fn swap(
    timeline: &mut Timeline,
    old: &MediaItem,
    new: &MediaItem,
    only: Option<&str>,
) -> Result<usize, Refused> {
    if new.kind != MediaKind::Image {
        let seconds = new.size.duration.unwrap_or(0.0);
        return Ok(timeline.swap_footage(&old.file, &new.file, seconds, only)?);
    }
    let tracks = timeline.tracks.iter().filter(|t| !t.locked);
    let graphics = tracks.flat_map(|t| &t.overlays);
    let uses = |value: &Value| value.as_str() == Some(&old.file);
    let ids: Vec<Id> = graphics
        .filter(|o| o.properties.values().any(uses))
        .filter(|o| only.is_none_or(|id| id == o.id))
        .map(|o| o.id.clone())
        .collect();
    for id in &ids {
        timeline.change_overlay(id, |overlay| {
            for value in overlay.properties.values_mut().filter(|v| uses(v)) {
                *value = new.file.as_str().into();
            }
        })?;
    }
    Ok(ids.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voices_need_words() {
        for (prompt, is_wordless) in [
            (
                "<Audio 1> is the voice reference for <Subject 1> (S1).",
                true,
            ),
            ("Her low voice comes from <Audio 1>.", true),
            ("<Subject 1> (S1) says <d>[English] Hi</d>", false),
            ("<Audio 1> is the music. It ends quietly.", false),
            ("A man (so tall) hears <Audio 1>", false),
            ("A loud voice, but no sound was given", false),
        ] {
            assert_eq!(is_wordless_voice(prompt), is_wordless, "{prompt}");
        }
    }

    #[test]
    fn names_come_from_prompts() {
        let name = "A red fox runs through deep snow at";
        assert_eq!(first_words(&format!("{name} night, cinematic")), name);
        let structured = "subject_definitions:\n<Subject 1> is x.\nsummary:\n[reference generation] <Subject 1> opens a door.";
        assert_eq!(first_words(structured), "opens a door");
        assert_eq!(first_words("  "), "");
    }
}

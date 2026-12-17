//! What AI models can do with a project.
//!
//! Every tool checks what it is given, makes one change to the saved project,
//! and tells what came of it. How tools reach the library is up to the
//! [`Host`], as in the app only one thread may use it.

mod arrange;
mod audiograms;
mod branding;
mod bring;
mod captions;
mod clips;
mod comfy;
mod delegate;
mod describe;
mod effects;
mod follow;
mod generate;
mod graphics;
mod guest;
mod guides;
mod hotspots;
mod input;
mod joining;
mod learning;
mod listening;
mod look;
mod making;
mod markers;
mod meaning;
mod media;
mod outside;
mod paint;
mod plan;
mod pointing;
mod projects;
mod scenes;
mod setup;
mod sharpen;
mod silence;
mod sources;
mod transcripts;
mod web;

use std::collections::HashSet;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::channel;

use ave_ai::{Access, Cancel, Keys, Output, Tool, Tools};
use ave_core::edit::EditError;
use ave_core::model::{Id, Timeline};
use ave_store::{Library, MediaItem};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use arrange::{ARRANGING, Arranger};
pub use audiograms::{AUDIOGRAM, add as add_audiogram, heard, is_audiogram, listen_again};
pub use branding::{Branded, guide_from_site};
pub use bring::bring_in;
pub use captions::{Captions, is_stale, renew, track_of};
pub use delegate::{Crew, HelperStep, Lessons};
pub use describe::{View, view};
pub use follow::{FollowWish, Followed, Pace, TRACKING, Tracking, follow, plays_the_same};
pub use generate::wish_again;
pub use graphics::{merge, size_in};
pub use guest::{guest_instructions, guest_tools, project_for, project_tools, run_for_guest};
pub use guides::{ROLES, Style, rules_in_words, styles_in_words, to_keep, to_use};
pub use hotspots::{find_moments, only_new};
pub use joining::{draw_moment, join, save_moment, shrink, smaller_size};
pub use learning::{Learned, learn};
pub use listening::{LISTENING, Listening, MODELS, explained, transcribe};
pub use making::{COMFY, ComfySettings, Done, Stage, Wish, make, swap};
pub use meaning::{Fit, MEANING, Meaning, files_about, in_order, said_about};
pub use media::keep_picture;
pub use outside::{COMFY_HELPER, HELPERS, Helper, Helpers};
pub use paint::{PAINTING, Painting};
pub use plan::{Plan, State, Step};
pub use scenes::{Seeing, describe, divide};
pub use setup::{Finding, Health, Service, Setup};
pub use sharpen::{Sharpened, Sharpening, sharpen};
pub use silence::{Silences, Where, silences_in};
pub use sources::{Source, Taken};
pub use transcripts::as_track;
pub use web::{WEB, Web, programs_folder};

use describe::{Names, changes, short};

/// Where the project is.
pub trait Host: Send {
    /// Runs something that reads from the library, or changes anything but the
    /// timeline, and waits for it.
    fn library(&self, work: Box<dyn FnOnce(&mut Library) + Send>);

    /// Makes one change to a project's timeline that can be undone.
    fn edit(&self, project: &str, change: Change) -> Result<(), String>;

    /// Shows people the plan.
    fn show_plan(&self, plan: &Plan);

    /// Shows people what a helper does.
    fn show_help(&self, _step: HelperStep) {}

    /// Starts an export of a project. Returns where the file will be.
    fn export(&self, project: &str, wish: ExportWish) -> Result<PathBuf, String>;
}

pub type Change = Box<dyn FnOnce(&mut Timeline) -> Result<(), Refused> + Send>;

/// Why an edit was not made, for the model to read.
#[derive(Debug, Clone, PartialEq)]
pub struct Refused(pub String);

impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refused {}

impl From<EditError> for Refused {
    fn from(e: EditError) -> Self {
        Self(e.to_string())
    }
}

impl From<String> for Refused {
    fn from(message: String) -> Self {
        Self(message)
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExportWish {
    pub name: Option<String>,
    /// The height of the video in pixels, if not the project's.
    pub height: Option<u32>,
}

/// Tools that belong together. People can switch off the ones they do not
/// need, which leaves small models more room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Group {
    /// Always on.
    Editing,
    Transitions,
    Effects,
    Zooms,
    Graphics,
    Guides,
    Silence,
    Speech,
    Generating,
    Comfy,
    Outside,
    Helping,
    Web,
    Looking,
    Export,
    Projects,
}

impl Group {
    /// The ones that can be switched off.
    pub const OPTIONAL: [Self; 15] = [
        Self::Generating,
        Self::Comfy,
        Self::Outside,
        Self::Helping,
        Self::Web,
        Self::Graphics,
        Self::Guides,
        Self::Transitions,
        Self::Effects,
        Self::Zooms,
        Self::Silence,
        Self::Speech,
        Self::Looking,
        Self::Export,
        Self::Projects,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Editing => "Editing",
            Self::Transitions => "Transitions",
            Self::Effects => "Effects",
            Self::Zooms => "Zooms",
            Self::Graphics => "Graphics and text",
            Self::Guides => "Style guides",
            Self::Silence => "Silence",
            Self::Speech => "Transcripts and captions",
            Self::Generating => "Generating with workflows",
            Self::Comfy => "Building workflows in ComfyUI",
            Self::Outside => "Tools of other programs",
            Self::Helping => "Helpers for larger tasks",
            Self::Web => "Web and downloads",
            Self::Looking => "Looking at the picture",
            Self::Export => "Export",
            Self::Projects => "Projects and folders",
        }
    }
}

type Run = fn(&mut Toolbox, Value, &Cancel) -> Result<Output, String>;

/// A tool as it is defined.
struct Def {
    name: &'static str,
    group: Group,
    about: &'static str,
    input: fn() -> Value,
    run: Run,
    /// What people see while it works.
    label: &'static str,
}

fn all() -> impl Iterator<Item = &'static Def> {
    [
        clips::TOOLS,
        joining::TOOLS,
        markers::TOOLS,
        media::TOOLS,
        plan::TOOLS,
        delegate::TOOLS,
        clips::TRANSITIONS,
        effects::TOOLS,
        hotspots::TOOLS,
        follow::TOOLS,
        sharpen::TOOLS,
        graphics::TOOLS,
        audiograms::TOOLS,
        guides::TOOLS,
        branding::TOOLS,
        silence::TOOLS,
        transcripts::TOOLS,
        generate::TOOLS,
        paint::TOOLS,
        comfy::TOOLS,
        outside::TOOLS,
        web::TOOLS,
        look::TOOLS,
        pointing::TOOLS,
        scenes::TOOLS,
        projects::TOOLS,
        setup::TOOLS,
    ]
    .into_iter()
    .flatten()
}

/// What to call a tool in front of people.
pub fn label(tool: &str) -> &'static str {
    all()
        .find(|d| d.name == tool)
        .map_or("Use a tool", |d| d.label)
}

/// How a model should work in the app, with what people added to that and the
/// style guides of the project, as by [`styles_in_words`].
pub fn instructions(added: &str, styles: &str) -> String {
    let mut text = include_str!("instructions.md").to_string();
    if !added.trim().is_empty() {
        text += &format!(
            "\n# What people want from you in every chat\n\n{}\n",
            added.trim()
        );
    }
    text + styles
}

/// The tools for one project.
pub struct Toolbox {
    pub host: Box<dyn Host>,
    pub project: Id,
    pub off: HashSet<Group>,
    pub plan: Option<Plan>,
    /// Whether the work is about the plan, so that it is reminded of it.
    pub follows_plan: bool,
    /// The model that writes graphics.
    pub writer: Access,
    /// The model that looks at what was written, if people want that.
    pub reviewer: Option<Access>,
    /// Where API keys are, for services that are only used now and then.
    pub keys: Arc<dyn Keys>,
    /// Other programs with tools, if there are any.
    pub helpers: Option<Helpers>,
    /// Who does the tasks that are handed over, if somebody does.
    pub crew: Option<Crew>,
}

/// The descriptions of tools that are not switched off.
pub fn tools_without(off: &HashSet<Group>) -> Vec<Tool> {
    let is_on = |def: &&Def| !off.contains(&def.group);
    all()
        .filter(is_on)
        .map(|def| Tool {
            name: def.name,
            description: def.about.into(),
            input: (def.input)(),
        })
        .collect()
}

impl Tools for Toolbox {
    fn list(&self) -> Vec<Tool> {
        tools_without(&self.off)
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        let def = all().find(|def| def.name == name && !self.off.contains(&def.group));
        let def = def.ok_or_else(|| format!("There is no tool {name}"))?;
        let input = input::check(input, &(def.input)())?;
        (def.run)(self, input, cancel)
    }

    fn unfinished(&mut self) -> Option<String> {
        let plan = self.plan.as_ref().filter(|_| self.follows_plan)?;
        plan.reminder()
    }
}

/// Runs something in the library and waits for what comes of it.
pub fn library<T: Send + 'static>(
    host: &dyn Host,
    work: impl FnOnce(&mut Library) -> ave_store::Result<T> + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = channel();
    host.library(Box::new(move |library| {
        _ = send.send(work(library).map_err(|e| e.to_string()));
    }));
    receive.recv().unwrap_or_else(|_| Err(GONE.into()))
}

impl Toolbox {
    /// Reads or changes something in the library, but not the timeline.
    fn library<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Library) -> ave_store::Result<T> + Send + 'static,
    ) -> Result<T, String> {
        library(&*self.host, work)
    }

    fn timeline(&self) -> Result<Timeline, String> {
        let project = self.project.clone();
        self.library(move |l| l.open_project(&project).map(|opened| opened.timeline))
    }

    /// The project's media, the newest first.
    fn media(&self) -> Result<Vec<MediaItem>, String> {
        let project = self.project.clone();
        self.library(move |l| l.media(&project))
    }

    fn media_folder(&self) -> Result<PathBuf, String> {
        self.library(|l| Ok(l.file_path("")))
    }

    /// Changes the timeline. Returns what came of it, in words.
    fn edit(
        &self,
        change: impl FnOnce(&mut Timeline) -> Result<(), Refused> + Send + 'static,
    ) -> Result<Output, String> {
        let names = Names::new(&self.media()?);
        let (send, receive) = channel();
        let change = Box::new(move |timeline: &mut Timeline| {
            let before = timeline.clone();
            change(timeline)?;
            _ = send.send(changes(&before, timeline, &names));
            Ok(())
        });
        self.host.edit(&self.project, change)?;
        let changes = receive.recv().map_err(|_| GONE)?;
        Ok(changes.into())
    }
}

const GONE: &str = "The project is no longer there";

/// What an id, or the start of one, stands for.
fn find<'a>(
    what: &str,
    given: &str,
    ids: impl Iterator<Item = &'a Id> + Clone,
) -> Result<Id, Refused> {
    let given = given.trim().trim_start_matches('#');
    if let Some(id) = ids.clone().find(|id| *id == given) {
        return Ok(id.clone());
    }
    let mut starts = ids.filter(|id| !given.is_empty() && id.starts_with(given));
    match (starts.next(), starts.next()) {
        (Some(id), None) => Ok(id.clone()),
        (Some(_), Some(_)) => Err(Refused(format!("More than one {what} starts with {given}"))),
        (None, _) => Err(Refused(format!(
            "There is no {what} {given}. Use get_timeline to see what there is"
        ))),
    }
}

fn find_clip(timeline: &Timeline, given: &str) -> Result<Id, Refused> {
    let clips = timeline.tracks.iter().flat_map(|t| &t.clips);
    find("clip", given, clips.map(|c| &c.id))
}

fn find_graphic(timeline: &Timeline, given: &str) -> Result<Id, Refused> {
    let graphics = timeline.tracks.iter().flat_map(|t| &t.overlays);
    find("graphic", given, graphics.map(|o| &o.id))
}

/// A clip or graphic.
fn find_item(timeline: &Timeline, given: &str) -> Result<Id, Refused> {
    let tracks = timeline.tracks.iter();
    let ids = tracks.flat_map(|t| {
        let graphics = t.overlays.iter().map(|o| &o.id);
        t.clips.iter().map(|c| &c.id).chain(graphics)
    });
    find("clip or graphic", given, ids)
}

fn find_marker(timeline: &Timeline, given: &str) -> Result<Id, Refused> {
    find("marker", given, timeline.markers.iter().map(|m| &m.id))
}

/// A track, also by its name.
fn find_track(timeline: &Timeline, given: &str) -> Result<Id, Refused> {
    let same = |t: &&ave_core::model::Track| t.name.eq_ignore_ascii_case(given.trim());
    let mut named = timeline.tracks.iter().filter(same);
    if let (Some(track), None) = (named.next(), named.next()) {
        return Ok(track.id.clone());
    }
    find("track", given, timeline.tracks.iter().map(|t| &t.id))
}

/// A media file, also by its name.
fn find_media<'a>(media: &'a [MediaItem], given: &str) -> Result<&'a MediaItem, String> {
    let same = |m: &&MediaItem| m.details.name.eq_ignore_ascii_case(given.trim());
    let mut named = media.iter().filter(same);
    if let (Some(item), None) = (named.next(), named.next()) {
        return Ok(item);
    }
    let id = find("file", given, media.iter().map(|m| &m.id));
    let id = id.map_err(|e| e.0.replace("get_timeline", "list_media"))?;
    let item = media.iter().find(|m| m.id == id);
    item.ok_or_else(|| format!("There is no file {}", short(&id)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_are_described_once_and_completely() {
        let mut names = HashSet::new();
        for def in all() {
            assert!(names.insert(def.name), "{} is there twice", def.name);
            assert!(def.about.len() > 20, "{}", def.name);
            let schema = (def.input)();
            let needed = schema["required"].as_array().unwrap();
            for field in needed {
                assert!(schema["properties"].get(field.as_str().unwrap()).is_some());
            }
        }
        // Other tools are mentioned by their real names.
        let words = |text: &str| -> Vec<String> {
            let is_name = |c: char| !(c.is_ascii_lowercase() || c == '_');
            let words = text.split(is_name).filter(|w| w.contains('_'));
            words.map(String::from).collect()
        };
        let texts = all()
            .map(|d| d.about)
            .chain([include_str!("instructions.md")]);
        for word in texts.flat_map(words) {
            let is_field = all().any(|d| (d.input)()["properties"].get(&word).is_some());
            assert!(is_field || names.contains(word.as_str()), "{word}");
        }
    }

    #[test]
    fn ids_can_be_cut_short() {
        let ids = ["abcdef".to_string(), "abxyz".to_string(), "a".to_string()];
        let found = |given: &str| find("clip", given, ids.iter()).map_err(|e| e.0);
        assert_eq!(found("abc"), Ok("abcdef".into()));
        assert_eq!(found("a"), Ok("a".into()));
        assert_eq!(found("ab"), Err("More than one clip starts with ab".into()));
        assert!(found("").is_err() && found("q").is_err());
    }
}

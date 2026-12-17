//! Work on clips that needs new files, while editing goes on: joining them,
//! smaller copies of their files, and pictures of a moment.

use std::path::PathBuf;

use ave_ai::Cancel;
use ave_core::model::{Clip, Id};
use ave_store::{MediaItem, MediaKind};
use ave_tools::{
    Host, add_audiogram, draw_moment, join, listen_again, save_moment, shrink, smaller_size,
};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{App, Context, Div, Entity, SharedString, div, px, rgb};

use crate::host::{Heard, Names, work_away};
use crate::layout::clock;
use crate::session::{OpenProject, Session, frame_start};
use crate::theme;

pub struct Works {
    session: Entity<Session>,
    jobs: Vec<Job>,
    started: usize,
}

struct Job {
    number: usize,
    project: Id,
    /// Such as "Joining 3 clips".
    name: String,
    /// The clips or files that it is about.
    about: Vec<Id>,
    state: State,
    cancel: Cancel,
}

#[derive(Debug, Clone, PartialEq)]
pub enum State {
    /// From 0 to 1.
    Working(f64),
    Failed(String),
    /// It is done, and this is worth knowing.
    Noted(String),
}

impl Job {
    fn is_working(&self) -> bool {
        matches!(self.state, State::Working(_))
    }
}

/// The sizes that a smaller copy can fit in: the project's, and usual ones.
pub fn sizes(open: &OpenProject) -> [(String, (u32, u32)); 4] {
    let (width, height) = (open.timeline.width, open.timeline.height);
    [
        (
            format!("Project size ({width} x {height})"),
            (width, height),
        ),
        ("1080p".into(), (1920, 1080)),
        ("720p".into(), (1280, 720)),
        ("480p".into(), (854, 480)),
    ]
}

/// The videos on some clips that do not fit in a size, each one once.
pub fn larger_than<'a>(
    open: &OpenProject,
    clips: impl Iterator<Item = &'a Clip>,
    within: (u32, u32),
) -> Vec<MediaItem> {
    let mut items: Vec<MediaItem> = vec![];
    for clip in clips {
        let item = open.media.iter().find(|m| m.file == clip.file);
        let Some(item) = item.filter(|m| m.kind == MediaKind::Video) else {
            continue;
        };
        let is_new = items.iter().all(|i| i.id != item.id);
        if is_new && smaller_size(item, within).is_some() {
            items.push(item.clone());
        }
    }
    items
}

impl Works {
    pub fn new(session: Entity<Session>) -> Self {
        Self {
            session,
            jobs: vec![],
            started: 0,
        }
    }

    pub fn is_working(&self) -> bool {
        self.jobs.iter().any(Job::is_working)
    }

    /// Whether any of these clips or files are being worked on.
    pub fn has(&self, about: &[Id]) -> bool {
        let is_about = |j: &&Job| j.about.iter().any(|id| about.contains(id));
        self.jobs
            .iter()
            .filter(|j| j.is_working())
            .any(|j| is_about(&j))
    }

    #[cfg(test)]
    pub fn last(&self) -> Option<State> {
        self.jobs.last().map(|j| j.state.clone())
    }

    /// Makes one clip out of several, and selects it if people still look at
    /// them.
    pub fn join(&mut self, clips: Vec<Id>, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let project = open.id.clone();
        let name = format!("Joining {} clips", clips.len());
        let names = Names {
            change: "Join clips",
            awake: "Clips are being joined",
        };
        let work = {
            let (project, clips) = (project.clone(), clips.clone());
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(f64)| {
                let joined = join(host, &project, &clips, cancel, &mut |done| tell(done))?;
                Ok((Some(joined), None))
            }
        };
        self.start(project, name, clips, names, work, cx);
    }

    /// Makes smaller copies of videos and uses those.
    pub fn shrink(&mut self, items: Vec<MediaItem>, within: (u32, u32), cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let project = open.id.clone();
        let names = Names {
            change: "Use a smaller copy",
            awake: "Smaller copies of videos are being made",
        };
        let items = items.into_iter();
        let items = items.filter_map(|item| smaller_size(&item, within).map(|size| (item, size)));
        let items: Vec<_> = items.collect();
        let name = match items.as_slice() {
            [] => return,
            [(item, _)] => format!("Shrinking {}", item.details.name),
            items => format!("Shrinking {} videos", items.len()),
        };
        let about = items.iter().map(|(item, _)| item.id.clone()).collect();
        let work = {
            let project = project.clone();
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(f64)| {
                let count = items.len() as f64;
                for (i, (item, size)) in items.iter().enumerate() {
                    let mut progress = |done| tell((i as f64 + done) / count);
                    shrink(host, &project, item, *size, cancel, &mut progress)?;
                }
                Ok((None, None))
            }
        };
        self.start(project, name, about, names, work, cx);
    }

    /// Adds an audiogram of a track, or of everything that is heard, for a part of
    /// the timeline.
    pub fn add_audiogram(&mut self, track: Option<Id>, span: (f64, f64), cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let (project, about) = (open.id.clone(), open.selected.clone());
        let names = Names {
            change: "Add an audiogram",
            awake: LISTENING,
        };
        let work = {
            let project = project.clone();
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(f64)| {
                let (track, look) = (track.as_deref(), Default::default());
                let mut tell = |done| tell(done);
                let id = add_audiogram(host, &project, track, span, look, cancel, &mut tell)?;
                Ok((Some(id), None))
            }
        };
        self.start(project, LISTENING.into(), about, names, work, cx);
    }

    /// Has an audiogram show what is heard now, on one track or all of them.
    pub fn listen_again(&mut self, id: Id, track: Option<Id>, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let project = open.id.clone();
        let names = Names {
            change: "Update the audiogram",
            awake: LISTENING,
        };
        let about = vec![id.clone()];
        let work = {
            let project = project.clone();
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(f64)| {
                let (track, look) = (track.as_deref(), Default::default());
                let mut tell = |done| tell(done);
                listen_again(host, &project, &id, track, look, cancel, &mut tell)?;
                Ok((None, None))
            }
        };
        self.start(project, LISTENING.into(), about, names, work, cx);
    }

    /// Adds what is seen at the playhead to the media as a picture.
    pub fn keep_frame(&mut self, cx: &mut Context<Self>) {
        let Some((project, at, _)) = self.moment(cx) else {
            return;
        };
        let work = {
            let project = project.clone();
            move |host: &dyn Host, _: &Cancel, _: &dyn Fn(f64)| {
                let item = save_moment(host, &project, at)?;
                let note = format!("{:?} is in the media now", item.details.name);
                Ok((None, Some(note)))
            }
        };
        self.start(project, "Saving the frame".into(), vec![], FRAME, work, cx);
    }

    /// Saves what is seen at the playhead where people want it.
    pub fn export_frame(&mut self, cx: &mut Context<Self>) {
        let Some((project, at, name)) = self.moment(cx) else {
            return;
        };
        let session = self.session.read(cx);
        let timeline = session.open.as_ref().expect("checked").timeline.clone();
        let folder = session.media_folder();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let downloads = home.unwrap_or_default().join("Downloads");
        let file = format!("{name} {}.png", clock(at).replace(':', "."));
        let chosen = cx.prompt_for_new_path(&downloads, Some(&file));
        cx.spawn(async move |this, cx| {
            let Ok(Ok(Some(path))) = chosen.await else {
                return;
            };
            let work = move |_: &dyn Host, _: &Cancel, _: &dyn Fn(f64)| {
                draw_moment(&timeline, &folder, at, &path)?;
                let name = path.file_name().unwrap_or_default().display();
                Ok((None, Some(format!("Saved {name}"))))
            };
            _ = this.update(cx, |this, cx| {
                this.start(project, "Saving the frame".into(), vec![], FRAME, work, cx);
            });
        })
        .detach();
    }

    /// The project, the time of the frame on screen, and a name for a file.
    fn moment(&self, cx: &App) -> Option<(Id, f64, String)> {
        let open = self.session.read(cx).open.as_ref()?;
        if open.timeline.duration() <= 0.0 {
            return None;
        }
        // A little after the start of the frame, as times are not exact.
        let at = frame_start(&open.timeline, open.player.position()) + 1e-4;
        let is_fine = |c: char| c.is_alphanumeric() || " -_.".contains(c);
        let name = open.name.replace(|c| !is_fine(c), "-");
        Some((open.id.clone(), at.min(open.timeline.duration()), name))
    }

    fn start(
        &mut self,
        project: Id,
        name: String,
        about: Vec<Id>,
        names: Names,
        work: impl FnOnce(&dyn Host, &Cancel, &dyn Fn(f64)) -> Result<Made, String> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        self.started += 1;
        let number = self.started;
        let cancel = Cancel::default();
        // What was left to read is old now.
        self.jobs.retain(Job::is_working);
        self.jobs.push(Job {
            number,
            project,
            name,
            about,
            state: State::Working(0.0),
            cancel: cancel.clone(),
        });
        cx.notify();
        let hear = move |this: &mut Self, heard, cx: &mut Context<Self>| {
            this.hear(number, heard, cx);
        };
        work_away(self.session.clone(), names, cancel, work, hear, cx);
    }

    fn hear(&mut self, number: usize, heard: Heard<f64, Made>, cx: &mut Context<Self>) {
        let Some(at) = self.jobs.iter().position(|j| j.number == number) else {
            return;
        };
        cx.notify();
        let job = &mut self.jobs[at];
        match heard {
            Heard::Now(done) => job.state = State::Working(done),
            Heard::Ended(Err(problem)) => job.state = State::Failed(problem),
            Heard::Ended(Ok(Some((made, note)))) => {
                if let Some(made) = made {
                    let (project, about) = (job.project.clone(), job.about.clone());
                    self.session.update(cx, |s, cx| {
                        // A joined clip keeps the id of the first one.
                        let stayed = s.open.as_ref().is_some_and(|o| {
                            o.id == project
                                && o.selected.is_empty() == about.is_empty()
                                && o.selected.iter().all(|id| about.contains(id))
                        });
                        if stayed {
                            s.select(Some(made), false, cx);
                        }
                    });
                }
                match note {
                    Some(note) => self.jobs[at].state = State::Noted(note),
                    None => _ = self.jobs.remove(at),
                }
            }
            Heard::Ended(Ok(None)) => _ = self.jobs.remove(at),
        }
    }

    /// Stops a job, or takes away what it left to read.
    fn stop(&mut self, number: usize, cx: &mut Context<Self>) {
        cx.notify();
        let Some(at) = self.jobs.iter().position(|j| j.number == number) else {
            return;
        };
        match self.jobs[at].is_working() {
            true => self.jobs[at].cancel.cancel(),
            false => _ = self.jobs.remove(at),
        }
    }

    /// Stops everything for a project that was deleted.
    pub fn forget(&mut self, project: &str, cx: &mut Context<Self>) {
        let jobs = self.jobs.iter().filter(|j| j.project == project);
        jobs.for_each(|j| j.cancel.cancel());
        self.jobs.retain(|j| j.project != project);
        cx.notify();
    }

    /// Stops everything, as the app is closing.
    pub fn stop_all(&mut self) {
        self.jobs.iter().for_each(|j| j.cancel.cancel());
    }
}

/// The clip or graphic that came of it, and what is worth knowing.
type Made = (Option<Id>, Option<String>);

const LISTENING: &str = "Listening to the sound";

const FRAME: Names = Names {
    change: "Save frame",
    awake: "A frame is being saved",
};

/// The part of the title bar about the oldest job that goes on, or what the last
/// one left to read.
pub fn works_bar(works: &Entity<Works>, cx: &App) -> Option<Div> {
    let jobs = &works.read(cx).jobs;
    let job = jobs.iter().find(|j| j.is_working()).or(jobs.last())?;
    let others = jobs.iter().filter(|j| j.is_working()).count();
    let (color, words) = match &job.state {
        State::Working(_) if job.cancel.is_cancelled() => (theme::MUTED, "Stopping".into()),
        State::Working(done) => {
            let percent = format!("{}, {:.0}%", job.name, done.clamp(0.0, 1.0) * 100.0);
            match others {
                1 => (theme::MUTED, percent),
                n => (theme::MUTED, format!("{percent}, {} more", n - 1)),
            }
        }
        State::Failed(problem) => (theme::PLAYHEAD, problem.clone()),
        State::Noted(note) => (theme::MUTED, note.clone()),
    };
    let is_working = job.is_working();
    let number = job.number;
    let works = works.clone();
    let label = if is_working { "Stop" } else { "Dismiss" };
    let tip = format!("{}: {words}", job.name);
    Some(
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .text_xs()
            .when(is_working, |bar| bar.child(Spinner::new().xsmall()))
            .child(
                div()
                    .max_w(px(300.0))
                    .truncate()
                    .text_color(rgb(color))
                    .child(SharedString::from(words)),
            )
            .child(
                Button::new("stop-work")
                    .ghost()
                    .xsmall()
                    .label(label)
                    .tooltip(tip)
                    .accessibility_label(format!("{label}: {}", job.name))
                    .disabled(is_working && job.cancel.is_cancelled())
                    .on_click(move |_, _, cx| works.update(cx, |w, cx| w.stop(number, cx))),
            ),
    )
}

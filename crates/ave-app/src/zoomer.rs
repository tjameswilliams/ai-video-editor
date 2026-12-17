//! Work on zooms and hotspots: what a click in the preview is for, and what
//! takes long, such as following an object, while editing goes on.

use ave_ai::Cancel;
use ave_connect::Target;
use ave_core::edit::EditError;
use ave_core::hotspots::{Hotspot, HotspotKind};
use ave_core::model::{Clip, Id, Timeline, TrackKind};
use ave_core::zoom::Zoom;
use ave_tools::{
    FollowWish, Host, Pace, Refused, Sharpening, Stage, TRACKING, Tracking, find_moments, follow,
    only_new, plays_the_same, sharpen,
};
use gpui_kit::{Context, Entity, Subscription};

use crate::host::{Heard, Names, work_away};
use crate::session::{OpenProject, Session};

/// How close a new zoom that follows something goes.
const CLOSE: f64 = 2.5;

pub struct Zoomer {
    session: Entity<Session>,
    /// What clicks in the preview are for, and in which clip.
    picking: Option<(Id, Picking)>,
    /// What the next hotspots mark.
    pub kind: HotspotKind,
    /// The hotspot whose settings are shown, and its clip.
    spot: Option<(Id, usize)>,
    jobs: Vec<Job>,
    started: usize,
    _subscription: Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Picking {
    /// Where one of the zooms goes to.
    Target(usize),
    /// Every click adds a hotspot at the playhead.
    Hotspots,
    /// The object that a new zoom follows, or one that is there.
    Object(Option<usize>),
}

/// Something that takes a while.
pub struct Job {
    pub number: usize,
    project: Id,
    clip: Id,
    pub task: Task,
    pub state: State,
    cancel: Cancel,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Task {
    Finding,
    Following,
    Sharpening(Zoom),
}

impl Task {
    /// What undo calls it.
    fn label(&self) -> &'static str {
        match self {
            Self::Finding => "Find hotspots",
            Self::Following => "Follow an object",
            Self::Sharpening(_) => "Make a zoom sharper",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum State {
    /// With how far it is.
    Working(String),
    Failed(String),
    /// It is done, and this is worth knowing.
    Noted(String),
}

impl Job {
    pub fn is_working(&self) -> bool {
        matches!(self.state, State::Working(_))
    }

    pub fn in_words(&self) -> String {
        match &self.state {
            State::Working(_) if self.cancel.is_cancelled() => "Stopping...".into(),
            State::Working(words) | State::Failed(words) | State::Noted(words) => words.clone(),
        }
    }
}

/// The selected clip, if people can work on its zooms.
pub fn subject(open: &OpenProject) -> Option<&Clip> {
    let [id] = open.selected.as_slice() else {
        return None;
    };
    let mut tracks = open.timeline.tracks.iter();
    let track = tracks.find(|t| t.clip(id).is_some())?;
    let clip = track.clip(id)?;
    let works = track.kind == TrackKind::Video && !track.locked && clip.freeze_at.is_none();
    works.then_some(clip)
}

fn percent(share: f64) -> String {
    format!("{:.0}%", share.clamp(0.0, 1.0) * 100.0)
}

impl Zoomer {
    pub fn new(session: Entity<Session>, cx: &mut Context<Self>) -> Self {
        Self {
            _subscription: cx.observe(&session, |this, _, cx| this.check(cx)),
            session,
            picking: None,
            kind: HotspotKind::default(),
            spot: None,
            jobs: vec![],
            started: 0,
        }
    }

    /// Forgets what was about another clip, or about what is gone.
    fn check(&mut self, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let clip = open.and_then(subject);
        let spot_stays = match (&self.spot, clip) {
            (Some((id, i)), Some(clip)) => *id == clip.id && *i < clip.hotspots.len(),
            (None, _) => true,
            _ => false,
        };
        let picking_stays = match (&self.picking, clip) {
            (Some((id, picking)), Some(clip)) => {
                *id == clip.id
                    && match picking {
                        Picking::Target(i) | Picking::Object(Some(i)) => *i < clip.zooms.len(),
                        Picking::Hotspots | Picking::Object(None) => true,
                    }
            }
            (None, _) => true,
            _ => false,
        };
        if !spot_stays {
            self.spot = None;
            cx.notify();
        }
        if !picking_stays {
            self.stop_picking(cx);
        }
    }

    pub fn picking(&self) -> Option<Picking> {
        self.picking.as_ref().map(|(_, picking)| *picking)
    }

    /// Waits for a click in the preview, which shows the whole picture for that.
    pub fn pick(&mut self, picking: Picking, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let Some(clip) = subject(open) else { return };
        let (id, start) = (clip.id.clone(), clip.start);
        let at = open.player.position() - start;
        let is_playing = open.player.is_playing();
        // What is at the place has to be in view.
        let goes_to = match picking {
            Picking::Target(i) => {
                let zoom = clip.zooms.get(i);
                let away = zoom.filter(|z| at < z.start || at > z.end);
                away.map(|z| (z.start + z.ramp_in).min(z.end))
            }
            // It is followed from the start of the zoom on.
            Picking::Object(Some(i)) => clip.zooms.get(i).map(|z| z.start),
            Picking::Hotspots | Picking::Object(None) => None,
        };
        self.picking = Some((id.clone(), picking));
        self.session.update(cx, |s, cx| {
            if is_playing && picking != Picking::Hotspots {
                s.toggle_play(cx);
            }
            s.show_plain(Some(id), cx);
            if let Some(time) = goes_to {
                s.go_to(start + time, cx);
            }
        });
        cx.notify();
    }

    /// Returns whether a click was waited for.
    pub fn stop_picking(&mut self, cx: &mut Context<Self>) -> bool {
        let was_picking = self.picking.take().is_some();
        if was_picking {
            self.session.update(cx, |s, cx| s.show_plain(None, cx));
            cx.notify();
        }
        was_picking
    }

    /// Takes what people pointed at, in percent of the picture as they see it.
    /// `source` is the same point in the file's picture.
    pub fn picked(&mut self, target: Target, source: (f64, f64), cx: &mut Context<Self>) {
        let Some((id, picking)) = self.picking.clone() else {
            return;
        };
        match picking {
            Picking::Hotspots => return self.add_spot(&id, source, cx),
            Picking::Target(i) => {
                let Target::Point { x, y } = target else {
                    return;
                };
                self.session.update(cx, |s, cx| {
                    let aim = |t: &mut Timeline| {
                        let clip = t.clip(&id).ok_or(EditError::ClipNotFound)?;
                        let zoom = clip.zooms.get(i);
                        let zoom = zoom.ok_or(EditError::ZoomNotFound)?;
                        let zoom = Zoom {
                            x,
                            y,
                            ..zoom.clone()
                        };
                        t.set_zoom(&id, i, zoom).map(drop)
                    };
                    s.edit("Aim zoom", aim, cx);
                });
            }
            Picking::Object(zoom) => self.follow(zoom, target, cx),
        }
        self.stop_picking(cx);
    }

    /// Marks what is at a place in the file's picture, at the playhead.
    fn add_spot(&mut self, id: &Id, place: (f64, f64), cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let Some(clip) = open.timeline.clip(id) else {
            return;
        };
        let local = open.player.position() - clip.start;
        if local < 0.0 || local > clip.duration() {
            return;
        }
        let spot = Hotspot::new(self.kind, clip.local_to_source(local), place);
        let added = self.session.update(cx, |s, cx| {
            s.edit("Add hotspot", |t| t.add_hotspot(id, spot), cx)
        });
        self.spot = added.map(|i| (id.clone(), i));
        cx.notify();
    }

    /// The hotspot of the clip whose settings are shown.
    pub fn spot(&self, clip: &str) -> Option<usize> {
        let spot = self.spot.as_ref().filter(|(id, _)| id == clip);
        spot.map(|(_, i)| *i)
    }

    pub fn choose_spot(&mut self, clip: &str, spot: Option<usize>, cx: &mut Context<Self>) {
        self.spot = spot.map(|i| (clip.into(), i));
        cx.notify();
    }

    /// Changes a hotspot. Its place in the list can change with its time.
    pub fn change_spot(
        &mut self,
        label: &str,
        clip: &str,
        index: usize,
        change: impl FnOnce(&mut Hotspot, &Clip),
        cx: &mut Context<Self>,
    ) {
        let moved = self.session.update(cx, |s, cx| {
            let change = |t: &mut Timeline| {
                let now = t.clip(clip).ok_or(EditError::ClipNotFound)?;
                let spot = now.hotspots.get(index);
                let spot = spot.ok_or(EditError::HotspotNotFound)?;
                let mut spot = spot.clone();
                change(&mut spot, now);
                t.set_hotspot(clip, index, spot)
            };
            s.edit(label, change, cx)
        });
        if let Some(now) = moved
            && self.spot(clip) == Some(index)
        {
            self.spot = Some((clip.into(), now));
        }
        cx.notify();
    }

    /// What is going on for a clip, and what came of it.
    pub fn jobs_of(&self, project: &str, clip: &str) -> impl Iterator<Item = &Job> {
        let is_about = move |j: &&Job| j.project == project && j.clip == clip;
        self.jobs.iter().filter(is_about)
    }

    pub fn is_working(&self) -> bool {
        self.jobs.iter().any(Job::is_working)
    }

    /// One object at a time is enough work for a computer.
    pub fn is_following(&self) -> bool {
        let follows = |j: &Job| j.task == Task::Following && j.is_working();
        self.jobs.iter().any(follows)
    }

    /// Looks for clicks, typing and scrolling in the selected clip.
    pub fn find(&mut self, cx: &mut Context<Self>) {
        let session = self.session.read(cx);
        let Some(open) = &session.open else { return };
        let Some(clip) = subject(open).cloned() else {
            return;
        };
        let (project, folder) = (open.id.clone(), session.media_folder());
        let work = {
            let (clip, project) = (clip.clone(), project.clone());
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(String)| {
                let found = find_moments(&clip, &folder, |done| {
                    tell(format!("Looking at the recording, {}", percent(done)));
                    !cancel.is_cancelled()
                })?;
                let found = found.ok_or("Stopped")?;
                if found.is_empty() {
                    return Ok(Some("No click, typing or scrolling was found. This works for recordings of a screen. Mark hotspots yourself in anything else.".into()));
                }
                let new = only_new(&clip, found);
                let count = new.len();
                if count == 0 {
                    return Ok(Some(
                        "Everything that was found has a hotspot already.".into(),
                    ));
                }
                let add = move |t: &mut Timeline| {
                    check_same(t, &clip)?;
                    for spot in new {
                        t.add_hotspot(&clip.id, spot)?;
                    }
                    Ok(())
                };
                host.edit(&project, Box::new(add))?;
                Ok(Some(match count {
                    1 => "1 hotspot was added.".into(),
                    n => format!("{n} hotspots were added."),
                }))
            }
        };
        let words = "Looking at the recording";
        self.start(project, clip.id, Task::Finding, words, work, cx);
    }

    /// Follows something from the playhead on, or for the time of one of the
    /// zooms, which then stays on it.
    fn follow(&mut self, zoom: Option<usize>, target: Target, cx: &mut Context<Self>) {
        let session = self.session.read(cx);
        let Some(open) = &session.open else { return };
        let Some(clip) = subject(open).cloned() else {
            return;
        };
        let old = zoom.and_then(|i| clip.zooms.get(i)).cloned();
        let wish = FollowWish {
            start: match &old {
                Some(zoom) => zoom.start,
                None => (open.player.position() - clip.start).max(0.0),
            },
            end: old.as_ref().map(|z| z.end),
            target,
            scale: old.as_ref().map_or(CLOSE, |z| z.scale.max(1.1)),
            fill: None,
        };
        let (project, folder) = (open.id.clone(), session.media_folder());
        let frame_rate = open.timeline.frame_rate;
        let settings: Option<Tracking> = self.session.update(cx, |s, _| s.setting(TRACKING));
        let settings = settings.unwrap_or_default();
        let work = {
            let (clip, project) = (clip.clone(), project.clone());
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(String)| {
                let tracker = settings.tracker()?;
                let mut free = clip.clone();
                // It is about to be replaced.
                free.zooms.retain(|z| Some(z) != old.as_ref());
                let mut progress = |pace| {
                    tell(match pace {
                        Pace::Loading => "Loading the model. The first time, about 900 MB are downloaded for this".into(),
                        Pace::Following(share) => {
                            format!("Following it, at {}", percent(share))
                        }
                    });
                };
                let followed = follow(
                    &tracker,
                    &free,
                    frame_rate,
                    &folder,
                    &wish,
                    cancel,
                    &mut progress,
                )?;
                let (end, was_lost) = (followed.zoom.end, followed.was_lost);
                let put = move |t: &mut Timeline| {
                    check_same(t, &clip)?;
                    let mut new = followed.zoom;
                    let Some(old) = old else {
                        t.add_zoom(&clip.id, new)?;
                        return Ok(());
                    };
                    let now = t.clip(&clip.id).map_or(&[][..], |c| &c.zooms);
                    let at = now.iter().position(|z| *z == old).ok_or_else(changed)?;
                    if !was_lost {
                        (new.ramp_in, new.ramp_out) = (old.ramp_in, old.ramp_out);
                    }
                    new.easing = old.easing;
                    t.set_zoom(&clip.id, at, new)?;
                    Ok(())
                };
                host.edit(&project, Box::new(put))?;
                Ok(was_lost.then(|| {
                    format!("It was out of sight after {end:.1} seconds of the clip, so the zoom ends there.")
                }))
            }
        };
        let words = "Looking for Python";
        self.start(project, clip.id, Task::Following, words, work, cx);
    }

    /// Makes a sharper copy of what a zoom of the selected clip shows.
    pub fn sharpen(&mut self, zoom: Zoom, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let Some(clip) = subject(open).map(|c| c.id.clone()) else {
            return;
        };
        let project = open.id.clone();
        let work = {
            let (zoom, clip, project) = (zoom.clone(), clip.clone(), project.clone());
            move |host: &dyn Host, cancel: &Cancel, tell: &dyn Fn(String)| {
                let mut progress = |now| {
                    tell(match now {
                        Sharpening::Preparing => "Preparing the zoom for ComfyUI".into(),
                        Sharpening::Part { number, of, stage } => {
                            let part = match of {
                                1 => String::new(),
                                _ => format!("Part {number} of {of}: "),
                            };
                            let stage: String = match stage {
                                Stage::Preparing => "Handing it to ComfyUI".into(),
                                Stage::Waiting(0) => "Waiting for ComfyUI".into(),
                                Stage::Waiting(n) => format!("Waiting, {n} before it"),
                                Stage::Working => "Being made sharper".into(),
                                Stage::Saving => "Saving".into(),
                            };
                            format!("{part}{stage}")
                        }
                    });
                };
                let done = sharpen(host, &project, &clip, &zoom, cancel, &mut progress)?;
                Ok(Some(format!(
                    "The zoom is made from {} x {} pixels now instead of {} x {}.",
                    done.to.0, done.to.1, done.from.0, done.from.1
                )))
            }
        };
        let task = Task::Sharpening(zoom);
        self.start(project, clip, task, "Preparing", work, cx);
    }

    fn start(
        &mut self,
        project: Id,
        clip: Id,
        task: Task,
        words: &str,
        work: impl FnOnce(&dyn Host, &Cancel, &dyn Fn(String)) -> Result<Option<String>, String>
        + Send
        + 'static,
        cx: &mut Context<Self>,
    ) {
        self.started += 1;
        let number = self.started;
        let cancel = Cancel::default();
        let label = task.label();
        // What the last one left to read is old now.
        self.jobs
            .retain(|j| j.is_working() || j.clip != clip || j.task != task);
        self.jobs.push(Job {
            number,
            project,
            clip,
            task,
            state: State::Working(words.into()),
            cancel: cancel.clone(),
        });
        cx.notify();
        let names = Names {
            change: label,
            awake: "A zoom is being worked on",
        };
        let hear = move |this: &mut Self, heard, cx: &mut Context<Self>| {
            this.hear(number, heard, cx);
        };
        work_away(self.session.clone(), names, cancel, work, hear, cx);
    }

    fn hear(
        &mut self,
        number: usize,
        heard: Heard<String, Option<String>>,
        cx: &mut Context<Self>,
    ) {
        let Some(at) = self.jobs.iter().position(|j| j.number == number) else {
            return;
        };
        cx.notify();
        match heard {
            Heard::Now(words) => self.jobs[at].state = State::Working(words),
            Heard::Ended(Err(problem)) => self.jobs[at].state = State::Failed(problem),
            Heard::Ended(Ok(Some(Some(note)))) => self.jobs[at].state = State::Noted(note),
            Heard::Ended(Ok(_)) => _ = self.jobs.remove(at),
        }
    }

    /// Stops a job, or takes away what it left to read.
    pub fn stop(&mut self, number: usize, cx: &mut Context<Self>) {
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

/// People may have changed the clip while something looked at it.
fn check_same(timeline: &Timeline, clip: &Clip) -> Result<(), Refused> {
    match timeline.clip(&clip.id) {
        Some(now) if plays_the_same(now, clip) => Ok(()),
        Some(_) => Err(changed()),
        None => Err(Refused("The clip is gone".into())),
    }
}

fn changed() -> Refused {
    Refused("The clip was changed in the meantime. Try again".into())
}

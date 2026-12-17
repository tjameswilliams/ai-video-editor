//! Records from a camera and a microphone, also while clips of the project are
//! shown to react to.

use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ave_capture::{Device, Equipment, Kind, Take};
use ave_core::edit::EditError;
use ave_core::model::{Clip, Id, Placement, Rotation, Timeline, Track, TrackKind};
use ave_core::reaction::{Layout, Reactions};
use ave_core::tracks::{Footage, TrackSetting};
use ave_player::Player;
use ave_render::ScreenFrame;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Bounds, ContentMask, Context, Div, Entity, EventEmitter, MouseButton, MouseDownEvent,
    Pixels, SharedString, Task, Window, canvas, div, point, px, relative, rgb, size,
};

use crate::awake::Awake;
use crate::layout::clock;
use crate::main_queue;
use crate::recorder::{Choices, Devices, Problem, Recorder, Report, pick};
use crate::session::{Session, frame_start};
use crate::theme;
use crate::widgets::{caption, choice, dialog, note, options, picker, row};
use crate::window::frame_place;

/// The name of the setting with what people record with.
const RECORDING: &str = "recording";
/// How often to look for what was plugged in.
const LOOK: Duration = Duration::from_secs(2);
/// The quietest sound that the meter shows, in decibels.
const QUIET: f32 = -60.0;
/// How fast the meter falls, in decibels a second.
const FALL: f32 = 24.0;
const TURNS: [(&str, Rotation); 4] = [
    ("Not turned", Rotation::None),
    ("Turned right", Rotation::Clockwise90),
    ("Upside down", Rotation::Half),
    ("Turned left", Rotation::Clockwise270),
];

pub struct Closed;

pub struct RecordForm {
    session: Entity<Session>,
    recorder: Recorder,
    choices: Choices,
    devices: Devices,
    problem: Option<Problem>,
    phase: Phase,
    /// The track with the clips to react to.
    react_to: Option<Id>,
    meter: Meter,
    /// Where the bar of the review is.
    bar: Rc<Cell<Bounds<Pixels>>>,
    _reports: Task<()>,
    _looking: Task<()>,
}

impl EventEmitter<Closed> for RecordForm {}

enum Phase {
    SetUp,
    Recording(Box<Live>),
    /// The file is being completed. The form waits for it, or nobody does.
    Finishing {
        _task: Task<()>,
    },
    Review(Box<Review>),
}

/// A recording that goes on.
struct Live {
    /// Its file, without the ending.
    path: PathBuf,
    sources: Vec<Source>,
    /// Which of them were shown.
    done: Vec<usize>,
    on_screen: Option<OnScreen>,
    reactions: Reactions,
    _awake: Awake,
}

/// A clip to react to.
#[derive(Clone)]
struct Source {
    clip: Clip,
    name: SharedString,
    shape: (f64, f64),
}

struct OnScreen {
    source: usize,
    player: Player,
    /// Where the clip started to play from, until it really does. It takes a
    /// moment to get going.
    starts: Option<f64>,
}

struct Review {
    take: Arc<Take>,
    put: Put,
    player: Player,
    seconds: f64,
    bytes: u64,
    /// Copies the file into the library.
    adding: Option<Task<()>>,
}

/// How a recording goes on the timeline.
#[derive(Clone)]
struct Put {
    /// None when it is only sound.
    size: Option<(u32, u32)>,
    fills: bool,
    layout: Layout,
    reactions: Reactions,
    sources: Vec<Source>,
    /// Where the clips that people reacted to were.
    from: Option<Id>,
}

impl Put {
    /// Where the picture is while nothing else is shown.
    fn place(&self, frame: (u32, u32)) -> Placement {
        match self.size {
            Some((width, height)) if self.fills => {
                Placement::filling((width.into(), height.into()), frame)
            }
            _ => Placement::FULL,
        }
    }

    /// Adds the recording and returns its first clip.
    fn add(
        &self,
        timeline: &mut Timeline,
        file: &str,
        seconds: f64,
        at: f64,
    ) -> Result<Id, EditError> {
        let footage = Footage {
            file: file.into(),
            seconds,
            from: 0.0,
            to: seconds,
        };
        if self.size.is_none() {
            let track = timeline.add_track(TrackKind::Audio, "Recording");
            return timeline.insert_clip(&track, footage, Some(at));
        }
        let place = self.place((timeline.width, timeline.height));
        let shape = |clip: &Clip| {
            let source = self.sources.iter().find(|s| s.clip.file == clip.file);
            source.map_or((16.0, 9.0), |s| s.shape)
        };
        let added = timeline.add_reaction(&footage, at, &self.reactions, self.layout, place, shape);
        match (&added.clips, &self.from) {
            (None, _) => {
                let name = TrackSetting::Name("Recording".into());
                timeline.set_track(&added.people, name)?;
            }
            // They would be heard twice.
            (Some(_), Some(from)) if timeline.tracks.iter().any(|t| t.id == *from) => {
                timeline.set_track(from, TrackSetting::Visible(false))?;
                timeline.set_track(from, TrackSetting::Muted(true))?;
            }
            _ => {}
        }
        let people = timeline.tracks.iter().find(|t| t.id == added.people);
        let first = people.and_then(|t| t.clips.first());
        first.map(|c| c.id.clone()).ok_or(EditError::InvalidValue)
    }
}

/// Follows how loud it is the way people can read it: up at once, down slowly.
struct Meter {
    level: f32,
    seen: Instant,
    is_dead: bool,
}

impl Meter {
    fn hear(&mut self, peak: f32, is_dead: bool) {
        let passed = self.seen.elapsed().as_secs_f32();
        self.seen = Instant::now();
        let now = 20.0 * peak.max(1e-6).log10();
        self.level = now.max(self.level - FALL * passed).clamp(QUIET, 0.0);
        self.is_dead = is_dead;
    }

    fn share(&self) -> f32 {
        1.0 - self.level / QUIET
    }

    fn color(&self) -> u32 {
        match self.level {
            level if level > -3.0 => theme::PLAYHEAD,
            level if level > -12.0 => theme::WARNING,
            _ => theme::GO_HOVER,
        }
    }
}

impl RecordForm {
    pub fn new(
        session: Entity<Session>,
        equipment: Arc<dyn Equipment>,
        only_sound: bool,
        cx: &mut Context<Self>,
    ) -> Self {
        let saved = session.update(cx, |s, _| {
            if let Some(open) = &s.open {
                open.player.pause();
            }
            s.setting::<Choices>(RECORDING)
        });
        let choices = Choices {
            only_sound,
            ..saved.unwrap_or_default()
        };
        let (reports, arriving) = async_channel::unbounded();
        let listening = cx.spawn(async move |this, cx| {
            while let Ok(report) = arriving.recv().await {
                if this.update(cx, |this, cx| this.hear(report, cx)).is_err() {
                    return;
                }
            }
        });
        let looking = cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(LOOK).await;
                let look = |this: &mut Self, _: &mut Context<Self>| {
                    if matches!(this.phase, Phase::SetUp) {
                        this.recorder.look();
                    }
                };
                if this.update(cx, look).is_err() {
                    return;
                }
            }
        });
        let mut this = Self {
            session,
            recorder: Recorder::new(equipment, reports),
            choices,
            devices: Devices::default(),
            problem: None,
            phase: Phase::SetUp,
            react_to: None,
            meter: Meter {
                level: QUIET,
                seen: Instant::now(),
                is_dead: false,
            },
            bar: Rc::default(),
            _reports: listening,
            _looking: looking,
        };
        this.open(cx);
        this
    }

    /// Whether closing would lose something.
    pub fn is_busy(&self) -> bool {
        !matches!(self.phase, Phase::SetUp)
    }

    #[cfg(test)]
    pub fn state(&self) -> &'static str {
        match &self.phase {
            Phase::SetUp if self.recorder.studio.as_ref().is_some_and(|s| s.is_ready()) => "ready",
            Phase::SetUp => "setting up",
            Phase::Recording(_) => "recording",
            Phase::Finishing { .. } => "finishing",
            Phase::Review(_) => "review",
        }
    }

    #[cfg(test)]
    pub fn shows_clip(&self) -> bool {
        matches!(&self.phase, Phase::Recording(live) if live.on_screen.is_some())
    }

    #[cfg(test)]
    pub fn problem_text(&self) -> Option<String> {
        self.problem.as_ref().map(Problem::text)
    }

    /// Chooses the track with the clips to react to.
    pub fn react(&mut self, track: Option<Id>, cx: &mut Context<Self>) {
        self.react_to = track;
        cx.notify();
    }

    /// Deletes what is not in the library, as the app is about to end.
    pub fn give_up(&mut self) {
        if let Phase::Recording(live) = &self.phase {
            for ending in ["mp4", "wav"] {
                let _ = std::fs::remove_file(live.path.with_extension(ending));
            }
        }
        self.phase = Phase::SetUp;
        self.recorder.put_away();
    }

    /// Switches on what is chosen.
    fn open(&mut self, cx: &mut Context<Self>) {
        let (frame, rate) = self.project(cx);
        self.problem = None;
        self.recorder.open(&self.choices, frame, rate);
        cx.notify();
    }

    /// The size and frame rate of the project.
    fn project(&self, cx: &App) -> ((u32, u32), f64) {
        let open = self.session.read(cx).open.as_ref();
        open.map_or(((1920, 1080), 30.0), |open| {
            let timeline = &open.timeline;
            ((timeline.width, timeline.height), timeline.frame_rate)
        })
    }

    fn choose(&mut self, change: impl FnOnce(&mut Choices), cx: &mut Context<Self>) {
        let before = self.choices.clone();
        change(&mut self.choices);
        let choices = self.choices.clone();
        self.session
            .update(cx, |s, _| s.set_setting(RECORDING, &choices));
        // How it is shown makes no difference for the camera.
        let shown = Choices {
            fills: choices.fills,
            splits: choices.splits,
            ..before
        };
        if shown != choices {
            self.open(cx);
        }
        cx.notify();
    }

    fn hear(&mut self, report: Report, cx: &mut Context<Self>) {
        match report {
            Report::Devices(devices) => {
                let used = |this: &Self| {
                    let id = |devices, chosen| pick(devices, chosen).map(|d| d.id.clone());
                    let camera = id(&this.devices.cameras, &this.choices.camera);
                    let microphone = id(&this.devices.microphones, &this.choices.microphone);
                    (
                        camera.filter(|_| !this.choices.only_sound),
                        microphone.filter(|_| this.choices.only_sound || !this.choices.no_sound),
                    )
                };
                let before = used(self);
                self.devices = devices;
                let is_waiting = matches!(self.phase, Phase::SetUp) && !self.recorder.is_opening;
                if is_waiting && used(self) != before {
                    self.open(cx);
                }
            }
            Report::Opened(number, studio) => {
                if let Some(Err(problem)) = self.recorder.opened(number, studio) {
                    self.problem = Some(problem);
                }
            }
        }
        cx.notify();
    }

    /// Tracks with clips to react to, and how many there are.
    fn tracks(&self, cx: &Context<Self>) -> Vec<(Id, SharedString)> {
        let open = self.session.read(cx).open.as_ref();
        let tracks = open.iter().flat_map(|open| &open.timeline.tracks);
        let is_video = |t: &&Track| t.kind == TrackKind::Video && !t.clips.is_empty();
        let name = |t: &Track| {
            let clips = match t.clips.len() {
                1 => "1 clip".into(),
                count => format!("{count} clips"),
            };
            (t.id.clone(), format!("{}, {clips}", t.name).into())
        };
        tracks.filter(is_video).map(name).collect()
    }

    /// The clips to react to, in the order they are on the track.
    fn sources(&self, cx: &Context<Self>) -> Vec<Source> {
        let Some(open) = &self.session.read(cx).open else {
            return vec![];
        };
        if self.choices.only_sound {
            return vec![];
        }
        let tracks = open.timeline.tracks.iter();
        let chosen = tracks.filter(|t| Some(&t.id) == self.react_to.as_ref());
        let source = |clip: &Clip| {
            let item = open.media.iter().find(|m| m.file == clip.file);
            Source {
                clip: clip.clone(),
                name: item.map_or("Clip".into(), |m| m.details.name.clone().into()),
                shape: open.shape(clip),
            }
        };
        let mut sources: Vec<_> = chosen.flat_map(|t| &t.clips).map(source).collect();
        sources.sort_by(|a, b| a.clip.start.total_cmp(&b.clip.start));
        sources
    }

    fn record(&mut self, cx: &mut Context<Self>) {
        let sources = self.sources(cx);
        let Some(studio) = &mut self.recorder.studio else {
            return;
        };
        let path = std::env::temp_dir().join(format!("ave-recording-{}", uuid::Uuid::new_v4()));
        if let Err(problem) = studio.record(path.clone()) {
            self.problem = Some(Problem::Other(problem));
            return cx.notify();
        }
        self.problem = None;
        self.phase = Phase::Recording(Box::new(Live {
            path,
            sources,
            done: vec![],
            on_screen: None,
            reactions: Reactions::default(),
            _awake: Awake::new("Recording"),
        }));
        cx.notify();
    }

    /// Shows a clip to react to.
    fn show(&mut self, index: usize, cx: &mut Context<Self>) {
        self.end_clip(cx);
        let (frame, rate) = self.project(cx);
        let Phase::Recording(live) = &mut self.phase else {
            return;
        };
        let source = &live.sources[index];
        let shape = source.clip.rotation.turn(source.shape);
        let clip = Clip {
            start: 0.0,
            linked_clip: None,
            placement: self.choices.layout().places(shape, frame).0,
            ..source.clip.clone()
        };
        let mut timeline = Timeline {
            width: frame.0,
            height: frame.1,
            frame_rate: rate,
            ..Timeline::default()
        };
        timeline.add_track(TrackKind::Video, "");
        timeline.tracks[0].clips.push(clip);
        let player = self.session.read(cx).new_player(timeline, None);
        player.play();
        live.on_screen = Some(OnScreen {
            source: index,
            player,
            starts: Some(0.0),
        });
        cx.notify();
    }

    fn pause_clip(&mut self, cx: &mut Context<Self>) {
        self.follow();
        let now = self.elapsed();
        if let Phase::Recording(live) = &mut self.phase
            && let Some(shown) = &mut live.on_screen
        {
            if shown.player.is_playing() {
                shown.player.pause();
                let at = shown.player.position();
                if shown.starts.take().is_some() {
                    // It was not seen to move yet.
                    live.reactions
                        .play(&live.sources[shown.source].clip, now, at);
                }
                live.reactions.pause(now, at);
            } else {
                shown.starts = Some(shown.player.position());
                shown.player.play();
            }
        }
        cx.notify();
    }

    /// Takes the clip away.
    fn end_clip(&mut self, cx: &mut Context<Self>) {
        self.take_away();
        cx.notify();
    }

    fn take_away(&mut self) {
        self.follow();
        let now = self.elapsed();
        if let Phase::Recording(live) = &mut self.phase
            && let Some(shown) = live.on_screen.take()
        {
            live.reactions.end(now);
            if !live.done.contains(&shown.source) {
                live.done.push(shown.source);
            }
        }
    }

    fn elapsed(&self) -> f64 {
        let studio = self.recorder.studio.as_ref();
        studio.and_then(|s| s.elapsed()).unwrap_or_default()
    }

    /// Notes when the clip really started, and whether it is over.
    fn follow(&mut self) -> bool {
        let now = self.elapsed();
        let Phase::Recording(live) = &mut self.phase else {
            return false;
        };
        let Some(shown) = &mut live.on_screen else {
            return false;
        };
        let clip = &live.sources[shown.source].clip;
        let position = shown.player.position();
        if let Some(from) = shown.starts
            && position > from
        {
            shown.starts = None;
            let started = now - (position - from);
            live.reactions.play(clip, started, from);
        }
        shown.starts.is_none() && position >= clip.duration() - 1e-3
    }

    fn stop(&mut self, cx: &mut Context<Self>) {
        self.end_clip(cx);
        let Phase::Recording(live) = std::mem::replace(&mut self.phase, Phase::SetUp) else {
            return;
        };
        let finish = self.recorder.studio.as_mut().and_then(|s| s.finish());
        let Some(finish) = finish else {
            return cx.notify();
        };
        let finished = cx.background_executor().spawn(async move { finish() });
        let task = cx.spawn(async move |this, cx| {
            let take = finished.await;
            // Nobody is there to say it to when the form is gone.
            let _ = this.update(cx, |this, cx| this.review(take, *live, cx));
        });
        self.phase = Phase::Finishing { _task: task };
        cx.notify();
    }

    fn review(&mut self, take: Result<Take, String>, live: Live, cx: &mut Context<Self>) {
        let take = match take {
            Ok(take) => take,
            Err(problem) => {
                self.phase = Phase::SetUp;
                self.problem = Some(Problem::Other(problem));
                return cx.notify();
            }
        };
        self.recorder.put_away();
        let put = Put {
            size: take.size,
            fills: self.choices.fills,
            layout: self.choices.layout(),
            reactions: live.reactions,
            sources: live.sources,
            from: self.react_to.clone(),
        };
        let (frame, rate) = self.project(cx);
        let mut timeline = Timeline {
            width: frame.0,
            height: frame.1,
            frame_rate: rate,
            ..Timeline::default()
        };
        // Not a name that a file in the library can have.
        let name = "recording/new";
        if put.add(&mut timeline, name, take.seconds, 0.0).is_err() {
            timeline = Timeline::default();
        }
        let other = Some((name.to_owned(), take.path.clone()));
        self.phase = Phase::Review(Box::new(Review {
            player: self.session.read(cx).new_player(timeline, other),
            seconds: take.seconds,
            bytes: std::fs::metadata(&take.path).map_or(0, |m| m.len()),
            take: Arc::new(take),
            put,
            adding: None,
        }));
        cx.notify();
    }

    fn again(&mut self, cx: &mut Context<Self>) {
        self.phase = Phase::SetUp;
        self.open(cx);
    }

    fn add(&mut self, cx: &mut Context<Self>) {
        let Phase::Review(review) = &self.phase else {
            return;
        };
        review.player.pause();
        let (take, put) = (review.take.clone(), review.put.clone());
        let adding = self.session.update(cx, |session, cx| {
            let open = session.open.as_ref();
            let at = open.map_or(0.0, |o| frame_start(&o.timeline, o.player.position()));
            let seconds = take.seconds;
            session.add_recording(
                take.path.clone(),
                move |timeline, item| {
                    let seconds = item.size.duration.unwrap_or(seconds);
                    put.add(timeline, &item.file, seconds, at)
                },
                cx,
            )
        });
        let added = cx.spawn(async move |this, cx| {
            let added = adding.await;
            // With the form gone there is nobody to tell.
            let _ = this.update(cx, |this, cx| match added {
                Ok(()) => cx.emit(Closed),
                Err(problem) => {
                    this.problem = Some(Problem::Other(problem));
                    if let Phase::Review(review) = &mut this.phase {
                        review.adding = None;
                    }
                    cx.notify();
                }
            });
            drop(take);
        });
        if let Phase::Review(review) = &mut self.phase {
            review.adding = Some(added);
        }
        cx.notify();
    }

    fn toggle_play(&mut self, cx: &mut Context<Self>) {
        if let Phase::Review(review) = &self.phase {
            match review.player.is_playing() {
                true => review.player.pause(),
                false => review.player.play(),
            }
        }
        cx.notify();
    }

    /// Goes to where the bar was clicked.
    fn seek(&mut self, event: &MouseDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        if let Phase::Review(review) = &self.phase {
            let bar = self.bar.get();
            let share = (event.position.x - bar.left()) / bar.size.width.max(px(1.0));
            let share = f64::from(share).clamp(0.0, 1.0);
            review.player.seek(share * review.seconds);
        }
        cx.notify();
    }
}

/// What the stage shows now, and where.
struct Scene {
    place: Bounds<Pixels>,
    behind: Option<ScreenFrame>,
    camera: Option<(Bounds<Pixels>, ScreenFrame)>,
}

/// The part of a frame that a placement covers.
fn inside(frame: Bounds<Pixels>, place: Placement) -> Bounds<Pixels> {
    let share = |percent: f64| (percent / 100.0) as f32;
    let size = size(
        frame.size.width * share(place.width),
        frame.size.height * share(place.height),
    );
    let middle = point(
        frame.left() + frame.size.width * share(place.x),
        frame.top() + frame.size.height * share(place.y),
    );
    Bounds::centered_at(middle, size)
}

impl RecordForm {
    fn scene(&self, space: Bounds<Pixels>, scale: f32, cx: &App) -> Scene {
        let (frame, _) = self.project(cx);
        let (place, pixels) = frame_place(space, frame, scale);
        let show = |player: &Player| {
            player.set_size(pixels);
            player.frame()
        };
        let mut scene = Scene {
            place,
            behind: None,
            camera: None,
        };
        if let Phase::Review(review) = &self.phase {
            scene.behind = show(&review.player);
            return scene;
        }
        let layout = self.choices.layout();
        let mut covers = None;
        if let Phase::Recording(live) = &self.phase
            && let Some(shown) = &live.on_screen
        {
            scene.behind = show(&shown.player);
            let source = &live.sources[shown.source];
            let shape = source.clip.rotation.turn(source.shape);
            covers = Some(layout.places(shape, frame).1);
        }
        if let Some(studio) = &self.recorder.studio
            && let Some((width, height)) = studio.size()
        {
            let covers = covers.unwrap_or_else(|| match self.choices.fills {
                true => Placement::filling((width.into(), height.into()), frame),
                false => Placement::FULL,
            });
            let (at, pixels) = frame_place(inside(place, covers), (width, height), scale);
            studio.set_view_size(pixels);
            scene.camera = studio.view().map(|view| (at, view));
        }
        scene
    }

    fn stage(&self, height: Pixels, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        let has_picture = match &self.phase {
            Phase::Review(_) => true,
            _ => self.recorder.studio.as_ref().is_some_and(|s| s.is_ready()),
        };
        let words = match (&self.phase, &self.problem) {
            (_, Some(_)) => "",
            (Phase::Finishing { .. }, _) => "Finishing the recording...",
            _ if has_picture => "",
            _ => "Switching the camera on...",
        };
        div()
            .relative()
            .w_full()
            .h(height)
            .bg(rgb(theme::CANVAS))
            .rounded(px(4.0))
            .child(
                canvas(
                    move |space: Bounds<Pixels>, window, cx| {
                        this.read(cx).scene(space, window.scale_factor(), cx)
                    },
                    |_, scene, window, _| {
                        let place = scene.place;
                        window.paint_quad(gpui_kit::fill(place, gpui_kit::black()));
                        if let Some(frame) = scene.behind {
                            window.paint_surface(place, frame.buffer().clone());
                        }
                        if let Some((at, view)) = scene.camera {
                            let mask = ContentMask { bounds: place };
                            window.with_content_mask(Some(mask), |window| {
                                window.paint_surface(at, view.buffer().clone());
                            });
                        }
                    },
                )
                .size_full(),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_color(rgb(theme::MUTED))
                    .child(words),
            )
    }

    fn meter(&self) -> impl IntoElement + use<> {
        div()
            .flex_1()
            .h(px(6.0))
            .rounded(px(3.0))
            .overflow_hidden()
            .bg(rgb(theme::RAISED))
            .child(
                div()
                    .h_full()
                    .w(relative(self.meter.share()))
                    .bg(rgb(self.meter.color())),
            )
    }

    fn settings(&self, cx: &mut Context<Self>) -> Vec<Div> {
        let this = cx.entity();
        /// Changes a choice from a list.
        fn set<T: 'static>(
            this: &Entity<RecordForm>,
            change: impl Fn(&mut Choices, T) + Clone + 'static,
        ) -> impl Fn(T, &mut Window, &mut App) + Clone + 'static {
            let this = this.clone();
            move |value, _, cx| {
                let change = change.clone();
                this.update(cx, |this, cx| this.choose(|c| change(c, value), cx));
            }
        }
        let names = |devices: &[Device]| -> Vec<(SharedString, Option<Id>)> {
            let name = |d: &Device| (d.name.clone().into(), Some(d.id.clone()));
            devices.iter().map(name).collect()
        };
        let mut rows = vec![];
        let camera = pick(&self.devices.cameras, &self.choices.camera);
        if let Some(camera) = camera.filter(|_| !self.choices.only_sound) {
            let (frame, _) = self.project(cx);
            let best = Choices {
                size: None,
                ..self.choices.clone()
            };
            let (width, height) = best.size_of(camera, frame);
            let auto = (
                format!("Best for the project, {width}x{height}").into(),
                None,
            );
            let sizes = camera.sizes.iter();
            let sizes = sizes.map(|&(w, h)| (format!("{w}x{h}").into(), Some((w, h))));
            let size = self.choices.size.filter(|s| camera.sizes.contains(s));
            rows.push(row(
                "Camera",
                div()
                    .child(picker(
                        "camera",
                        "Camera",
                        names(&self.devices.cameras),
                        Some(&Some(camera.id.clone())),
                        set(&this, |c, id| c.camera = id),
                    ))
                    .child(picker(
                        "camera-size",
                        "Size of the picture",
                        std::iter::once(auto).chain(sizes).collect(),
                        Some(&size),
                        set(&this, |c, size| c.size = size),
                    ))
                    .child(picker(
                        "camera-turn",
                        "How the camera is turned",
                        options(&TURNS),
                        Some(&self.choices.turn),
                        set(&this, |c, turn| c.turn = turn),
                    )),
            ));
        }
        let microphone = pick(&self.devices.microphones, &self.choices.microphone);
        let microphone = microphone.filter(|_| self.choices.only_sound || !self.choices.no_sound);
        let mut microphones = names(&self.devices.microphones);
        if !self.choices.only_sound {
            microphones.push(("No sound".into(), None));
        }
        rows.push(row(
            "Microphone",
            div()
                .child(picker(
                    "microphone",
                    "Microphone",
                    microphones,
                    Some(&microphone.map(|m| m.id.clone())),
                    set(&this, |c, id: Option<Id>| {
                        c.no_sound = id.is_none();
                        c.microphone = id.or(c.microphone.take());
                    }),
                ))
                .when(microphone.is_some(), |row| row.child(self.meter())),
        ));
        if self.choices.only_sound {
            return rows;
        }
        let way =
            |id: &'static str, label: &'static str, chosen: bool, change: fn(&mut Choices)| {
                let button = choice(Button::new(id).xsmall().label(label), chosen);
                button.on_click(cx.listener(move |this, _, _, cx| this.choose(change, cx)))
            };
        let fills = self.choices.fills;
        rows.push(row(
            "Picture",
            div()
                .child(way("whole-picture", "Whole picture", !fills, |c| {
                    c.fills = false
                }))
                .child(way("fill-frame", "Fill the frame", fills, |c| {
                    c.fills = true
                })),
        ));
        let tracks = self.tracks(cx);
        if !tracks.is_empty() {
            let nothing = (SharedString::from("Nothing"), None);
            let tracks = tracks.into_iter().map(|(id, name)| (name, Some(id)));
            let reacts = self.react_to.is_some();
            let splits = self.choices.splits;
            let choose = {
                let this = this.clone();
                move |track, _: &mut Window, cx: &mut App| {
                    this.update(cx, |this, cx| this.react(track, cx));
                }
            };
            rows.push(row(
                "React to",
                div()
                    .child(picker(
                        "react-to",
                        "React to",
                        std::iter::once(nothing).chain(tracks).collect(),
                        Some(&self.react_to),
                        choose,
                    ))
                    .when(reacts, |row| {
                        row.child(way("in-corner", "You in a corner", !splits, |c| {
                            c.splits = false
                        }))
                        .child(way(
                            "below-clip",
                            "You below the clip",
                            splits,
                            |c| c.splits = true,
                        ))
                    }),
            ));
            if reacts {
                rows.push(note(
                    theme::MUTED,
                    "Play the clips while you record. Wear headphones, or the microphone hears \
                     them too. The recording and what you watched go on two tracks that stay in \
                     sync, and the track you chose is hidden.",
                ));
            }
        }
        rows
    }

    /// What there is to do while recording.
    fn recording(&self, live: &Live, cx: &mut Context<Self>) -> Vec<Div> {
        let has_sound = self.recorder.studio.as_ref();
        let has_sound = has_sound.is_some_and(|s| s.has_microphone());
        let mut rows = vec![
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div()
                        .size(px(10.0))
                        .rounded(px(5.0))
                        .bg(rgb(theme::PLAYHEAD)),
                )
                .child(
                    div()
                        .font_family("Menlo")
                        .w(px(84.0))
                        .child(clock(self.elapsed())),
                )
                .when(has_sound, |row| row.child(self.meter())),
        ];
        if live.sources.is_empty() {
            return rows;
        }
        let on_screen = live.on_screen.as_ref();
        let clips = live.sources.iter().enumerate().map(|(i, source)| {
            let is_on = on_screen.is_some_and(|s| s.source == i);
            let is_done = live.done.contains(&i);
            let button = Button::new(("show-clip", i))
                .xsmall()
                .label(format!("{}. {}", i + 1, source.name))
                .accessibility_label(format!("Show clip {}", i + 1))
                .when(is_done, |b| b.icon(IconName::Check));
            choice(button, is_on)
                .disabled(is_on)
                .on_click(cx.listener(move |this, _, _, cx| this.show(i, cx)))
        });
        rows.push(
            div().child(
                div()
                    .id("clips-to-show")
                    .flex()
                    .flex_wrap()
                    .gap_1()
                    .max_h(px(64.0))
                    .overflow_y_scroll()
                    .children(clips),
            ),
        );
        let plays = on_screen.is_some_and(|s| s.player.is_playing());
        let next = (0..live.sources.len()).find(|i| !live.done.contains(i));
        rows.push(
            div()
                .flex()
                .items_center()
                .gap_2()
                .when_some(next.filter(|_| on_screen.is_none()), |row, next| {
                    row.child(
                        Button::new("play-next")
                            .primary()
                            .small()
                            .icon(IconName::Play)
                            .label(format!("Play clip {} of {}", next + 1, live.sources.len()))
                            .on_click(cx.listener(move |this, _, _, cx| this.show(next, cx))),
                    )
                })
                .when_some(on_screen, |row, shown| {
                    let left = live.sources[shown.source].clip.duration();
                    let left = (left - shown.player.position()).max(0.0);
                    row.child(
                        Button::new("pause-clip")
                            .primary()
                            .small()
                            .label(if plays { "Pause the clip" } else { "Go on" })
                            .on_click(cx.listener(|this, _, _, cx| this.pause_clip(cx))),
                    )
                    .child(
                        Button::new("end-clip")
                            .outline()
                            .small()
                            .label("Take it away")
                            .on_click(cx.listener(|this, _, _, cx| this.end_clip(cx))),
                    )
                    .child(caption(format!("{} left", clock(left))))
                })
                .when(on_screen.is_none() && next.is_none(), |row| {
                    row.child(caption("You saw every clip. Stop when you are done"))
                }),
        );
        rows
    }

    fn reviewing(&self, review: &Review, cx: &mut Context<Self>) -> Vec<Div> {
        let plays = review.player.is_playing();
        let position = review.player.position().min(review.seconds);
        let share = (position / review.seconds.max(1e-3)) as f32;
        let bar = self.bar.clone();
        let mut facts = vec![clock(review.seconds)];
        facts.extend(review.take.size.map(|(w, h)| format!("{w}x{h}")));
        facts.push(format!("{:.1} MB", review.bytes as f64 / 1e6));
        vec![
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    Button::new("play-take")
                        .outline()
                        .small()
                        .label(if plays { "Pause" } else { "Play" })
                        .on_click(cx.listener(|this, _, _, cx| this.toggle_play(cx))),
                )
                .child(
                    div()
                        .font_family("Menlo")
                        .text_xs()
                        .w(px(64.0))
                        .child(clock(position)),
                )
                .child(
                    div()
                        .id("take-bar")
                        .relative()
                        .flex_1()
                        .h(px(18.0))
                        .flex()
                        .items_center()
                        .on_mouse_down(MouseButton::Left, cx.listener(Self::seek))
                        .child(
                            div()
                                .w_full()
                                .h(px(6.0))
                                .rounded(px(3.0))
                                .bg(rgb(theme::RAISED))
                                .child(
                                    div()
                                        .h_full()
                                        .w(relative(share))
                                        .rounded(px(3.0))
                                        .bg(rgb(theme::ACCENT)),
                                ),
                        )
                        .child(
                            canvas(move |place, _, _| bar.set(place), |_, (), _, _| {})
                                .absolute()
                                .inset_0(),
                        ),
                ),
            caption(facts.join(", ")),
        ]
    }

    /// What is wrong, and whether it is an error.
    fn warning(&self) -> Option<(u32, String)> {
        if let Some(problem) = &self.problem {
            return Some((theme::PLAYHEAD, problem.text()));
        }
        let studio = self.recorder.studio.as_ref()?;
        if let Some(problem) = studio.problem() {
            return Some((theme::PLAYHEAD, problem));
        }
        let is_dead = studio.has_microphone() && self.meter.is_dead;
        is_dead.then(|| {
            let text = "Nothing comes from the microphone. Is it switched on?";
            (theme::WARNING, text.into())
        })
    }

    fn buttons(&self, cx: &mut Context<Self>) -> Div {
        let close = |id: &'static str, label: &'static str| {
            let button = Button::new(id).ghost().small().label(label);
            button.on_click(cx.listener(|_, _, _, cx| cx.emit(Closed)))
        };
        let buttons = div().flex().justify_end().gap_2();
        match &self.phase {
            Phase::SetUp => {
                let is_ready = self.recorder.studio.as_ref().is_some_and(|s| s.is_ready());
                buttons.child(close("cancel-recording", "Cancel")).child(
                    Button::new("start-recording")
                        .primary()
                        .small()
                        .label("Record")
                        .disabled(!is_ready)
                        .on_click(cx.listener(|this, _, _, cx| this.record(cx))),
                )
            }
            Phase::Recording(_) => buttons.child(
                Button::new("stop-recording")
                    .danger()
                    .small()
                    .label("Stop")
                    .on_click(cx.listener(|this, _, _, cx| this.stop(cx))),
            ),
            Phase::Finishing { .. } => buttons.child(
                Button::new("finishing")
                    .small()
                    .label("Finishing")
                    .loading(true),
            ),
            Phase::Review(review) => {
                let is_adding = review.adding.is_some();
                buttons
                    .child(close("discard-recording", "Discard").disabled(is_adding))
                    .child(
                        Button::new("record-again")
                            .outline()
                            .small()
                            .label("Record again")
                            .disabled(is_adding)
                            .on_click(cx.listener(|this, _, _, cx| this.again(cx))),
                    )
                    .child(
                        Button::new("add-recording")
                            .primary()
                            .small()
                            .label("Add to timeline")
                            .loading(is_adding)
                            .on_click(cx.listener(|this, _, _, cx| this.add(cx))),
                    )
            }
        }
    }
}

impl Render for RecordForm {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // The camera, the meter and the clock never stand still.
        window.request_animation_frame();
        main_queue::run_after_frame();
        if let Some(studio) = &self.recorder.studio {
            let level = studio.level();
            self.meter.hear(level.peak, level.is_dead);
        }
        if self.follow() {
            self.take_away();
        }
        let is_set_up = matches!(self.phase, Phase::SetUp);
        let rows = match &self.phase {
            Phase::SetUp => self.settings(cx),
            Phase::Recording(live) => self.recording(live, cx),
            Phase::Finishing { .. } => vec![],
            Phase::Review(review) => self.reviewing(review, cx),
        };
        let has_stage = match &self.phase {
            Phase::Review(review) => review.take.size.is_some(),
            _ => !self.choices.only_sound,
        };
        let room = window.viewport_size().height - px(390.0);
        let stage = has_stage.then(|| self.stage(room.clamp(px(120.0), px(360.0)), cx));
        let is_denied = match &self.problem {
            Some(Problem::NotAllowed(kind)) => Some(*kind),
            _ => None,
        };
        let buttons = self.buttons(cx);
        let mode = |id: &'static str, label: &'static str, only_sound: bool| {
            let button = Button::new(id).small().label(label);
            choice(button, self.choices.only_sound == only_sound).on_click(
                cx.listener(move |this, _, _, cx| this.choose(|c| c.only_sound = only_sound, cx)),
            )
        };
        let modes = is_set_up.then(|| {
            let modes = div().flex().gap_2();
            modes
                .child(mode("with-camera", "Camera and sound", false))
                .child(mode("only-sound", "Only sound", true))
        });
        dialog("Record", px(680.0), |panel| {
            panel
                .children(modes)
                .children(stage)
                .children(rows)
                .children(self.warning().map(|(color, text)| note(color, text)))
                .when_some(is_denied, |panel, kind| {
                    panel.child(
                        div().flex().child(
                            Button::new("open-privacy")
                                .outline()
                                .small()
                                .label("Open System Settings")
                                .on_click(move |_, _, cx| cx.open_url(privacy_page(kind))),
                        ),
                    )
                })
                .child(buttons)
        })
    }
}

/// Where people allow apps to use cameras and microphones.
fn privacy_page(kind: Kind) -> &'static str {
    match kind {
        Kind::Camera => "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera",
        Kind::Microphone => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        }
    }
}

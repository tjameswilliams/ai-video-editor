//! Plays a timeline: pictures for a window, and sound through the speakers.
//!
//! The sound that is heard sets the time, and pictures follow it. A new "run"
//! starts whenever playback has to begin again from somewhere: play, pause,
//! jump or edit. Anything still arriving for an older run is ignored.

mod decoders;
mod pictures;
mod sound;

use std::collections::{BTreeSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use ave_core::model::Timeline;
use ave_render::ScreenFrame;

use decoders::Locate;
use sound::Clock;

/// Finished frames kept ready to show.
const QUEUE: usize = 4;

/// Plays one timeline at a time. Close it by dropping it.
pub struct Player {
    shared: Arc<Shared>,
}

/// How playback is keeping up.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Stats {
    /// Frames handed to the window while playing.
    pub shown: u64,
    /// Frames left out because they were not ready in time.
    pub late: u64,
}

struct Shared {
    locate: Locate,
    /// Called when there is something new to see while the window is not
    /// asking for frames anyway.
    wake: Box<dyn Fn() + Send + Sync>,
    clock: Clock,
    has_speakers: bool,
    /// The run that should be heard, and the last one cleared to start. Copies
    /// of what is in `state`, for the sound callback.
    playing_run: AtomicU64,
    started_run: AtomicU64,
    state: Mutex<State>,
    changed: Condvar,
}

struct State {
    run: u64,
    playing: bool,
    /// Where this run began, or where the playhead stands.
    start: f64,
    timeline: Arc<Timeline>,
    /// Goes up with each new timeline.
    version: u64,
    size: (u32, u32),
    pictures_ready: bool,
    sound_ready: bool,
    waiting: VecDeque<Waiting>,
    shown: Option<ScreenFrame>,
    problems: BTreeSet<String>,
    /// Why nothing can be heard. Lasts until the speakers work again.
    sound_problem: Option<String>,
    stats: Stats,
    closing: bool,
}

struct Waiting {
    time: f64,
    picture: ScreenFrame,
    problems: BTreeSet<String>,
}

impl Player {
    /// `locate` turns a clip's file name into a path. `wake` is called from
    /// other threads when the window should look again.
    pub fn new(
        timeline: Arc<Timeline>,
        size: (u32, u32),
        locate: impl Fn(&str) -> PathBuf + Send + Sync + 'static,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self::start(timeline, size, Arc::new(locate), Box::new(wake), true)
    }

    /// Plays without using the speakers.
    pub fn new_silent(
        timeline: Arc<Timeline>,
        size: (u32, u32),
        locate: impl Fn(&str) -> PathBuf + Send + Sync + 'static,
        wake: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self::start(timeline, size, Arc::new(locate), Box::new(wake), false)
    }

    fn start(
        timeline: Arc<Timeline>,
        size: (u32, u32),
        locate: Locate,
        wake: Box<dyn Fn() + Send + Sync>,
        has_speakers: bool,
    ) -> Self {
        let shared = Arc::new(Shared {
            locate,
            wake,
            clock: Clock::default(),
            has_speakers,
            playing_run: AtomicU64::new(0),
            started_run: AtomicU64::new(0),
            state: Mutex::new(State {
                run: 1,
                playing: false,
                start: 0.0,
                timeline,
                version: 1,
                size: even(size),
                pictures_ready: false,
                sound_ready: false,
                waiting: VecDeque::new(),
                shown: None,
                problems: BTreeSet::new(),
                sound_problem: None,
                stats: Stats::default(),
                closing: false,
            }),
            changed: Condvar::new(),
        });
        let (for_pictures, for_sound) = (shared.clone(), shared.clone());
        let spawn = |name: &str, work: Box<dyn FnOnce() + Send>| {
            let thread = thread::Builder::new().name(name.into());
            thread.spawn(work).expect("starting a thread");
        };
        spawn("pictures", Box::new(move || pictures::run(&for_pictures)));
        spawn("sound", Box::new(move || sound::run(&for_sound)));
        Self { shared }
    }

    pub fn play(&self) {
        let mut state = self.shared.lock();
        if state.playing || state.timeline.duration() <= 0.0 {
            return;
        }
        // Playing from the end starts over.
        let at_end = state.start >= state.timeline.duration() - 1e-3;
        let from = if at_end { 0.0 } else { state.start };
        self.shared.begin(&mut state, from, true);
    }

    pub fn pause(&self) {
        let mut state = self.shared.lock();
        if state.playing {
            let at = self.shared.position_in(&state);
            self.shared.begin(&mut state, at, false);
        }
    }

    pub fn is_playing(&self) -> bool {
        self.shared.lock().playing
    }

    /// Moves the playhead. Playback carries on from there.
    pub fn seek(&self, time: f64) {
        let mut state = self.shared.lock();
        let time = time.clamp(0.0, state.timeline.duration());
        if time != state.start || state.playing {
            let playing = state.playing;
            self.shared.begin(&mut state, time, playing);
        }
    }

    /// Shows an edited timeline, keeping the playhead where it is.
    pub fn set_timeline(&self, timeline: Arc<Timeline>) {
        let mut state = self.shared.lock();
        let at = self.shared.position_in(&state).min(timeline.duration());
        let playing = state.playing && timeline.duration() > 0.0;
        state.timeline = timeline;
        state.version += 1;
        self.shared.begin(&mut state, at, playing);
    }

    /// The size to draw at, in pixels on the screen.
    pub fn set_size(&self, size: (u32, u32)) {
        let mut state = self.shared.lock();
        if state.size != even(size) {
            state.size = even(size);
            self.shared.changed.notify_all();
        }
    }

    /// The playhead, in seconds.
    pub fn position(&self) -> f64 {
        self.shared.position()
    }

    /// What the window should show now.
    pub fn frame(&self) -> Option<ScreenFrame> {
        let mut state = self.shared.lock();
        if state.playing {
            let now = self.shared.position_in(&state);
            let due = state.waiting.partition_point(|w| w.time <= now + 1e-6);
            if due > 0 {
                let newest = state.waiting.drain(..due).next_back();
                let newest = newest.expect("at least one is due");
                state.shown = Some(newest.picture);
                state.problems = newest.problems;
                state.stats.shown += 1;
                state.stats.late += due as u64 - 1;
                self.shared.changed.notify_all();
            }
        }
        state.shown.clone()
    }

    /// What is wrong with the picture or sound, for people to read.
    pub fn problems(&self) -> Vec<String> {
        let state = self.shared.lock();
        let sound = state.sound_problem.iter();
        sound.chain(&state.problems).cloned().collect()
    }

    pub fn stats(&self) -> Stats {
        self.shared.lock().stats
    }
}

impl Drop for Player {
    fn drop(&mut self) {
        let mut state = self.shared.lock();
        state.closing = true;
        self.shared.begin(&mut state, 0.0, false);
    }
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("a player thread panicked")
    }

    fn begin(&self, state: &mut State, start: f64, playing: bool) {
        state.run += 1;
        state.start = start;
        state.playing = playing;
        state.pictures_ready = false;
        state.sound_ready = false;
        state.waiting.clear();
        let run = if playing { state.run } else { 0 };
        self.playing_run.store(run, Ordering::Release);
        self.changed.notify_all();
    }

    fn position(&self) -> f64 {
        self.position_in(&self.lock())
    }

    fn position_in(&self, state: &State) -> f64 {
        if !state.playing {
            return state.start;
        }
        let now = self.clock.position(state.run).unwrap_or(state.start);
        now.clamp(state.start, state.timeline.duration().max(state.start))
    }

    /// Whether a run is the one playing now.
    fn is_current(&self, run: u64) -> bool {
        self.playing_run.load(Ordering::Acquire) == run
    }

    /// Whether enough was ready for a run to be heard and seen.
    fn has_started(&self, run: u64) -> bool {
        self.started_run.load(Ordering::Acquire) == run
    }

    fn pictures_ready(&self, run: u64) {
        self.ready(run, |state| state.pictures_ready = true);
    }

    fn sound_ready(&self, run: u64) {
        self.ready(run, |state| state.sound_ready = true);
    }

    fn ready(&self, run: u64, mark: impl Fn(&mut State)) {
        let mut state = self.lock();
        if state.run == run {
            mark(&mut state);
            if state.pictures_ready && state.sound_ready {
                self.started_run.store(run, Ordering::Release);
            }
        }
    }

    /// Adds something to tell the user about.
    fn report(&self, problem: String) {
        self.lock().problems.insert(problem);
        (self.wake)();
    }

    fn sound_problem(&self, problem: Option<String>) {
        let mut state = self.lock();
        if state.sound_problem != problem {
            state.sound_problem = problem;
            drop(state);
            (self.wake)();
        }
    }

    fn count_late(&self, frames: u64) {
        self.lock().stats.late += frames;
    }

    /// Replaces what is on screen while the playhead stands still.
    fn show(&self, run: u64, picture: ScreenFrame, problems: BTreeSet<String>) {
        let mut state = self.lock();
        // While dragging, a slightly old picture is better than none.
        if !state.playing {
            state.shown = Some(picture);
            if state.run == run {
                state.problems = problems;
            }
            drop(state);
            (self.wake)();
        }
    }

    fn queue(&self, run: u64, time: f64, picture: ScreenFrame, problems: BTreeSet<String>) {
        let mut state = self.lock();
        if state.run == run {
            state.waiting.push_back(Waiting {
                time,
                picture,
                problems,
            });
        }
    }

    /// Waits until another frame may be drawn, and gives the size to use.
    /// Nothing once the run is over.
    fn wait_for_space(&self, run: u64) -> Option<(u32, u32)> {
        let full = |s: &mut State| s.run == run && s.waiting.len() >= QUEUE;
        let state = self.changed.wait_while(self.lock(), full).unwrap();
        (state.run == run).then_some(state.size)
    }

    /// Waits for the playhead to reach the end, then stops it there.
    fn wait_for_end(&self, run: u64) {
        let mut state = self.lock();
        while state.run == run {
            let end = state.timeline.duration();
            let left = end - self.position_in(&state);
            if left <= 0.0 {
                self.begin(&mut state, end, false);
                drop(state);
                (self.wake)();
                return;
            }
            let pause = Duration::from_secs_f64(left.clamp(0.001, 0.1));
            state = self.changed.wait_timeout(state, pause).unwrap().0;
        }
    }

    /// Waits for something to draw that is not what was `done` last. Nothing
    /// when the player closes.
    fn next_picture_job(&self, done: Option<(u64, (u32, u32))>) -> Option<pictures::Job> {
        let idle = |s: &mut State| !s.closing && done == Some((s.run, s.size));
        let state = self.changed.wait_while(self.lock(), idle).unwrap();
        (!state.closing).then(|| pictures::Job {
            run: state.run,
            timeline: state.timeline.clone(),
            start: state.start,
            playing: state.playing,
            size: state.size,
        })
    }

    /// Waits for a run to play.
    fn next_sound_job(&self, last_run: u64, patience: Duration) -> Next {
        let idle = |s: &mut State| !s.closing && (!s.playing || s.run == last_run);
        let (state, waited) = self
            .changed
            .wait_timeout_while(self.lock(), patience, idle)
            .unwrap();
        if state.closing {
            Next::Close
        } else if !waited.timed_out() {
            Next::Play(sound::Job {
                run: state.run,
                version: state.version,
                timeline: state.timeline.clone(),
                start: state.start,
            })
        } else if state.playing {
            Next::Wait
        } else {
            Next::Rest
        }
    }
}

/// What the sound thread should do next.
enum Next {
    Play(sound::Job),
    /// The last of the sound is still playing.
    Wait,
    /// Nothing has played for a while.
    Rest,
    Close,
}

/// Video needs even sides.
fn even((width, height): (u32, u32)) -> (u32, u32) {
    ((width & !1).max(2), (height & !1).max(2))
}

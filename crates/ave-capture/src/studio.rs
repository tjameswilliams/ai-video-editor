//! A camera and a microphone that are on: what they see and hear, and
//! recordings of it.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ave_media::{RawFrame, Sample, VideoFrame};
use ave_render::ScreenFrame;

use crate::take::{self, Arrived, Plan, Take};
use crate::view::View;
use crate::{Equipment, Feed, Running, Wish};

/// Without any sound for this long, something is wrong: even a quiet room has
/// some noise.
const TOO_QUIET: Duration = Duration::from_secs(2);
/// Cameras need a moment to start.
const TOO_DARK: Duration = Duration::from_secs(6);
const STOPPED: Duration = Duration::from_secs(2);
/// Pictures that may wait to be written. More than this means the computer
/// cannot keep up, and leaving some out is better than running out of memory.
const WAITING: usize = 45;

/// How loud it is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Level {
    /// The loudest moment since the last look, from 0 to 1.
    pub peak: f32,
    /// Nothing at all arrives, as with a microphone that is switched off.
    pub is_dead: bool,
}

pub struct Studio {
    shared: Arc<Shared>,
    running: Box<dyn Running>,
    recording: Option<Recording>,
    has_camera: bool,
    has_microphone: bool,
    frame_rate: f64,
}

struct Recording {
    start: f64,
    writing: JoinHandle<Result<Take, ave_media::MediaError>>,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

struct State {
    picture: Option<Arc<VideoFrame>>,
    /// When the last picture arrived, or when it was switched on.
    seen: Instant,
    /// Pictures seen so far.
    pictures: u64,
    peak: f32,
    heard: Instant,
    /// The size to show the camera at.
    size: Option<(u32, u32)>,
    shown: Option<ScreenFrame>,
    /// Where pictures and sound go while recording.
    to_file: Option<Sender<Arrived>>,
    /// Pictures on their way there.
    waiting: Arc<AtomicUsize>,
    left_out: u64,
    problem: Option<String>,
    closing: bool,
}

impl Studio {
    /// Switches the equipment on.
    pub fn open(equipment: &dyn Equipment, wish: &Wish) -> Result<Self, String> {
        let now = Instant::now();
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                picture: None,
                seen: now,
                pictures: 0,
                peak: 0.0,
                heard: now,
                size: None,
                shown: None,
                to_file: None,
                waiting: Arc::default(),
                left_out: 0,
                problem: None,
                closing: false,
            }),
            changed: Condvar::new(),
        });
        let running = equipment.open(wish, shared.clone())?;
        if wish.camera.is_some() {
            let shared = shared.clone();
            let view = thread::Builder::new().name("camera view".into());
            view.spawn(move || shared.show_pictures())
                .map_err(|e| e.to_string())?;
        }
        Ok(Self {
            shared,
            running,
            recording: None,
            has_camera: wish.camera.is_some(),
            has_microphone: wish.microphone.is_some(),
            frame_rate: wish.frame_rate,
        })
    }

    /// The size to show the camera at, in pixels on the screen.
    pub fn set_view_size(&self, (width, height): (u32, u32)) {
        let size = Some(((width & !1).max(2), (height & !1).max(2)));
        let mut state = self.shared.lock();
        if state.size != size {
            state.size = size;
            self.shared.changed.notify_all();
        }
    }

    /// What the camera sees.
    pub fn view(&self) -> Option<ScreenFrame> {
        self.shared.lock().shown.clone()
    }

    /// The size of the recorded picture, once the camera gives any.
    pub fn size(&self) -> Option<(u32, u32)> {
        let state = self.shared.lock();
        state.picture.as_ref().map(|p| (p.width(), p.height()))
    }

    pub fn level(&self) -> Level {
        let mut state = self.shared.lock();
        Level {
            peak: std::mem::take(&mut state.peak),
            is_dead: state.heard.elapsed() > TOO_QUIET,
        }
    }

    pub fn has_camera(&self) -> bool {
        self.has_camera
    }

    pub fn has_microphone(&self) -> bool {
        self.has_microphone
    }

    /// Whether there is something to record.
    pub fn is_ready(&self) -> bool {
        !self.has_camera || self.shared.lock().picture.is_some()
    }

    /// What is wrong, for people to read.
    pub fn problem(&self) -> Option<String> {
        let state = self.shared.lock();
        let dark = state.seen.elapsed();
        if state.problem.is_some() {
            state.problem.clone()
        } else if self.has_camera && state.pictures == 0 && dark > TOO_DARK {
            Some("The camera gives no picture. Another app may be using it".into())
        } else if self.has_camera && state.pictures > 0 && dark > STOPPED {
            Some("The camera stopped giving pictures. Is it still connected?".into())
        } else if state.left_out > 0 {
            let some = "This Mac is too busy to record every picture";
            Some(format!("{some}: {} left out", state.left_out))
        } else {
            None
        }
    }

    /// Starts a recording. `path` is without an ending, which depends on what
    /// is recorded.
    pub fn record(&mut self, path: PathBuf) -> Result<(), String> {
        if self.recording.is_some() {
            return Ok(());
        }
        let mut state = self.shared.lock();
        let picture = state.picture.clone().filter(|_| self.has_camera);
        if self.has_camera && picture.is_none() {
            return Err("The camera gives no picture yet".into());
        }
        let start = self.running.now();
        let plan = Plan {
            path,
            frame_rate: self.frame_rate,
            has_sound: self.has_microphone,
            picture,
            start,
            waiting: state.waiting.clone(),
        };
        let (to_file, arrivals) = channel();
        let shared = self.shared.clone();
        let writer = thread::Builder::new().name("recording".into());
        let writing = writer.spawn(move || {
            let written = take::write(plan, &arrivals);
            if let Err(e) = &written {
                shared.lock().problem = Some(format!("The recording failed: {e}"));
            }
            written
        });
        let writing = writing.map_err(|e| e.to_string())?;
        state.to_file = Some(to_file);
        state.waiting.store(0, Ordering::Relaxed);
        state.left_out = 0;
        state.problem = None;
        drop(state);
        self.recording = Some(Recording { start, writing });
        Ok(())
    }

    /// How long the recording is so far, in seconds.
    pub fn elapsed(&self) -> Option<f64> {
        let recording = self.recording.as_ref()?;
        Some(self.running.now() - recording.start)
    }

    /// Ends the recording. What is returned waits for the file to be complete,
    /// which takes a moment.
    pub fn finish(&mut self) -> Option<impl FnOnce() -> Result<Take, String> + Send + use<>> {
        let recording = self.recording.take()?;
        let end = self.running.now().max(recording.start);
        let shared = self.shared.clone();
        if let Some(to_file) = &shared.lock().to_file {
            let _ = to_file.send(Arrived::End(end));
        }
        Some(move || {
            let written = recording.writing.join();
            shared.lock().to_file = None;
            match written {
                Ok(written) => written.map_err(|e| e.to_string()),
                Err(_) => Err("The recording failed".into()),
            }
        })
    }
}

impl Drop for Studio {
    fn drop(&mut self) {
        let mut state = self.shared.lock();
        // A recording that nobody asked to finish is deleted.
        state.to_file = None;
        state.closing = true;
        self.shared.changed.notify_all();
    }
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Draws each new picture for the window, until the studio closes.
    fn show_pictures(&self) {
        let mut view = View::default();
        let mut done = None;
        loop {
            let idle = |s: &mut State| {
                let next = (s.pictures, s.size);
                !s.closing && (s.picture.is_none() || s.size.is_none() || done == Some(next))
            };
            let state = self.changed.wait_while(self.lock(), idle);
            let state = state.unwrap_or_else(PoisonError::into_inner);
            let (Some(picture), Some(size), false) =
                (state.picture.clone(), state.size, state.closing)
            else {
                return;
            };
            done = Some((state.pictures, state.size));
            drop(state);
            let drawn = view.draw(&picture, size);
            let mut state = self.lock();
            match drawn {
                Ok(shown) => state.shown = Some(shown),
                Err(e) => state.problem = Some(e.to_string()),
            }
        }
    }
}

impl State {
    /// Sends a picture to the file, if there is one.
    fn keep(&mut self, time: f64, picture: Arc<VideoFrame>) {
        let Some(to_file) = &self.to_file else { return };
        if self.waiting.load(Ordering::Relaxed) >= WAITING {
            self.left_out += 1;
        } else if to_file.send(Arrived::Picture(time, picture)).is_ok() {
            self.waiting.fetch_add(1, Ordering::Relaxed);
        }
    }
}

impl Feed for Shared {
    fn picture(&self, time: f64, picture: RawFrame) {
        let picture = Arc::new(VideoFrame::new(picture));
        let mut state = self.lock();
        state.picture = Some(picture.clone());
        state.pictures += 1;
        state.seen = Instant::now();
        state.keep(time, picture);
        drop(state);
        self.changed.notify_all();
    }

    fn sound(&self, time: f64, samples: &[Sample]) {
        let peak = samples.iter().flatten().fold(0.0f32, |p, s| p.max(s.abs()));
        let mut state = self.lock();
        state.peak = state.peak.max(peak);
        if peak > 0.0 {
            state.heard = Instant::now();
        }
        if let Some(to_file) = &state.to_file {
            let _ = to_file.send(Arrived::Sound(time, samples.to_vec()));
        }
    }
}

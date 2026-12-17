//! A camera and a microphone that are not there, for tests and scripts. At the
//! start of every second there is a flash and a beep.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ave_core::model::Rotation;
use ave_media::{CameraPicture, SAMPLE_RATE, Sample, upright};

use crate::{Device, Equipment, Feed, Kind, Running, Wish};

/// How long the flash and the beep take, in seconds.
pub const FLASH: f64 = 0.2;

pub struct Pretend {
    pub cameras: Mutex<Vec<Device>>,
    pub microphones: Mutex<Vec<Device>>,
    /// Whether the system lets the app use them.
    pub is_allowed: AtomicBool,
    /// Whether the microphone is switched on.
    pub is_heard: AtomicBool,
    /// What was asked for, one after the other.
    pub wishes: Mutex<Vec<Wish>>,
    /// How many are switched on now.
    pub running: Arc<()>,
}

impl Default for Pretend {
    fn default() -> Self {
        let device = |name: &str, sizes: &[(u32, u32)]| Device {
            id: name.to_lowercase().replace(' ', "-"),
            name: name.into(),
            sizes: sizes.to_vec(),
        };
        Self {
            cameras: Mutex::new(vec![
                device("Pretend Camera", &[(3840, 2160), (640, 360), (360, 640)]),
                device("Other Camera", &[(320, 240)]),
            ]),
            microphones: Mutex::new(vec![
                device("Pretend Microphone", &[]),
                device("Other Microphone", &[]),
            ]),
            is_allowed: AtomicBool::new(true),
            is_heard: AtomicBool::new(true),
            wishes: Mutex::default(),
            running: Arc::default(),
        }
    }
}

impl Equipment for Pretend {
    fn devices(&self, kind: Kind) -> Vec<Device> {
        let devices = match kind {
            Kind::Camera => &self.cameras,
            Kind::Microphone => &self.microphones,
        };
        let devices = devices.lock().unwrap_or_else(PoisonError::into_inner);
        devices.clone()
    }

    fn may_use(&self, _: Kind) -> bool {
        self.is_allowed.load(Ordering::Relaxed)
    }

    fn open(&self, wish: &Wish, feed: Arc<dyn Feed>) -> Result<Box<dyn Running>, String> {
        let is_there = |kind, id: &String| self.devices(kind).iter().any(|d| d.id == *id);
        let camera = wish.camera.as_ref().map(|(id, _)| id);
        let microphone = wish.microphone.as_ref();
        if camera.is_some_and(|id| !is_there(Kind::Camera, id))
            || microphone.is_some_and(|id| !is_there(Kind::Microphone, id))
        {
            return Err("It is not connected any more. Choose another one".into());
        }
        let mut wishes = self.wishes.lock().unwrap_or_else(PoisonError::into_inner);
        wishes.push(wish.clone());
        let stop = Arc::new(AtomicBool::new(false));
        let start = Instant::now();
        let mut threads = vec![];
        if let Some((_, size)) = wish.camera {
            let (feed, stop) = (feed.clone(), stop.clone());
            let (turn, rate) = (wish.turn, wish.frame_rate);
            threads.push(thread::spawn(move || {
                let mut count = 0;
                while !stop.load(Ordering::Relaxed) {
                    // Real cameras are not exactly on time either.
                    let late = f64::from(count * 7 % 5) * 0.002;
                    let time = f64::from(count) / rate + late;
                    wait_until(start, time);
                    feed.picture(time, picture(size, time, turn));
                    count += 1;
                }
            }));
        }
        if wish.microphone.is_some() {
            let is_heard = self.is_heard.load(Ordering::Relaxed);
            let stop = stop.clone();
            threads.push(thread::spawn(move || {
                const BLOCK: usize = 512;
                let mut first = 0;
                while !stop.load(Ordering::Relaxed) {
                    let time = |sample: usize| sample as f64 / f64::from(SAMPLE_RATE);
                    let block: Vec<Sample> = (first..first + BLOCK)
                        .map(|i| if is_heard { sound(time(i)) } else { [0.0; 2] })
                        .collect();
                    // Sound is only there once all of it was heard.
                    wait_until(start, time(first + BLOCK));
                    feed.sound(time(first), &block);
                    first += BLOCK;
                }
            }));
        }
        Ok(Box::new(On {
            start,
            stop,
            threads,
            _running: self.running.clone(),
        }))
    }
}

struct On {
    start: Instant,
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
    _running: Arc<()>,
}

impl Running for On {
    fn now(&self) -> f64 {
        self.start.elapsed().as_secs_f64()
    }
}

impl Drop for On {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

fn wait_until(start: Instant, time: f64) {
    let at = start + Duration::from_secs_f64(time);
    thread::sleep(at.saturating_duration_since(Instant::now()));
}

pub(crate) fn is_flash(time: f64) -> bool {
    time.rem_euclid(1.0) < FLASH
}

fn sound(time: f64) -> Sample {
    let loud = if is_flash(time) { 0.5 } else { 0.002 };
    [(time * 440.0 * std::f64::consts::TAU).sin() as f32 * loud; 2]
}

/// Dark with a bar that moves across once a second, and bright at the top left
/// so that it shows which way is up.
fn picture((width, height): (u32, u32), time: f64, turn: Rotation) -> ave_media::RawFrame {
    let (width, height) = (width as usize, height as usize);
    let base = if is_flash(time) { 220 } else { 60 };
    let mut luma = vec![base; width * height];
    let bar = (time.rem_euclid(1.0) * width as f64) as usize;
    for row in luma.chunks_mut(width) {
        row[bar..width.min(bar + width / 20 + 1)].fill(140);
    }
    for row in luma.chunks_mut(width).take(height / 5) {
        row[..width / 5].fill(235);
    }
    let mut chroma = vec![0; width * height / 2];
    for pair in chroma.as_chunks_mut::<2>().0 {
        *pair = [150, 110];
    }
    let picture = CameraPicture {
        size: (width as u32, height as u32),
        luma: (&luma, width),
        chroma: (&chroma, width),
        bt601: false,
    };
    upright(&picture, turn)
}

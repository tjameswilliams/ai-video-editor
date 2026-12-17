//! Plays the mix through the speakers, and keeps time by what is heard.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use ave_media::{Mixer, RateChanger, SAMPLE_RATE, Sample};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rtrb::{Consumer, Producer, RingBuffer};

use crate::{Next, Shared};

/// 5 ms at 48 kHz.
const BLOCK: usize = 240;
/// Blocks mixed ahead: 300 ms, enough to ride out a busy moment.
const AHEAD: usize = 60;
/// Blocks needed before playing starts.
const READY: usize = 16;
/// The speakers are let go when nothing has played for this long.
const IDLE: Duration = Duration::from_secs(5);

/// Sound at the rate the speakers use.
struct Block {
    run: u64,
    /// Timeline position of the first sample, in seconds.
    position: f64,
    samples: [Sample; BLOCK],
}

/// Where playback was at a known moment. Between updates, time runs on.
#[derive(Default)]
pub struct Clock {
    anchor: Mutex<Option<Anchor>>,
}

#[derive(Clone, Copy)]
struct Anchor {
    run: u64,
    position: f64,
    at: Instant,
}

impl Clock {
    pub fn set(&self, run: u64, position: f64, at: Instant) {
        // The sound callback must never wait. Missing an update is harmless.
        if let Ok(mut anchor) = self.anchor.try_lock() {
            *anchor = Some(Anchor { run, position, at });
        }
    }

    /// The position now, or nothing if this run has not started yet.
    pub fn position(&self, run: u64) -> Option<f64> {
        let anchor = (*self.anchor.lock().unwrap()).filter(|a| a.run == run)?;
        let now = Instant::now();
        let since = match now.checked_duration_since(anchor.at) {
            Some(since) => since.as_secs_f64(),
            // Handed over, but not heard yet.
            None => -(anchor.at - now).as_secs_f64(),
        };
        Some(anchor.position + since)
    }
}

struct Speakers {
    stream: cpal::Stream,
    blocks: Producer<Block>,
    broken: Arc<AtomicBool>,
    /// Samples a second. This is whatever the speakers are set to, as changing
    /// it fails for some, such as wireless headphones.
    rate: u32,
}

/// Runs until the player closes.
pub fn run(shared: &Arc<Shared>) {
    if shared.has_speakers {
        // Finding the device is slow only the first time, so get that over with.
        let _ = cpal::default_host().default_output_device();
    }
    let mut mixer: Option<(u64, Mixer)> = None;
    let mut speakers: Option<Speakers> = None;
    let mut last_run = 0;
    loop {
        let job = match shared.next_sound_job(last_run, IDLE) {
            Next::Play(job) => job,
            Next::Wait => continue,
            Next::Rest => {
                speakers = None;
                continue;
            }
            Next::Close => return,
        };
        last_run = job.run;
        if mixer.as_ref().is_none_or(|(v, _)| *v != job.version) {
            let locate = shared.locate.clone();
            mixer = Some((job.version, Mixer::new(&job.timeline, |f| locate(f))));
        }
        let (_, mixer) = mixer.as_mut().expect("just made");
        if speakers
            .as_ref()
            .is_none_or(|s| s.broken.load(Ordering::Relaxed))
        {
            speakers = open_speakers(shared);
        }
        match &mut speakers {
            Some(speakers) => feed(shared, &job, mixer, speakers),
            // No sound on this computer: keep time without it.
            None => keep_time(shared, &job),
        }
    }
}

fn keep_time(shared: &Shared, job: &Job) {
    shared.sound_ready(job.run);
    while shared.is_current(job.run) && !shared.has_started(job.run) {
        thread::sleep(Duration::from_millis(1));
    }
    shared.clock.set(job.run, job.start, Instant::now());
}

pub struct Job {
    pub run: u64,
    pub version: u64,
    pub timeline: Arc<ave_core::model::Timeline>,
    pub start: f64,
}

fn feed(shared: &Shared, job: &Job, mixer: &mut Mixer, speakers: &mut Speakers) {
    let rate = f64::from(SAMPLE_RATE);
    let mut position = (job.start * rate).round() as i64;
    let start = position as f64 / rate;
    let end = (job.timeline.duration() * rate).ceil() as i64;
    // A new one for each run, so that nothing of the last one comes out.
    let mut changer = None;
    if speakers.rate != SAMPLE_RATE {
        match RateChanger::new(speakers.rate) {
            Ok(made) => changer = Some(made),
            Err(e) => {
                shared.report(e.to_string());
                return keep_time(shared, job);
            }
        }
    }
    let mut mixed = [[0.0; 2]; BLOCK];
    // Mixed and at the speakers' rate, but not in a block yet.
    let mut waiting: Vec<Sample> = Vec::with_capacity(BLOCK * 4);
    let mut handed = 0;
    let mut made = 0;
    while shared.is_current(job.run) {
        let finished = position >= end && waiting.is_empty();
        if finished || made == READY {
            shared.sound_ready(job.run);
        }
        if finished {
            return;
        }
        if speakers.broken.load(Ordering::Relaxed) {
            // The picture goes on without sound until the next start.
            let now = shared.clock.position(job.run).unwrap_or(job.start);
            shared.clock.set(job.run, now, Instant::now());
            return;
        }
        if speakers.blocks.is_full() {
            thread::sleep(Duration::from_millis(5));
            continue;
        }
        while waiting.len() < BLOCK && position < end {
            if let Err(e) = mixer.mix(position, &mut mixed) {
                shared.report(e.to_string());
                mixed.fill([0.0; 2]);
            }
            position += BLOCK as i64;
            let changed = match &mut changer {
                None => {
                    waiting.extend_from_slice(&mixed);
                    Ok(())
                }
                Some(changer) if position < end => changer.change(&mixed, &mut waiting),
                Some(changer) => changer
                    .change(&mixed, &mut waiting)
                    .and_then(|()| changer.finish(&mut waiting)),
            };
            if let Err(e) = changed {
                shared.report(e.to_string());
            }
        }
        let mut block = Block {
            run: job.run,
            position: start + handed as f64 / f64::from(speakers.rate),
            samples: [[0.0; 2]; BLOCK],
        };
        let count = waiting.len().min(BLOCK);
        block.samples[..count].copy_from_slice(&waiting[..count]);
        waiting.drain(..count);
        let _ = speakers.blocks.push(block);
        handed += BLOCK;
        made += 1;
    }
}

fn open_speakers(shared: &Arc<Shared>) -> Option<Speakers> {
    if !shared.has_speakers {
        return None;
    }
    let device = cpal::default_host().default_output_device()?;
    match start_speakers(shared, &device) {
        Ok(speakers) => {
            shared.sound_problem(None);
            Some(speakers)
        }
        Err(e) => {
            shared.sound_problem(Some(format!("No sound: {e}")));
            None
        }
    }
}

fn start_speakers(shared: &Arc<Shared>, device: &cpal::Device) -> Result<Speakers, cpal::Error> {
    // As the speakers are set now. Asking for another rate makes the system
    // switch them over, which can take long or fail.
    let usual = device.default_output_config()?;
    let config = cpal::StreamConfig {
        channels: usual.channels(),
        sample_rate: usual.sample_rate(),
        buffer_size: cpal::BufferSize::Default,
    };
    let (blocks, incoming) = RingBuffer::new(AHEAD);
    let broken = Arc::new(AtomicBool::new(false));
    let mut output = Output {
        shared: shared.clone(),
        blocks: incoming,
        current: None,
        used: 0,
        rate: f64::from(config.sample_rate),
        channels: usize::from(config.channels),
    };
    let stream = device.build_output_stream(
        config,
        move |out: &mut [f32], info: &cpal::OutputCallbackInfo| {
            let times = info.timestamp();
            let delay = times
                .playback
                .checked_duration_since(times.callback)
                .unwrap_or_default();
            output.fill(out, Instant::now() + delay);
        },
        {
            let broken = broken.clone();
            move |error: cpal::Error| {
                // The stream follows the default device by itself.
                if error.kind() != cpal::ErrorKind::DeviceChanged {
                    broken.store(true, Ordering::Relaxed);
                }
            }
        },
        None,
    )?;
    stream.play()?;
    Ok(Speakers {
        stream,
        blocks,
        broken,
        rate: config.sample_rate,
    })
}

impl Drop for Speakers {
    fn drop(&mut self) {
        let _ = self.stream.pause();
    }
}

/// The part that runs inside the sound system, which must never wait.
struct Output {
    shared: Arc<Shared>,
    blocks: Consumer<Block>,
    current: Option<Block>,
    used: usize,
    rate: f64,
    channels: usize,
}

impl Output {
    fn fill(&mut self, out: &mut [f32], heard_at: Instant) {
        out.fill(0.0);
        let mut anchored = false;
        let mut written = 0;
        let frames = out.len() / self.channels;
        while written < frames {
            let Some(block) = &self.current else {
                let Ok(next) = self.blocks.peek() else { return };
                if self.shared.is_current(next.run) && !self.shared.has_started(next.run) {
                    return;
                }
                self.current = self.blocks.pop().ok();
                self.used = 0;
                continue;
            };
            let playing = self.shared.is_current(block.run);
            if !playing && self.used == 0 {
                self.current = None;
                continue;
            }
            if playing && !anchored {
                anchored = true;
                let position = block.position + self.used as f64 / self.rate;
                let at = heard_at + Duration::from_secs_f64(written as f64 / self.rate);
                self.shared.clock.set(block.run, position, at);
            }
            let left = BLOCK - self.used;
            let count = left.min(frames - written);
            for i in 0..count {
                // Stopping mid-block fades over the rest of it, to avoid a click.
                let gain = if playing {
                    1.0
                } else {
                    (left - i) as f32 / left as f32
                };
                let [l, r] = block.samples[self.used + i].map(|s| (s * gain).clamp(-1.0, 1.0));
                let at = (written + i) * self.channels;
                match &mut out[at..at + self.channels] {
                    [mono] => *mono = (l + r) / 2.0,
                    // Any others, such as for surround, stay silent.
                    [left, right, ..] => (*left, *right) = (l, r),
                    [] => {}
                }
            }
            written += count;
            self.used += count;
            if self.used == BLOCK {
                self.current = None;
            }
        }
    }
}

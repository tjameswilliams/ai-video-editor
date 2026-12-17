//! Adds up the sound of every clip on a timeline.

use std::path::PathBuf;

use ave_core::model::{Clip, Timeline};

use crate::error::{MediaError, Result};
use crate::sound::{SAMPLE_RATE, Sample, SoundReader};
use crate::stretch::ClipSound;

/// Mixes any stretch of a timeline. Fastest when asked for in order.
pub struct Mixer {
    clips: Vec<MixClip>,
    buffer: Vec<Sample>,
}

struct MixClip {
    clip: Clip,
    track_volume: f64,
    path: PathBuf,
    /// Timeline position in samples.
    start: i64,
    length: i64,
    has_fades: bool,
    state: State,
}

enum State {
    Closed,
    Open(Box<ClipSound>),
    /// The file has no sound.
    Silent,
}

impl Mixer {
    /// `locate` turns a clip's file name into a path.
    pub fn new(timeline: &Timeline, locate: impl Fn(&str) -> PathBuf) -> Self {
        let samples = |seconds: f64| (seconds * f64::from(SAMPLE_RATE)).round() as i64;
        let mut clips = Vec::new();
        for track in timeline.audible_tracks().filter(|t| t.visible) {
            for clip in &track.clips {
                let heard = !clip.audio_muted && clip.freeze_at.is_none();
                if !heard || clip.volume * track.volume <= 0.0 {
                    continue;
                }
                clips.push(MixClip {
                    track_volume: track.volume,
                    path: locate(&clip.file),
                    start: samples(clip.start),
                    length: samples(clip.duration()),
                    has_fades: clip.fade_in > 0.0 || clip.fade_out > 0.0,
                    state: State::Closed,
                    clip: clip.clone(),
                });
            }
        }
        Self {
            clips,
            buffer: vec![],
        }
    }

    /// Whether anything could be heard.
    pub fn is_empty(&self) -> bool {
        self.clips.is_empty()
    }

    /// Fills `out` with the mix from `position` samples into the timeline.
    pub fn mix(&mut self, position: i64, out: &mut [Sample]) -> Result<()> {
        out.fill([0.0; 2]);
        let end = position + out.len() as i64;
        for clip in &mut self.clips {
            let from = position.max(clip.start);
            let to = end.min(clip.start + clip.length);
            if from >= to {
                // Files stay open only while their clip plays.
                if matches!(clip.state, State::Open(_)) {
                    clip.state = State::Closed;
                }
                continue;
            }
            let range = (from - position) as usize..(to - position) as usize;
            clip.add_to(from - clip.start, &mut out[range], &mut self.buffer)?;
        }
        Ok(())
    }
}

impl MixClip {
    fn add_to(&mut self, local: i64, out: &mut [Sample], buffer: &mut Vec<Sample>) -> Result<()> {
        if matches!(self.state, State::Closed) {
            self.state = match SoundReader::open(&self.path) {
                Ok(reader) => State::Open(Box::new(ClipSound::new(reader, &self.clip))),
                Err(MediaError::NoAudio(_)) => State::Silent,
                Err(e) => return Err(e),
            };
        }
        let State::Open(sound) = &mut self.state else {
            return Ok(());
        };
        buffer.resize(out.len(), [0.0; 2]);
        sound.read(local, buffer)?;
        let steady = (self.clip.volume * self.track_volume) as f32;
        for (i, (o, s)) in out.iter_mut().zip(buffer).enumerate() {
            let gain = if self.has_fades {
                let seconds = (local + i as i64) as f64 / f64::from(SAMPLE_RATE);
                (self.clip.gain_at(seconds) * self.track_volume) as f32
            } else {
                steady
            };
            o[0] += s[0] * gain;
            o[1] += s[1] * gain;
        }
        Ok(())
    }
}

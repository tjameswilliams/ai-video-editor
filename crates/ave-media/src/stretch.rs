//! A clip's sound at its playing speed, with or without keeping the pitch.

use std::f64::consts::PI;

use ave_core::model::Clip;
use ave_core::time::SpeedProfile;

use crate::error::Result;
use crate::sound::{SAMPLE_RATE, Sample, SoundReader};

const RATE: f64 = SAMPLE_RATE as f64;

/// Half a window of the pitch-keeping stretch, about 21 ms.
const HOP: usize = 1024;
/// How far a window may slide to line up with the one before it.
const REACH: i64 = 512;

/// Produces a clip's sound by position from the clip's start. Volume and fades
/// are left to the mixer.
pub struct ClipSound {
    reader: SoundReader,
    profile: SpeedProfile,
    /// The part of the file that plays, in samples.
    from: i64,
    to: i64,
    mode: Mode,
}

enum Mode {
    /// Normal speed: samples are copied.
    Copy,
    /// Faster or slower like a tape, changing the pitch.
    Tape,
    Stretch(Stretch),
}

/// Overlap-add stretching: short windows are taken from the source at the
/// playing speed, each nudged to continue smoothly from the last.
#[derive(Default)]
struct Stretch {
    /// Which stretch of output `ready` holds, in hops.
    hop: Option<i64>,
    /// Source position of the window centered on the end of that stretch.
    position: i64,
    ready: Vec<Sample>,
}

impl ClipSound {
    pub fn new(reader: SoundReader, clip: &Clip) -> Self {
        let profile = clip.speed_profile();
        let mode = if clip.speed == 1.0 {
            Mode::Copy
        } else if clip.preserve_pitch {
            Mode::Stretch(Stretch::default())
        } else {
            Mode::Tape
        };
        Self {
            reader,
            profile,
            from: (clip.trim_start * RATE).round() as i64,
            to: (clip.trim_end * RATE).round() as i64,
            mode,
        }
    }

    /// Fills `out` with sound from `position` samples into the clip.
    pub fn read(&mut self, position: i64, out: &mut [Sample]) -> Result<()> {
        let mut source = Source {
            reader: &mut self.reader,
            from: self.from,
            to: self.to,
        };
        match &mut self.mode {
            Mode::Copy => source.read(position, out),
            Mode::Tape => read_tape(&mut source, &self.profile, position, out),
            Mode::Stretch(stretch) => stretch.read(&mut source, &self.profile, position, out),
        }
    }
}

/// The trimmed part of a file, silent on both sides.
struct Source<'a> {
    reader: &'a mut SoundReader,
    from: i64,
    to: i64,
}

impl Source<'_> {
    fn read(&mut self, position: i64, out: &mut [Sample]) -> Result<()> {
        let length = self.to - self.from;
        let before = (-position).clamp(0, out.len() as i64) as usize;
        let after = (length - position).clamp(before as i64, out.len() as i64) as usize;
        out[..before].fill([0.0; 2]);
        out[after..].fill([0.0; 2]);
        if before == after {
            return Ok(());
        }
        self.reader.read(
            self.from + position + before as i64,
            &mut out[before..after],
        )
    }
}

impl Stretch {
    fn read(
        &mut self,
        source: &mut Source,
        profile: &SpeedProfile,
        position: i64,
        out: &mut [Sample],
    ) -> Result<()> {
        let mut filled = 0;
        while filled < out.len() {
            let at = position + filled as i64;
            let hop = at.div_euclid(HOP as i64);
            if self.hop != Some(hop) {
                self.make(source, profile, hop)?;
            }
            let offset = at.rem_euclid(HOP as i64) as usize;
            let count = (HOP - offset).min(out.len() - filled);
            out[filled..filled + count].copy_from_slice(&self.ready[offset..offset + count]);
            filled += count;
        }
        Ok(())
    }

    /// Blends the windows centered on both ends of one hop of output.
    fn make(&mut self, source: &mut Source, profile: &SpeedProfile, hop: i64) -> Result<()> {
        let nominal =
            |hop: i64| (profile.to_source((hop * HOP as i64) as f64 / RATE) * RATE).round() as i64;
        let follows_on = hop > 0 && self.hop == Some(hop - 1);
        let first = if follows_on {
            self.position
        } else {
            nominal(hop)
        };

        // What comes next in the source after the first window is what the
        // second one should sound like.
        let mut ending = vec![[0.0; 2]; HOP];
        source.read(first, &mut ending)?;
        let target = nominal(hop + 1);
        let natural = first + HOP as i64;
        let second = if target == natural {
            natural
        } else {
            let mut area = vec![[0.0; 2]; HOP + 2 * REACH as usize];
            let area_start = target - HOP as i64 - REACH;
            source.read(area_start, &mut area)?;
            area_start + best_match(&ending, &area) as i64 + HOP as i64
        };
        let mut starting = vec![[0.0; 2]; HOP];
        source.read(second - HOP as i64, &mut starting)?;

        self.ready.clear();
        self.ready
            .extend(ending.iter().zip(&starting).enumerate().map(|(i, (a, b))| {
                let k = (0.5 - 0.5 * (PI * (i as f64 + 0.5) / HOP as f64).cos()) as f32;
                [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]
            }));
        self.hop = Some(hop);
        self.position = second;
        Ok(())
    }
}

/// Where in `area` the sound is most like `wanted`.
fn best_match(wanted: &[Sample], area: &[Sample]) -> usize {
    let mono = |s: &[Sample]| s.iter().map(|s| s[0] + s[1]).collect::<Vec<f32>>();
    let (wanted, area) = (mono(wanted), mono(area));
    let last = area.len() - wanted.len();
    let middle = last / 2;
    let score = |at: usize| {
        let candidate = &area[at..at + wanted.len()];
        let likeness = dot(&wanted, candidate);
        likeness / (dot(candidate, candidate) + 1e-6).sqrt()
    };
    // Ties, such as silence, stay in the middle.
    let best_of = |places: &mut dyn Iterator<Item = usize>, start: usize| {
        let mut best = (score(start), start);
        for place in places {
            let s = score(place);
            if s > best.0 {
                best = (s, place);
            }
        }
        best.1
    };
    let rough = best_of(&mut (0..=last).step_by(4), middle);
    best_of(
        &mut (rough.saturating_sub(3)..=(rough + 3).min(last)),
        rough,
    )
}

/// Adds in eight lanes so the compiler can use vector instructions.
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0.0f32; 8];
    for (a, b) in a.as_chunks::<8>().0.iter().zip(b.as_chunks::<8>().0) {
        for i in 0..8 {
            lanes[i] += a[i] * b[i];
        }
    }
    lanes.iter().sum()
}

/// Zero crossings of the filter on each side at normal speed.
const CROSSINGS: f64 = 16.0;

/// Reads between samples with a windowed sinc filter, which narrows when
/// playing fast so that high notes do not fold back as noise.
fn read_tape(
    source: &mut Source,
    profile: &SpeedProfile,
    position: i64,
    out: &mut [Sample],
) -> Result<()> {
    let place = |i: usize| profile.to_source((position + i as i64) as f64 / RATE) * RATE;
    let Some(last) = out.len().checked_sub(1) else {
        return Ok(());
    };
    let widest = |i: usize| {
        profile
            .speed_at((position + i as i64) as f64 / RATE)
            .max(1.0)
    };
    let margin = (CROSSINGS * widest(0).max(widest(last / 2)).max(widest(last))).ceil() as i64 + 2;
    let start = place(0).floor() as i64 - margin;
    let end = place(last).ceil() as i64 + margin;
    let mut samples = vec![[0.0; 2]; (end - start) as usize];
    source.read(start, &mut samples)?;

    let duration = (profile.output_duration() * RATE).round() as i64;
    for (i, o) in out.iter_mut().enumerate() {
        *o = [0.0; 2];
        if !(0..duration).contains(&(position + i as i64)) {
            continue;
        }
        let at = place(i) - start as f64;
        let stretch = widest(i);
        let reach = CROSSINGS * stretch;
        let from = (at - reach).ceil().max(0.0) as usize;
        let to = ((at + reach).floor() as usize).min(samples.len() - 1);
        let (mut sum, mut total) = ([0.0f64; 2], 0.0);
        for (n, s) in samples[from..=to].iter().enumerate() {
            let x = ((from + n) as f64 - at) / stretch;
            let weight = sinc(x) * (0.5 + 0.5 * (PI * x / CROSSINGS).cos());
            sum[0] += f64::from(s[0]) * weight;
            sum[1] += f64::from(s[1]) * weight;
            total += weight;
        }
        *o = [(sum[0] / total) as f32, (sum[1] / total) as f32];
    }
    Ok(())
}

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-9 {
        1.0
    } else {
        (PI * x).sin() / (PI * x)
    }
}

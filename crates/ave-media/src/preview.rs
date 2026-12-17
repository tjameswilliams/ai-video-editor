//! Small impressions of a whole file, for showing it on a timeline: how loud it
//! is over time, and a row of stills.

use std::path::Path;

use ave_core::model::Rotation;
use ffmpeg::format::Pixel;
use ffmpeg::software::scaling;

use crate::error::{During, MediaError, Result};
use crate::sound::{SAMPLE_RATE, SoundReader};
use crate::video::{FrameReader, VideoFrame, keep_colors};
use crate::{RawFrame, probe};

pub const PEAKS_PER_SECOND: u32 = 100;
/// Stills are this many pixels high.
pub const STILL_HEIGHT: u32 = 96;
const MOST_STILLS: f64 = 300.0;
/// Seconds between stills, where the file is short enough for that.
const CLOSEST: f64 = 0.5;
/// In files longer than this a still may be a few seconds early, because only
/// some frames can be read without reading all the ones before them.
const LONG: f64 = 120.0;
const EARLY: f64 = 4.0;

/// The loudest moment in every hundredth of a second, where 255 is full volume.
/// Empty without any sound. `None` if `go_on` ended it.
pub fn peaks(path: &Path, go_on: impl Fn() -> bool) -> Result<Option<Vec<u8>>> {
    let mut reader = match SoundReader::open(path) {
        Err(MediaError::NoAudio(_)) => return Ok(Some(vec![])),
        reader => reader?,
    };
    let step = (SAMPLE_RATE / PEAKS_PER_SECOND) as usize;
    let mut block = vec![[0.0; 2]; step * PEAKS_PER_SECOND as usize];
    let mut peaks = vec![];
    for position in (0..).step_by(block.len()) {
        if !go_on() {
            return Ok(None);
        }
        reader.read(position, &mut block)?;
        let end = reader.known_end();
        let length = end.map_or(block.len() as i64, |end| end - position);
        let length = length.clamp(0, block.len() as i64) as usize;
        peaks.extend(block[..length].chunks(step).map(|part| {
            let loudest = part.iter().flatten().fold(0f32, |a, s| a.max(s.abs()));
            (loudest * 255.0).round().min(255.0) as u8
        }));
        if length < block.len() {
            break;
        }
    }
    Ok(Some(peaks))
}

/// What counts as silence.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Quiet {
    /// Anything below this is silent, in decibels from full volume.
    pub below: f64,
    /// The shortest silence, in seconds.
    pub least: f64,
}

impl Default for Quiet {
    fn default() -> Self {
        Self {
            below: -30.0,
            least: 0.5,
        }
    }
}

/// The silences in a part of a file, in seconds from the start of the file.
/// They can reach outside the part. `None` if `go_on` ended it.
pub fn silences(
    path: &Path,
    (from, to): (f64, f64),
    quiet: Quiet,
    go_on: impl Fn() -> bool,
) -> Result<Option<Vec<(f64, f64)>>> {
    let mut reader = SoundReader::open(path)?;
    let rate = f64::from(SAMPLE_RATE);
    let limit = 10f64.powf(quiet.below / 20.0) as f32;
    // Far enough around the part to know how long the silences at its edges are.
    let first = ((from - quiet.least).max(0.0) * rate) as i64;
    let last = ((to + quiet.least) * rate).ceil() as i64;
    let mut block = vec![[0.0; 2]; SAMPLE_RATE as usize];
    let mut silences = vec![];
    // Where the silence began that has not ended yet.
    let mut began = Some(first);
    let mut end = last;
    let mut add = |began: i64, ended: i64| {
        let (start, end) = (began as f64 / rate, ended as f64 / rate);
        if end - start >= quiet.least && end > from && start < to {
            silences.push((start, end));
        }
    };
    for position in (first..last).step_by(block.len()) {
        if !go_on() {
            return Ok(None);
        }
        reader.read(position, &mut block)?;
        end = reader.known_end().map_or(last, |known| known.min(last));
        for (sample, at) in block.iter().zip(position..end) {
            if sample.iter().all(|side| side.abs() < limit) {
                began = began.or(Some(at));
            } else if let Some(began) = began.take() {
                add(began, at);
            }
        }
        if position + block.len() as i64 >= end {
            break;
        }
    }
    if let Some(began) = began {
        add(began, end);
    }
    Ok(Some(silences))
}

/// A small picture, four bytes a pixel: blue, green, red and 255.
pub struct Still {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// How many stills a file of this length gets. They divide it evenly, and each
/// shows the middle of its part.
pub fn still_count(duration: f64) -> usize {
    (duration / CLOSEST).ceil().clamp(1.0, MOST_STILLS) as usize
}

/// Reads the stills of a file in order and hands them to `each` with their
/// number, until that returns false. Files without a picture have none.
pub fn stills(path: &Path, each: impl FnMut(usize, Still) -> bool) -> Result<()> {
    let info = probe(path)?;
    if info.video.is_none() {
        return Ok(());
    }
    let count = still_count(info.duration);
    let part = info.duration / count as f64;
    let early = if info.duration > LONG { EARLY } else { 0.0 };
    let early = early.max(part / 2.0);
    let times = (0..count).map(|i| ((i as f64 + 0.5) * part, early));
    read_stills(path, times, each)
}

/// Reads a still for each part of a file, given as its start and end. It is
/// from the middle or somewhat earlier, but never from before the start.
pub fn stills_of(
    path: &Path,
    parts: &[(f64, f64)],
    each: impl FnMut(usize, Still) -> bool,
) -> Result<()> {
    let parts = parts.iter();
    let times = parts.map(|(start, end)| (f64::midpoint(*start, *end), (end - start) / 4.0));
    read_stills(path, times, each)
}

/// Takes when each still is, and how much earlier it may be.
fn read_stills(
    path: &Path,
    times: impl Iterator<Item = (f64, f64)>,
    mut each: impl FnMut(usize, Still) -> bool,
) -> Result<()> {
    let mut reader = FrameReader::open_for_stills(path)?;
    let mut shrink = Shrink::default();
    for (i, (time, early)) in times.enumerate() {
        let frame = reader.frame_near(time, early)?;
        if !each(i, shrink.run(&frame)?) {
            break;
        }
    }
    Ok(())
}

/// Turns frames into stills.
#[derive(Default)]
pub(crate) struct Shrink {
    /// The most the longest side may be. Without this, all get the usual height.
    longest: Option<u32>,
    /// What the context was made for: format, width, height, and size it makes.
    context: Option<(Shape, scaling::Context)>,
}

type Shape = (Pixel, u32, u32, (u32, u32));

impl Shrink {
    /// Keeps the size of frames that are small enough.
    pub fn within(longest: u32) -> Self {
        Self {
            longest: Some(longest),
            context: None,
        }
    }

    /// The size of a still before turning it upright.
    fn size(&self, (width, height): (f64, f64), is_sideways: bool) -> (u32, u32) {
        if let Some(longest) = self.longest {
            let scale = (f64::from(longest) / width.max(height)).min(1.0);
            let side = |v: f64| ((v * scale).round() as u32).max(1);
            return (side(width), side(height));
        }
        let shape = width / height;
        let length = |v: f64| (v.round() as u32).clamp(1, STILL_HEIGHT * 8);
        match is_sideways {
            true => (STILL_HEIGHT, length(f64::from(STILL_HEIGHT) / shape)),
            false => (length(f64::from(STILL_HEIGHT) * shape), STILL_HEIGHT),
        }
    }

    pub fn run(&mut self, frame: &VideoFrame) -> Result<Still> {
        let raw = frame.raw();
        let (width, height) = (f64::from(raw.width()), f64::from(raw.height()));
        let seen = (width * frame.pixel_aspect(), height);
        let size = self.size(seen, frame.rotation.is_sideways());
        let wanted = (raw.format(), raw.width(), raw.height(), size);
        if self.context.as_ref().is_none_or(|(s, _)| *s != wanted) {
            let mut context = scaling::Context::get(
                raw.format(),
                raw.width(),
                raw.height(),
                Pixel::BGRA,
                size.0,
                size.1,
                scaling::Flags::AREA,
            )
            .during("making thumbnails")?;
            keep_colors(&mut context, raw, Pixel::BGRA);
            self.context = Some((wanted, context));
        }
        let context = &mut self.context.as_mut().expect("just created").1;
        let mut small = RawFrame::empty();
        context.run(raw, &mut small).during("making thumbnails")?;
        Ok(upright(&small, frame.rotation))
    }
}

fn upright(small: &RawFrame, rotation: Rotation) -> Still {
    let (w, h) = (small.width() as usize, small.height() as usize);
    let (width, height) = if rotation.is_sideways() {
        (h, w)
    } else {
        (w, h)
    };
    let (data, stride) = (small.data(0), small.stride(0));
    let mut pixels = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        for x in 0..width {
            let (x, y) = match rotation {
                Rotation::None => (x, y),
                Rotation::Clockwise90 => (y, h - 1 - x),
                Rotation::Half => (w - 1 - x, h - 1 - y),
                Rotation::Clockwise270 => (w - 1 - y, x),
            };
            let at = y * stride + x * 4;
            let alpha = u32::from(data[at + 3]);
            // Transparent parts are black, as in an export.
            let over_black = |c: &u8| ((u32::from(*c) * alpha + 127) / 255) as u8;
            pixels.extend(data[at..at + 3].iter().map(over_black));
            pixels.push(255);
        }
    }
    Still {
        width: width as u32,
        height: height as u32,
        pixels,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stills_are_turned_upright() {
        // Three pixels wide and two high, each with its own blue.
        let mut small = RawFrame::new(Pixel::BGRA, 3, 2);
        let stride = small.stride(0);
        for (i, blue) in [10, 20, 30, 40, 50, 60].into_iter().enumerate() {
            let at = i / 3 * stride + i % 3 * 4;
            small.data_mut(0)[at..at + 4].copy_from_slice(&[blue, 0, 0, 255]);
        }
        let turned = |rotation| {
            let still = upright(&small, rotation);
            let blues: Vec<u8> = still.pixels.iter().step_by(4).copied().collect();
            (still.width, blues)
        };
        assert_eq!(turned(Rotation::None), (3, vec![10, 20, 30, 40, 50, 60]));
        assert_eq!(
            turned(Rotation::Clockwise90),
            (2, vec![40, 10, 50, 20, 60, 30])
        );
        assert_eq!(turned(Rotation::Half), (3, vec![60, 50, 40, 30, 20, 10]));
        assert_eq!(
            turned(Rotation::Clockwise270),
            (2, vec![30, 60, 20, 50, 10, 40])
        );
    }
}

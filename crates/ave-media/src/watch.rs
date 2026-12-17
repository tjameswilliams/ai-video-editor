//! Looking at how the picture changes over time, in small.

use std::path::Path;

use crate::error::Result;
use crate::preview::{Shrink, Still};
use crate::video::FrameReader;

/// Reads the frames at `times` and hands them to `each` with their number,
/// until that returns false. Their longest side is at most `longest` pixels.
/// Later times first is slower, but works.
pub fn watch(
    path: &Path,
    times: &[f64],
    longest: u32,
    mut each: impl FnMut(usize, Still) -> bool,
) -> Result<()> {
    let mut reader = FrameReader::open(path)?;
    if times.is_sorted() {
        reader.limit_cache(0);
    }
    let mut shrink = Shrink::within(longest);
    for (i, time) in times.iter().enumerate() {
        let frame = reader.frame_at(*time)?;
        if !each(i, shrink.run(&frame)?) {
            break;
        }
    }
    Ok(())
}

/// The part of the picture that differs between two moments.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Difference {
    /// The middle of what changed, in percent of the picture.
    pub x: f64,
    pub y: f64,
    /// Which share of the picture changed, from 0 to 1.
    pub share: f64,
    /// Which share of the rows changed in more than a spot.
    pub rows: f64,
    /// The size of the box around all that changed, in percent of the picture.
    pub width: f64,
    pub height: f64,
}

/// Wide enough to see letters appear, and small enough to be quick.
const WIDE: u32 = 480;
/// How far a pixel is off when it counts as changed, out of 255. Less than this
/// can come from compressing the video.
const CHANGED: u32 = 28;
/// A row with more changed than this share has more than a spot in it.
const ROW: f64 = 0.06;

/// How the picture at each time differs from the one before, so there is one
/// less than there are times. `go_on` is told how many were read, and ends it
/// with false: then there is no result.
pub fn differences(
    path: &Path,
    times: &[f64],
    mut go_on: impl FnMut(usize) -> bool,
) -> Result<Option<Vec<Difference>>> {
    let mut all = vec![];
    let mut before: Option<Still> = None;
    let mut is_whole = true;
    watch(path, times, WIDE, |i, still| {
        is_whole = go_on(i);
        all.extend(before.as_ref().map(|b| difference(b, &still)));
        before = Some(still);
        is_whole
    })?;
    Ok(is_whole.then_some(all))
}

fn difference(a: &Still, b: &Still) -> Difference {
    if (a.width, a.height) != (b.width, b.height) {
        return Difference {
            share: 1.0,
            rows: 1.0,
            x: 50.0,
            y: 50.0,
            width: 100.0,
            height: 100.0,
        };
    }
    let (width, height) = (a.width as usize, a.height as usize);
    let rows = a.pixels.chunks(width * 4).zip(b.pixels.chunks(width * 4));
    let (mut count, mut across, mut down, mut busy) = (0, 0.0, 0.0, 0);
    let (mut low, mut high) = ((width, height), (0, 0));
    for (y, (one, two)) in rows.enumerate() {
        let mut in_row = 0;
        for (x, (p, q)) in one.chunks(4).zip(two.chunks(4)).enumerate() {
            let apart = |i: usize| u32::from(p[i].abs_diff(q[i]));
            if apart(0) + apart(1) + apart(2) > 3 * CHANGED {
                in_row += 1;
                across += x as f64 + 0.5;
                down += y as f64 + 0.5;
                low = (low.0.min(x), low.1.min(y));
                high = (high.0.max(x + 1), high.1.max(y + 1));
            }
        }
        count += in_row;
        busy += usize::from(in_row as f64 > ROW * width as f64);
    }
    if count == 0 {
        return Difference::default();
    }
    let (changed, w, h) = (count as f64, width as f64, height as f64);
    Difference {
        x: across / changed / w * 100.0,
        y: down / changed / h * 100.0,
        share: changed / (w * h),
        rows: busy as f64 / h,
        width: (high.0 - low.0) as f64 / w * 100.0,
        height: (high.1 - low.1) as f64 / h * 100.0,
    }
}

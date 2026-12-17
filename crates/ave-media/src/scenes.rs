//! Finding where the picture cuts to something else.

use std::path::Path;
use std::sync::Arc;

use crate::error::Result;
use crate::video::{FrameReader, PixelLayout, VideoFrame};

/// How different two pictures are at a cut, from 0 to 1. Lower finds more cuts,
/// and also fast movement.
pub const USUAL_CUT: f64 = 0.3;

/// The times at which the picture changes all at once, measured the way
/// FFmpeg's scene filter does it. This reads every frame. `go_on` is told
/// where it is, and ends it with false: then there is no result.
pub fn cuts(
    path: &Path,
    threshold: f64,
    mut go_on: impl FnMut(f64) -> bool,
) -> Result<Option<Vec<f64>>> {
    let mut reader = FrameReader::open(path)?;
    reader.limit_cache(0);
    let mut cuts = vec![];
    let mut before: Option<Arc<VideoFrame>> = None;
    let mut last = 0.0;
    while let Some(frame) = reader.next()? {
        if !go_on(frame.time) {
            return Ok(None);
        }
        if let Some(change) = before.as_ref().and_then(|b| difference(b, &frame)) {
            // Where everything moves all the time, a change is not a cut.
            let score = change.min((change - last).abs()) / 100.0;
            last = change;
            if score > threshold {
                cuts.push(frame.time);
            }
        }
        before = Some(frame);
    }
    Ok(Some(cuts))
}

/// How much brightness differs on average, out of 255. Nothing if the size
/// changed.
fn difference(a: &VideoFrame, b: &VideoFrame) -> Option<f64> {
    let shape = |f: &VideoFrame| (f.width(), f.height(), f.layout());
    if shape(a) != shape(b) {
        return None;
    }
    let wide = match a.layout() {
        PixelLayout::Rgba => a.width() as usize * 4,
        _ => a.width() as usize,
    };
    let ((one, one_row), (two, two_row)) = (a.plane(0), b.plane(0));
    let rows = one.chunks(one_row).zip(two.chunks(two_row));
    let rows = rows.take(a.height() as usize);
    let sum: u64 = rows
        .map(|(one, two)| {
            let pixels = one[..wide].iter().zip(&two[..wide]);
            u64::from(pixels.map(|(a, b)| u32::from(a.abs_diff(*b))).sum::<u32>())
        })
        .sum();
    Some(sum as f64 / (wide * a.height() as usize) as f64)
}

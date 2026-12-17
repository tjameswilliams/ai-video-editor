//! Parts of a single file as new files, drawn like any other export.

use std::ops::Range;
use std::path::Path;

use ave_core::model::{Clip, Timeline, Track};
use ave_media::{FrameReader, MediaError, Quality, probe};

use crate::{ExportError, ExportOptions, export, stills};

/// Files without a frame rate get this one.
const USUAL_RATE: f64 = 30.0;

/// What to take from a video.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    /// In seconds from the start of the file.
    pub span: Range<f64>,
    /// The size it has to fit in. It keeps its shape.
    pub within: Option<(u32, u32)>,
    pub sound: bool,
}

/// A timeline that shows one clip of a file at its own size and speed.
fn only(path: &Path, clip: Clip) -> Result<Timeline, ExportError> {
    let info = probe(path)?;
    let video = info.video.ok_or_else(|| MediaError::NoVideo(path.into()))?;
    let (width, height) = video.shown_size();
    let rate = video.frame_rate;
    let rate = if (1.0..=240.0).contains(&rate) {
        rate
    } else {
        USUAL_RATE
    };
    let track = Track {
        clips: vec![Clip {
            id: "clip".into(),
            media_duration: info.duration,
            ..clip
        }],
        ..Track::default()
    };
    Ok(Timeline {
        width: even(f64::from(width)),
        height: even(f64::from(height)),
        frame_rate: rate,
        tracks: vec![track],
        ..Timeline::default()
    })
}

fn even(side: f64) -> u32 {
    (side / 2.0).round().max(1.0) as u32 * 2
}

/// Writes a part of a video to `to`. `go_on` hears how far it is, from 0 to 1,
/// and returns false to stop.
pub fn save_part(
    from: &Path,
    part: &Part,
    to: &Path,
    mut go_on: impl FnMut(f64) -> bool,
) -> Result<(), ExportError> {
    let clip = Clip {
        trim_start: part.span.start.max(0.0),
        trim_end: part.span.end,
        audio_muted: !part.sound,
        ..Clip::default()
    };
    let timeline = only(from, clip)?;
    let size = part.within.map(|(width, height)| {
        let (now_wide, now_high) = (f64::from(timeline.width), f64::from(timeline.height));
        let scale = (f64::from(width) / now_wide).min(f64::from(height) / now_high);
        let scale = scale.min(1.0);
        (even(now_wide * scale), even(now_high * scale))
    });
    let options = ExportOptions {
        size,
        quality: Quality::High,
        ..ExportOptions::default()
    };
    let file = from.to_path_buf();
    export(
        &timeline,
        move |_| file.clone(),
        to,
        &options,
        |done, of| go_on(done as f64 / of.max(1) as f64),
    )
}

/// Writes the frame of a video that is on screen at `time` as a picture. After
/// the end that is the last one.
pub fn save_frame(from: &Path, time: f64, to: &Path) -> Result<(), ExportError> {
    let clip = Clip {
        freeze_at: Some(time.max(0.0)),
        trim_end: 1.0,
        ..Clip::default()
    };
    let timeline = only(from, clip)?;
    let file = from.to_path_buf();
    let longest = timeline.width.max(timeline.height);
    let stills = stills(&timeline, move |_| file.clone(), &[0.0], longest)?;
    stills[0].save(to)
}

/// When the picture of a video ends, which can be before its sound does, and
/// how long each frame is shown.
pub fn video_end(path: &Path) -> Result<(f64, f64), ExportError> {
    let info = probe(path)?;
    let rate = info.video.map_or(0.0, |v| v.frame_rate);
    let frame = 1.0 / if rate > 0.0 { rate } else { USUAL_RATE };
    let last = FrameReader::open(path)?.frame_at(info.duration + 1.0)?.time;
    Ok((last + frame, frame))
}

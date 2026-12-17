//! Turns a timeline into a video file.
//!
//! Each stage runs on its own threads, joined by short queues: one decoder per
//! clip on screen, the GPU, and the encoder. Sound is mixed alongside.

mod frames;
mod part;
mod still;

use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, sync_channel};
use std::thread;

use ave_core::model::Timeline;
use ave_core::plan::PreparedTimeline;
use ave_core::time::FrameRate;
use ave_media::{
    MediaError, MediaWriter, Mixer, OutputSettings, Quality, RawFrame, SAMPLE_RATE, Sample,
    nv12_frame,
};
use ave_render::{PendingFrame, Pictures, RenderError, Renderer};

use frames::ClipFrames;
pub use part::{Part, save_frame, save_part, video_end};
pub use still::{Still, stills};

/// Frames waiting between stages. Enough to smooth out uneven work without
/// holding many large frames in memory.
const QUEUE: usize = 6;

#[derive(Debug, Clone)]
pub struct ExportOptions {
    /// Replaces the project's size. Both must be even.
    pub size: Option<(u32, u32)>,
    pub quality: Quality,
    /// Leave out graphics, which cannot be drawn yet.
    pub allow_missing: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            size: None,
            quality: Quality::Medium,
            allow_missing: false,
        }
    }
}

#[derive(Debug)]
pub enum ExportError {
    Empty,
    /// The timeline uses things the renderer cannot draw yet.
    Unsupported(Vec<String>),
    Media(MediaError),
    Render(RenderError),
    Cancelled,
}

impl fmt::Display for ExportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("There is nothing on the timeline to export"),
            Self::Unsupported(things) => {
                write!(f, "This project uses things that cannot be exported: ")?;
                f.write_str(&things.join(", "))
            }
            Self::Media(e) => e.fmt(f),
            Self::Render(e) => e.fmt(f),
            Self::Cancelled => f.write_str("The export was cancelled"),
        }
    }
}

impl std::error::Error for ExportError {}

impl From<MediaError> for ExportError {
    fn from(e: MediaError) -> Self {
        Self::Media(e)
    }
}

impl From<RenderError> for ExportError {
    fn from(e: RenderError) -> Self {
        Self::Render(e)
    }
}

/// Writes `timeline` to `output`. `locate` turns a clip's file name into a
/// path, also for pictures in graphics. `progress` hears how many frames are done out of how many, and
/// returns false to cancel.
pub fn export(
    timeline: &Timeline,
    locate: impl Fn(&str) -> PathBuf + Send + Sync + 'static,
    output: &Path,
    options: &ExportOptions,
    mut progress: impl FnMut(u64, u64) -> bool,
) -> Result<(), ExportError> {
    let missing = ave_render::unsupported(timeline);
    if !missing.is_empty() && !options.allow_missing {
        return Err(ExportError::Unsupported(missing));
    }
    let (width, height) = options.size.unwrap_or((timeline.width, timeline.height));
    let rate = FrameRate::new(timeline.frame_rate);
    let duration = timeline.duration();
    let total = rate.frames_in(duration);
    if total == 0 {
        return Err(ExportError::Empty);
    }

    let locate = Arc::new(locate);
    let mut renderer = Renderer::new(width, height)?;
    renderer.use_pictures(Pictures::new(locate.clone()));
    let mut mixer = Mixer::new(timeline, &*locate);
    let sound = !mixer.is_empty();
    let settings = OutputSettings {
        width,
        height,
        frame_rate: (rate.frames, rate.seconds),
        quality: options.quality,
        sound,
    };
    let mut writer = MediaWriter::create(output, &settings)?;
    let prepared = PreparedTimeline::new(timeline);
    let cancelled = AtomicBool::new(false);

    thread::scope(|scope| {
        let (drawn, to_encode) = sync_channel::<PendingFrame>(QUEUE);
        let render = scope.spawn({
            let (prepared, locate, cancelled) = (&prepared, &*locate, &cancelled);
            move || -> Result<(), ExportError> {
                let mut clips =
                    ClipFrames::new(scope, prepared, timeline.frame_rate, locate, total, rate);
                for frame in 0..total {
                    if cancelled.load(Ordering::Relaxed) {
                        break;
                    }
                    let plan = prepared.frame_at(rate.time_of(frame));
                    let pictures = clips.take(frame, &plan)?;
                    let pending = renderer.draw(&plan, &|p| pictures.get(&p.reel().id).cloned());
                    if drawn.send(pending).is_err() {
                        break;
                    }
                }
                Ok(())
            }
        });

        // One block of sound per frame of video, mixed ahead of time.
        let (mixed, sounds) = sync_channel::<Result<Vec<Sample>, MediaError>>(64);
        if sound {
            let sample_of = move |frame: u64| {
                (rate.time_of(frame).min(duration) * f64::from(SAMPLE_RATE)).round() as i64
            };
            scope.spawn(move || {
                for frame in 0..total {
                    let (from, to) = (sample_of(frame), sample_of(frame + 1));
                    let mut block = vec![[0.0; 2]; (to - from) as usize];
                    let result = mixer.mix(from, &mut block).map(|()| block);
                    let failed = result.is_err();
                    if mixed.send(result).is_err() || failed {
                        break;
                    }
                }
            });
        }

        let encode = || -> Result<(), ExportError> {
            let done = encode_frames(
                &mut writer,
                (width, height),
                to_encode,
                sounds,
                sound,
                |n| progress(n, total),
            );
            cancelled.store(true, Ordering::Relaxed);
            done
        };
        let encoded = encode();
        let rendered = render.join().expect("the render thread panicked");
        // A render error ends the queue early, so it explains a short video.
        rendered.and(encoded)
    })?;
    writer.finish()?;
    Ok(())
}

fn encode_frames(
    writer: &mut MediaWriter,
    size: (u32, u32),
    frames: Receiver<PendingFrame>,
    sounds: Receiver<Result<Vec<Sample>, MediaError>>,
    has_sound: bool,
    mut progress: impl FnMut(u64) -> bool,
) -> Result<(), ExportError> {
    for (done, pending) in (1..).zip(frames) {
        // Encoders keep frames for a while, so each needs its own memory.
        let mut frame: RawFrame = nv12_frame(size.0, size.1);
        pending.read_into(&mut frame)?;
        writer.write_frame(&mut frame)?;
        if has_sound && let Ok(block) = sounds.recv() {
            writer.write_sound(&block?)?;
        }
        if !progress(done) {
            return Err(ExportError::Cancelled);
        }
    }
    Ok(())
}

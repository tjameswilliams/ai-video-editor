//! Reading and writing media files with FFmpeg.
//!
//! Times are seconds from the start of the file, with any offset in the file's
//! own timestamps removed, so picture and sound share one clock.

mod camera;
mod error;
mod join;
mod mixer;
mod preview;
mod probe;
mod scenes;
mod sound;
mod speech;
mod stretch;
mod video;
mod watch;
mod writer;

pub use camera::{CameraPicture, upright};
pub use error::{MediaError, Result};
pub use ffmpeg::util::frame::Video as RawFrame;
pub use join::{ReadSeek, Source, join};
pub use mixer::Mixer;
pub use preview::{
    PEAKS_PER_SECOND, Quiet, STILL_HEIGHT, Still, peaks, silences, still_count, stills, stills_of,
};
pub use probe::{AudioInfo, MediaInfo, VideoInfo, probe};
pub use scenes::{USUAL_CUT, cuts};
pub use sound::{RateChanger, SAMPLE_RATE, Sample, SoundReader, SoundWriter, save_sound};
pub use speech::{SpeechPart, SpeechReader};
pub use video::{FrameReader, PixelLayout, VideoFrame};
pub use watch::{Difference, differences, watch};
pub use writer::{MediaWriter, OutputSettings, Quality, nv12_frame};

/// Prepares FFmpeg. Safe to call many times.
fn init() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        ffmpeg::init().expect("FFmpeg failed to start");
        ffmpeg::log::set_level(ffmpeg::log::Level::Error);
    });
}

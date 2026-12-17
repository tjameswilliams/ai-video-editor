use std::fmt;
use std::path::{Path, PathBuf};

pub type Result<T> = std::result::Result<T, MediaError>;

#[derive(Debug)]
pub enum MediaError {
    /// The file could not be opened or is not a media file.
    Open(PathBuf, ffmpeg::Error),
    NoVideo(PathBuf),
    NoAudio(PathBuf),
    /// The file has a video track but no frame could be read from it.
    NoFrames(PathBuf),
    /// This build of FFmpeg lacks an encoder.
    MissingEncoder(&'static str),
    /// The file extension is not one this app can write.
    UnknownFormat(PathBuf),
    Ffmpeg(&'static str, ffmpeg::Error),
    Io(std::io::Error),
}

impl fmt::Display for MediaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open(path, e) => write!(f, "Could not open {}: {e}", path.display()),
            Self::NoVideo(path) => write!(f, "{} has no video", path.display()),
            Self::NoAudio(path) => write!(f, "{} has no sound", path.display()),
            Self::NoFrames(path) => write!(f, "{} has no readable frames", path.display()),
            Self::MissingEncoder(name) => write!(f, "The {name} encoder is not available"),
            Self::UnknownFormat(path) => write!(
                f,
                "Cannot write {}: use a name ending in .mp4, .mov or .webm",
                path.display()
            ),
            Self::Ffmpeg(doing, e) => write!(f, "Error while {doing}: {e}"),
            Self::Io(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for MediaError {}

impl From<std::io::Error> for MediaError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

/// Adds what was being done to an FFmpeg error.
pub(crate) trait During<T> {
    fn during(self, doing: &'static str) -> Result<T>;
}

impl<T> During<T> for std::result::Result<T, ffmpeg::Error> {
    fn during(self, doing: &'static str) -> Result<T> {
        self.map_err(|e| MediaError::Ffmpeg(doing, e))
    }
}

pub(crate) fn open(path: &Path) -> Result<ffmpeg::format::context::Input> {
    crate::init();
    ffmpeg::format::input(path).map_err(|e| MediaError::Open(path.into(), e))
}

//! Facts about a media file.

use std::path::Path;

use ave_core::model::Rotation;
use ffmpeg::format::context::Input;
use ffmpeg::media::Type;
use ffmpeg::{codec, ffi};

use crate::error::{During, Result, open};

#[derive(Debug, Clone, PartialEq)]
pub struct MediaInfo {
    pub duration: f64,
    pub video: Option<VideoInfo>,
    pub audio: Option<AudioInfo>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct VideoInfo {
    /// Stored size, before `rotation`.
    pub width: u32,
    pub height: u32,
    /// How the file says it should be turned for viewing, as phones do.
    pub rotation: Rotation,
    /// How wide a pixel is compared to its height, almost always 1.
    pub pixel_aspect: f64,
    pub frame_rate: f64,
    pub codec: String,
}

impl VideoInfo {
    /// Size as seen, with the rotation applied and square pixels.
    pub fn shown_size(&self) -> (u32, u32) {
        let width = (f64::from(self.width) * self.pixel_aspect).round() as u32;
        if self.rotation.is_sideways() {
            (self.height, width)
        } else {
            (width, self.height)
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct AudioInfo {
    pub sample_rate: u32,
    pub channels: u16,
    pub codec: String,
}

pub fn probe(path: &Path) -> Result<MediaInfo> {
    let input = open(path)?;
    let video = match video_stream(&input) {
        Some(stream) => {
            let decoder = codec::Context::from_parameters(stream.parameters())
                .and_then(|c| c.decoder().video())
                .during("reading video details")?;
            Some(VideoInfo {
                width: decoder.width(),
                height: decoder.height(),
                rotation: display_rotation(&stream),
                pixel_aspect: aspect(decoder.aspect_ratio()),
                frame_rate: f64::from(stream.avg_frame_rate()),
                codec: decoder.id().name().into(),
            })
        }
        None => None,
    };
    let audio = match input.streams().best(Type::Audio) {
        Some(stream) => {
            let decoder = codec::Context::from_parameters(stream.parameters())
                .and_then(|c| c.decoder().audio())
                .during("reading sound details")?;
            Some(AudioInfo {
                sample_rate: decoder.rate(),
                channels: decoder.channels(),
                codec: decoder.id().name().into(),
            })
        }
        None => None,
    };
    Ok(MediaInfo {
        duration: input.duration().max(0) as f64 / f64::from(ffi::AV_TIME_BASE),
        video,
        audio,
    })
}

/// The main video track. Cover art in a music file does not count.
pub(crate) fn video_stream(input: &Input) -> Option<ffmpeg::Stream<'_>> {
    let cover = ffmpeg::format::stream::Disposition::ATTACHED_PIC;
    let best = input.streams().best(Type::Video)?;
    (!best.disposition().contains(cover)).then_some(best)
}

/// When the file's clock starts, in seconds.
pub(crate) fn start_time(input: &Input) -> f64 {
    let start = unsafe { (*input.as_ptr()).start_time };
    if start == ffi::AV_NOPTS_VALUE {
        0.0
    } else {
        start as f64 / f64::from(ffi::AV_TIME_BASE)
    }
}

/// Clockwise turn needed for viewing, from the file's display matrix.
pub(crate) fn display_rotation(stream: &ffmpeg::Stream) -> Rotation {
    // SAFETY: the parameters live as long as the stream, and a display matrix
    // is always nine 32-bit integers.
    let counterclockwise = unsafe {
        let parameters = (*stream.as_ptr()).codecpar;
        let data = ffi::av_packet_side_data_get(
            (*parameters).coded_side_data,
            (*parameters).nb_coded_side_data,
            ffi::AVPacketSideDataType::AV_PKT_DATA_DISPLAYMATRIX,
        );
        if data.is_null() || (*data).size < 36 {
            return Rotation::None;
        }
        ffi::av_display_rotation_get((*data).data.cast())
    };
    if !counterclockwise.is_finite() {
        return Rotation::None;
    }
    match (-counterclockwise / 90.0).round().rem_euclid(4.0) as u8 {
        1 => Rotation::Clockwise90,
        2 => Rotation::Half,
        3 => Rotation::Clockwise270,
        _ => Rotation::None,
    }
}

/// A pixel's shape, which many files leave out.
pub(crate) fn aspect(ratio: ffmpeg::Rational) -> f64 {
    if ratio.numerator() > 0 && ratio.denominator() > 0 {
        f64::from(ratio)
    } else {
        1.0
    }
}

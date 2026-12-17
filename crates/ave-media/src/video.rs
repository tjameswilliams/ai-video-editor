//! Reading the picture at any time in a video file.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ave_core::model::Rotation;
use ffmpeg::format::{Pixel, context::Input};
use ffmpeg::software::scaling;
use ffmpeg::util::error::EAGAIN;
use ffmpeg::util::frame::Video as RawFrame;
use ffmpeg::{codec, decoder, ffi, threading};

use crate::error::{During, MediaError, Result, open};
use crate::probe::{aspect, display_rotation, start_time, video_stream};

/// Files round timestamps, some to whole milliseconds, so a frame this close
/// after the requested time is the one that was meant.
const ROUNDING: f64 = 0.001;

/// Reading on is faster than seeking for jumps shorter than this.
const READ_ON: f64 = 1.0;

/// Frames kept so that stepping backwards does not decode everything again.
const CACHE_BYTES: usize = 512 << 20;

/// How a decoded picture is stored. All have 8 bits per value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PixelLayout {
    /// Brightness, then the two color planes at half size.
    Planar,
    /// Brightness, then both colors interleaved at half size.
    SemiPlanar,
    /// Red, green, blue and transparency together.
    Rgba,
}

/// A decoded picture.
pub struct VideoFrame {
    raw: RawFrame,
    /// When it appears in the file, in seconds.
    pub time: f64,
    pub rotation: Rotation,
}

/// Reads frames by time. Fastest going forwards, and able to play backwards.
pub struct FrameReader {
    path: PathBuf,
    input: Input,
    decoder: decoder::Video,
    stream: usize,
    time_base: f64,
    start: f64,
    rotation: Rotation,
    converter: Option<(Pixel, u32, u32, Converter)>,
    /// Consecutive frames in time order. The last is the newest one decoded.
    frames: VecDeque<Arc<VideoFrame>>,
    cache_bytes: usize,
    /// The oldest frame kept is the first in the file.
    from_start: bool,
    finished: bool,
}

struct Converter(scaling::Context);
// SAFETY: a scaling context holds no thread-bound state, it only must not be
// used from two threads at once, which `&mut` already rules out.
unsafe impl Send for Converter {}

impl FrameReader {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with(path, threading::Type::Frame)
    }

    /// Ready for jumping around. Decoding several frames at once only pays off
    /// when they are all wanted.
    pub(crate) fn open_for_stills(path: &Path) -> Result<Self> {
        let mut reader = Self::open_with(path, threading::Type::Slice)?;
        reader.limit_cache(0);
        Ok(reader)
    }

    fn open_with(path: &Path, threads: threading::Type) -> Result<Self> {
        let input = open(path)?;
        let stream = video_stream(&input).ok_or_else(|| MediaError::NoVideo(path.into()))?;
        let mut context =
            codec::Context::from_parameters(stream.parameters()).during("opening video")?;
        context.set_threading(threading::Config::kind(threads));
        let decoder = context.decoder().video().during("opening video")?;
        Ok(Self {
            path: path.into(),
            stream: stream.index(),
            time_base: f64::from(stream.time_base()),
            start: start_time(&input),
            rotation: display_rotation(&stream),
            input,
            decoder,
            converter: None,
            frames: VecDeque::new(),
            cache_bytes: CACHE_BYTES,
            from_start: true,
            finished: false,
        })
    }

    /// Changes how much memory may hold decoded frames. More makes stepping
    /// backwards faster.
    pub fn limit_cache(&mut self, bytes: usize) {
        self.cache_bytes = bytes;
    }

    /// The frame on screen at `time`. Before the first frame that is the first
    /// one, and after the last it is the last one.
    pub fn frame_at(&mut self, time: f64) -> Result<Arc<VideoFrame>> {
        let wanted = time + ROUNDING;
        let too_early = !self.from_start && self.frames.front().is_none_or(|f| wanted < f.time);
        let newest = self.frames.back().map_or(0.0, |f| f.time);
        if too_early || !self.finished && wanted > newest + READ_ON {
            self.seek(time)?;
        }
        while !self.finished && self.frames.back().is_none_or(|f| f.time <= wanted) {
            self.decode_next()?;
        }
        let after = self.frames.partition_point(|f| f.time <= wanted);
        self.frames
            .get(after.saturating_sub(1))
            .cloned()
            .ok_or_else(|| MediaError::NoFrames(self.path.clone()))
    }

    /// A frame that is on screen at `time` or at most `early` seconds before it,
    /// whichever is the least work to get to.
    pub(crate) fn frame_near(&mut self, time: f64, early: f64) -> Result<Arc<VideoFrame>> {
        let newest = self.frames.back().map(|f| f.time);
        // Read on from here, unless decoding can start again closer by.
        let read_on = newest.is_some_and(|newest| {
            let start = self.start_before(time).unwrap_or(time - READ_ON);
            newest <= time && start <= newest
        });
        if !read_on {
            self.seek(time)?;
        }
        while !self.finished && self.frames.back().is_none_or(|f| f.time < time - early) {
            self.decode_next()?;
        }
        let in_time = self.frames.iter().rfind(|f| f.time <= time + ROUNDING);
        let frame = in_time.or(self.frames.front()).cloned();
        frame.ok_or_else(|| MediaError::NoFrames(self.path.clone()))
    }

    /// The next frame after the one that was read last, for reading all of them.
    pub(crate) fn next(&mut self) -> Result<Option<Arc<VideoFrame>>> {
        self.decode_next()?;
        let newest = self.frames.back().filter(|_| !self.finished);
        Ok(newest.cloned())
    }

    /// The last point up to `time` where decoding can start, if the file's
    /// index says so.
    fn start_before(&self, time: f64) -> Option<f64> {
        let target = ((time + self.start) / self.time_base) as i64;
        let stream = self.input.stream(self.stream)?;
        // SAFETY: the stream is valid, and the entry is read before anything
        // else is done with the file.
        unsafe {
            let stream = stream.as_ptr().cast_mut();
            let at = ffi::av_index_search_timestamp(stream, target, ffi::AVSEEK_FLAG_BACKWARD);
            let entry = ffi::avformat_index_get_entry(stream, at);
            let entry = entry.as_ref()?;
            Some(entry.timestamp as f64 * self.time_base - self.start)
        }
    }

    /// Moves to a point from which the frame at `time` can be decoded.
    fn seek(&mut self, time: f64) -> Result<()> {
        // A seek can land after the target when a file's index is imprecise, so
        // step further back until it does not.
        for back in [0.0, 1.0, 5.0, f64::INFINITY] {
            let target = (time - back).max(0.0);
            self.seek_to(target)?;
            while !self.finished && self.frames.is_empty() {
                self.decode_next()?;
            }
            let first = self.frames.front().map(|f| f.time);
            if self.from_start || first.is_some_and(|t| t <= time + ROUNDING) {
                break;
            }
        }
        Ok(())
    }

    fn seek_to(&mut self, time: f64) -> Result<()> {
        self.frames.clear();
        self.finished = false;
        self.from_start = time == 0.0;
        let target = ((time + self.start) * f64::from(ffi::AV_TIME_BASE)) as i64;
        if self.from_start || self.input.seek(target, ..target).is_err() {
            // Reopening always works, even for images and files without an index.
            self.input = open(&self.path)?;
            self.from_start = true;
        }
        self.decoder.flush();
        Ok(())
    }

    /// Decodes one more frame, or notes that there are none left.
    fn decode_next(&mut self) -> Result<()> {
        let mut raw = RawFrame::empty();
        loop {
            match self.decoder.receive_frame(&mut raw) {
                Ok(()) => break,
                Err(ffmpeg::Error::Eof) => {
                    self.finished = true;
                    return Ok(());
                }
                Err(ffmpeg::Error::Other { errno: EAGAIN }) => self.send_packet()?,
                // Damaged footage: carry on with the next frame that decodes.
                Err(ffmpeg::Error::InvalidData) => {}
                Err(e) => return Err(MediaError::Ffmpeg("decoding video", e)),
            }
        }
        let previous = self.frames.back().map_or(0.0, |f| f.time);
        let time = raw
            .timestamp()
            .map_or(previous, |t| t as f64 * self.time_base - self.start);
        // Ignore timestamps that go backwards rather than lose the ordering.
        let time = match self.frames.back() {
            Some(last) => time.max(last.time),
            None => time,
        };
        let raw = self.convert(raw)?;
        let size = frame_bytes(&raw);
        self.frames.push_back(Arc::new(VideoFrame {
            raw,
            time,
            rotation: self.rotation,
        }));
        while self.frames.len() > 2 && self.frames.len() * size > self.cache_bytes {
            self.frames.pop_front();
            self.from_start = false;
        }
        Ok(())
    }

    fn send_packet(&mut self) -> Result<()> {
        for (stream, packet) in self.input.packets() {
            if stream.index() == self.stream {
                return match self.decoder.send_packet(&packet) {
                    Ok(()) | Err(ffmpeg::Error::InvalidData) => Ok(()),
                    Err(e) => Err(MediaError::Ffmpeg("decoding video", e)),
                };
            }
        }
        self.decoder.send_eof().during("decoding video")
    }

    /// Turns less common pixel formats into one the renderer takes.
    fn convert(&mut self, raw: RawFrame) -> Result<RawFrame> {
        let format = raw.format();
        let target = match format {
            Pixel::YUV420P | Pixel::YUVJ420P | Pixel::NV12 | Pixel::RGBA => return Ok(raw),
            _ if is_rgb_or_transparent(format) => Pixel::RGBA,
            _ => Pixel::YUV420P,
        };
        let (width, height) = (raw.width(), raw.height());
        let reusable = self
            .converter
            .as_ref()
            .is_some_and(|(f, w, h, _)| (*f, *w, *h) == (format, width, height));
        if !reusable {
            let mut context = scaling::Context::get(
                format,
                width,
                height,
                target,
                width,
                height,
                scaling::Flags::BICUBIC | scaling::Flags::ACCURATE_RND,
            )
            .during("converting video")?;
            keep_colors(&mut context, &raw, target);
            self.converter = Some((format, width, height, Converter(context)));
        }
        let converter = &mut self.converter.as_mut().expect("just created").3;
        let mut out = RawFrame::empty();
        converter.0.run(&raw, &mut out).during("converting video")?;
        out.set_color_space(raw.color_space());
        out.set_color_range(raw.color_range());
        Ok(out)
    }
}

/// Keeps the range and color matrix through a conversion, where FFmpeg would
/// otherwise assume standard-definition colors.
pub(crate) fn keep_colors(context: &mut scaling::Context, raw: &RawFrame, target: Pixel) {
    let matrix = if uses_bt601(raw) {
        ffi::SWS_CS_ITU601
    } else {
        ffi::SWS_CS_ITU709
    };
    let full = i32::from(raw.color_range() == ffmpeg::color::Range::JPEG);
    let full_out = if is_rgb_or_transparent(target) {
        1
    } else {
        full
    };
    // SAFETY: the context is valid and the tables are static in FFmpeg.
    unsafe {
        let table = ffi::sws_getCoefficients(matrix);
        ffi::sws_setColorspaceDetails(
            context.as_mut_ptr(),
            table,
            full,
            table,
            full_out,
            0,
            1 << 16,
            1 << 16,
        );
    }
}

/// Which of the two color matrices a frame uses. Unlabelled video follows the
/// browser rule, which is what the original app's preview shows: standard
/// definition below 720 lines, high definition from there up.
pub(crate) fn uses_bt601(raw: &RawFrame) -> bool {
    use ffmpeg::color::Space::*;
    match raw.color_space() {
        BT709 => false,
        BT470BG | SMPTE170M | FCC => true,
        Unspecified => raw.height() < 720,
        _ => false,
    }
}

impl VideoFrame {
    /// A picture that is not from a file.
    pub fn new(raw: RawFrame) -> Self {
        Self {
            raw,
            time: 0.0,
            rotation: Rotation::None,
        }
    }

    /// Its own copy of the picture, to write to a file.
    pub fn copy(&self) -> RawFrame {
        self.raw.clone()
    }

    pub(crate) fn raw(&self) -> &RawFrame {
        &self.raw
    }

    pub fn width(&self) -> u32 {
        self.raw.width()
    }

    pub fn height(&self) -> u32 {
        self.raw.height()
    }

    pub fn layout(&self) -> PixelLayout {
        match self.raw.format() {
            Pixel::NV12 => PixelLayout::SemiPlanar,
            Pixel::RGBA => PixelLayout::Rgba,
            _ => PixelLayout::Planar,
        }
    }

    /// The bytes of one plane, and how many bytes apart its rows are.
    pub fn plane(&self, index: usize) -> (&[u8], usize) {
        (self.raw.data(index), self.raw.stride(index))
    }

    /// Width of a pixel compared with its height. Almost always 1.
    pub fn pixel_aspect(&self) -> f64 {
        aspect(self.raw.aspect_ratio())
    }

    /// Whether color samples sit between brightness samples, as in JPEG,
    /// rather than in line with every other one.
    pub fn has_centered_chroma(&self) -> bool {
        self.raw.chroma_location() == ffmpeg::chroma::Location::Center
    }

    pub fn uses_bt601(&self) -> bool {
        uses_bt601(&self.raw)
    }

    pub fn is_full_range(&self) -> bool {
        self.raw.color_range() == ffmpeg::color::Range::JPEG || self.raw.format() == Pixel::YUVJ420P
    }
}

fn is_rgb_or_transparent(format: Pixel) -> bool {
    // SAFETY: descriptors are static, and a missing one is null.
    unsafe {
        let descriptor = ffi::av_pix_fmt_desc_get(format.into());
        let flags =
            ffi::AV_PIX_FMT_FLAG_RGB | ffi::AV_PIX_FMT_FLAG_ALPHA | ffi::AV_PIX_FMT_FLAG_PAL;
        !descriptor.is_null() && (*descriptor).flags & flags as u64 != 0
    }
}

fn frame_bytes(raw: &RawFrame) -> usize {
    (0..raw.planes())
        .map(|p| raw.stride(p) * raw.plane_height(p) as usize)
        .sum()
}

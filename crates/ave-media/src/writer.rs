//! Encoding a finished video.

use std::ops::DerefMut;
use std::path::{Path, PathBuf};

use ffmpeg::format::{self, Pixel, context::Output, sample};
use ffmpeg::util::error::EAGAIN;
use ffmpeg::util::frame::{Audio as RawAudio, Video as RawFrame};
use ffmpeg::{ChannelLayout, Dictionary, Packet, Rational, codec, color, encoder, ffi};

use crate::error::{During, MediaError, Result};
use crate::sound::{SAMPLE_RATE, Sample};

const AUDIO_BITS: usize = 192_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Quality {
    High,
    #[default]
    Medium,
    Low,
}

/// Whether the Mac's video hardware compresses H.264 and HEVC. It is fast and
/// leaves the processor free. x264 is under the GPL, so the app for the Mac is
/// shipped without it. Other systems still need an encoder that can be shipped.
const APPLE: bool = cfg!(target_os = "macos");

/// The widest or tallest H.264 video that Apple's encoder takes. Larger ones
/// become HEVC, which goes up to 8192.
const MAX_H264_SIDE: u32 = 4096;

#[derive(Debug, Clone)]
pub struct OutputSettings {
    /// Both must be even.
    pub width: u32,
    pub height: u32,
    /// Frames per second, as a fraction.
    pub frame_rate: (i32, i32),
    pub quality: Quality,
    pub sound: bool,
}

/// Writes one video file. The file appears under its own name only once
/// [`MediaWriter::finish`] succeeds, so a failed export never replaces a good one.
pub struct MediaWriter {
    output: Output,
    video: Track<encoder::video::Encoder>,
    audio: Option<(Track<encoder::audio::Encoder>, SoundQueue)>,
    part: PartFile,
    next_frame: i64,
}

struct Track<E> {
    encoder: E,
    time_base: Rational,
    index: usize,
    stream_time_base: Rational,
}

/// Holds sound until there is a full frame of it to encode.
struct SoundQueue {
    format: format::Sample,
    frame_size: usize,
    waiting: Vec<Sample>,
    position: i64,
}

/// An unfinished file, deleted if it is never finished.
struct PartFile {
    part: PathBuf,
    path: PathBuf,
    finished: bool,
}

impl Drop for PartFile {
    fn drop(&mut self) {
        if !self.finished {
            let _ = std::fs::remove_file(&self.part);
        }
    }
}

impl MediaWriter {
    pub fn create(path: &Path, settings: &OutputSettings) -> Result<Self> {
        crate::init();
        let extension = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase);
        let webm = match extension.as_deref() {
            Some("mp4" | "mov" | "mkv") => false,
            Some("webm") => true,
            _ => return Err(MediaError::UnknownFormat(path.into())),
        };
        let mut name = path.file_name().unwrap_or_default().to_os_string();
        name.push(".part");
        let part = PartFile {
            part: path.with_file_name(name),
            path: path.into(),
            finished: false,
        };
        let container = match extension.as_deref().expect("checked above") {
            "mkv" => "matroska",
            same => same,
        };
        let mut output = format::output_as(&part.part, container)
            .map_err(|e| MediaError::Open(part.part.clone(), e))?;
        let global_header = output
            .format()
            .flags()
            .contains(format::Flags::GLOBAL_HEADER);

        let video = open_video(settings, webm, global_header)?;
        let audio = match settings.sound {
            true => Some(open_audio(webm, global_header)?),
            false => None,
        };
        let frame_rate = Rational(settings.frame_rate.0, settings.frame_rate.1);
        let video_base = frame_rate.invert();
        let audio_base = Rational(1, SAMPLE_RATE as i32);
        {
            let mut stream = output.add_stream_with(&video).during("starting the file")?;
            if video.id() == codec::Id::HEVC && matches!(container, "mp4" | "mov") {
                // QuickTime does not play HEVC under the name FFmpeg would use.
                // SAFETY: the stream was just added, and nothing else uses it.
                unsafe {
                    (*(*stream.as_mut_ptr()).codecpar).codec_tag = u32::from_le_bytes(*b"hvc1");
                }
            }
            stream.set_time_base(video_base);
            stream.set_avg_frame_rate(frame_rate);
        }
        if let Some(audio) = &audio {
            let mut stream = output.add_stream_with(audio).during("starting the file")?;
            stream.set_time_base(audio_base);
        }
        let mut options = Dictionary::new();
        if !webm {
            options.set("movflags", "+faststart");
        }
        output
            .write_header_with(options)
            .during("starting the file")?;

        let stream_base = |i: usize| output.stream(i).expect("just added").time_base();
        Ok(Self {
            video: Track {
                stream_time_base: stream_base(0),
                encoder: video,
                time_base: video_base,
                index: 0,
            },
            audio: audio.map(|encoder| {
                let queue = SoundQueue {
                    format: encoder.format(),
                    frame_size: (encoder.frame_size() as usize).max(1),
                    waiting: vec![],
                    position: 0,
                };
                let track = Track {
                    stream_time_base: stream_base(1),
                    encoder,
                    time_base: audio_base,
                    index: 1,
                };
                (track, queue)
            }),
            output,
            part,
            next_frame: 0,
        })
    }

    /// Adds the next frame, which must be `NV12` in BT.709 colors.
    pub fn write_frame(&mut self, frame: &mut RawFrame) -> Result<()> {
        let mut planar;
        let frame = if self.video.encoder.format() == Pixel::NV12 {
            frame
        } else {
            planar = separate_chroma(frame);
            &mut planar
        };
        frame.set_pts(Some(self.next_frame));
        frame.set_color_space(color::Space::BT709);
        frame.set_color_range(color::Range::MPEG);
        frame.set_color_primaries(color::Primaries::BT709);
        frame.set_color_transfer_characteristic(color::TransferCharacteristic::BT709);
        self.next_frame += 1;
        self.video
            .encoder
            .send_frame(frame)
            .during("encoding video")?;
        self.video.write(&mut self.output)
    }

    /// Adds the next stretch of sound. Does nothing in a file without sound.
    pub fn write_sound(&mut self, samples: &[Sample]) -> Result<()> {
        let Some((track, queue)) = &mut self.audio else {
            return Ok(());
        };
        queue.waiting.extend_from_slice(samples);
        while queue.waiting.len() >= queue.frame_size {
            queue.encode(track, queue.frame_size)?;
            track.write(&mut self.output)?;
        }
        Ok(())
    }

    /// Completes the file and gives it its real name.
    pub fn finish(mut self) -> Result<()> {
        if let Some((track, queue)) = &mut self.audio {
            if !queue.waiting.is_empty() {
                queue.encode(track, queue.waiting.len())?;
            }
            track.encoder.send_eof().during("encoding sound")?;
            track.write(&mut self.output)?;
        }
        self.video.encoder.send_eof().during("encoding video")?;
        self.video.write(&mut self.output)?;
        self.output.write_trailer().during("finishing the file")?;
        drop(self.output);
        std::fs::rename(&self.part.part, &self.part.path)?;
        self.part.finished = true;
        Ok(())
    }
}

impl<E> Track<E>
where
    E: DerefMut<Target: DerefMut<Target = encoder::Encoder>>,
{
    /// Writes whatever the encoder has ready.
    fn write(&mut self, output: &mut Output) -> Result<()> {
        let mut packet = Packet::empty();
        loop {
            match self.encoder.receive_packet(&mut packet) {
                Ok(()) => {}
                Err(ffmpeg::Error::Eof | ffmpeg::Error::Other { errno: EAGAIN }) => return Ok(()),
                Err(e) => return Err(MediaError::Ffmpeg("encoding", e)),
            }
            packet.set_stream(self.index);
            packet.rescale_ts(self.time_base, self.stream_time_base);
            packet
                .write_interleaved(output)
                .during("writing the file")?;
        }
    }
}

impl SoundQueue {
    /// Encodes the first `count` waiting samples.
    fn encode(&mut self, track: &mut Track<encoder::audio::Encoder>, count: usize) -> Result<()> {
        let mut raw = RawAudio::new(self.format, count, ChannelLayout::STEREO);
        raw.set_rate(SAMPLE_RATE);
        raw.set_pts(Some(self.position));
        let samples = self.waiting.drain(..count);
        if self.format == format::Sample::F32(sample::Type::Planar) {
            for (i, s) in samples.enumerate() {
                raw.plane_mut::<f32>(0)[i] = s[0];
                raw.plane_mut::<f32>(1)[i] = s[1];
            }
        } else {
            for (o, s) in raw.plane_mut::<(f32, f32)>(0).iter_mut().zip(samples) {
                *o = (s[0], s[1]);
            }
        }
        self.position += count as i64;
        track.encoder.send_frame(&raw).during("encoding sound")
    }
}

/// `NV12` to `YUV420P`.
fn separate_chroma(frame: &RawFrame) -> RawFrame {
    let (width, height) = (frame.width() as usize, frame.height() as usize);
    let mut out = RawFrame::new(Pixel::YUV420P, frame.width(), frame.height());
    let (from, to) = (frame.stride(0), out.stride(0));
    for y in 0..height {
        out.data_mut(0)[y * to..][..width].copy_from_slice(&frame.data(0)[y * from..][..width]);
    }
    for plane in 1..=2 {
        let (from, to) = (frame.stride(1), out.stride(plane));
        for y in 0..height / 2 {
            let pairs = frame.data(1)[y * from..][..width].as_chunks::<2>().0;
            let row = &mut out.data_mut(plane)[y * to..][..width / 2];
            for (o, pair) in row.iter_mut().zip(pairs) {
                *o = pair[plane - 1];
            }
        }
    }
    out
}

fn find(name: &'static str) -> Result<ffmpeg::Codec> {
    encoder::find_by_name(name).ok_or(MediaError::MissingEncoder(name))
}

fn open_video(
    settings: &OutputSettings,
    webm: bool,
    global_header: bool,
) -> Result<encoder::video::Encoder> {
    use Quality::*;
    let hevc = !webm && APPLE && settings.width.max(settings.height) > MAX_H264_SIDE;
    let codec = find(match () {
        () if webm => "libvpx-vp9",
        () if hevc => "hevc_videotoolbox",
        () if APPLE => "h264_videotoolbox",
        () => "libx264",
    })?;
    let mut video = codec::Context::new_with_codec(codec)
        .encoder()
        .video()
        .during("starting the video encoder")?;
    let frame_rate = Rational(settings.frame_rate.0, settings.frame_rate.1);
    video.set_width(settings.width);
    video.set_height(settings.height);
    video.set_format(if webm { Pixel::YUV420P } else { Pixel::NV12 });
    video.set_time_base(frame_rate.invert());
    video.set_frame_rate(Some(frame_rate));
    video.set_colorspace(color::Space::BT709);
    video.set_color_range(color::Range::MPEG);
    video.set_color_primaries(color::Primaries::BT709);
    video.set_color_transfer_characteristic(color::TransferCharacteristic::BT709);
    let mut flags = codec::Flags::empty();
    if global_header {
        flags |= codec::Flags::GLOBAL_HEADER;
    }

    let mut options = Dictionary::new();
    if webm {
        options.set(
            "crf",
            match settings.quality {
                High => "24",
                Medium => "31",
                Low => "37",
            },
        );
        options.set("b", "0");
        options.set("row-mt", "1");
        options.set("cpu-used", "4");
        options.set("deadline", "good");
    } else if !APPLE {
        options.set("preset", "medium");
        options.set(
            "crf",
            match settings.quality {
                High => "18",
                Medium => "23",
                Low => "28",
            },
        );
    } else {
        flags |= codec::Flags::QSCALE;
        let quality = match settings.quality {
            High => 75,
            Medium => 65,
            Low => 52,
        };
        video.set_global_quality(quality * ffi::FF_QP2LAMBDA);
        // Frequent enough to scrub through the result smoothly.
        video.set_gop((settings.frame_rate.0 / settings.frame_rate.1).max(1) as u32 * 4);
        options.set("profile", if hevc { "main" } else { "high" });
    }
    video.set_flags(flags);
    video
        .open_with(options)
        .during("starting the video encoder")
}

fn open_audio(webm: bool, global_header: bool) -> Result<encoder::audio::Encoder> {
    let codec = find(if webm { "libopus" } else { "aac" })?;
    let mut audio = codec::Context::new_with_codec(codec)
        .encoder()
        .audio()
        .during("starting the sound encoder")?;
    audio.set_rate(SAMPLE_RATE as i32);
    audio.set_format(format::Sample::F32(if webm {
        sample::Type::Packed
    } else {
        sample::Type::Planar
    }));
    audio.set_channel_layout(ChannelLayout::STEREO);
    audio.set_bit_rate(AUDIO_BITS);
    audio.set_time_base(Rational(1, SAMPLE_RATE as i32));
    if global_header {
        audio.set_flags(codec::Flags::GLOBAL_HEADER);
    }
    audio.open().during("starting the sound encoder")
}

/// An empty frame to draw into, as [`MediaWriter::write_frame`] needs it.
pub fn nv12_frame(width: u32, height: u32) -> RawFrame {
    RawFrame::new(Pixel::NV12, width, height)
}

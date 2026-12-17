//! Puts streams into a new file as they are, without encoding them again.

use std::io::{Read, Seek};
use std::ops::Range;
use std::path::{Path, PathBuf};

use ffmpeg::format::context::{Input, Output, StreamIo};
use ffmpeg::media::Type;
use ffmpeg::{Packet, Rational, codec, ffi, format};

use crate::error::{During, MediaError, Result, open};
use crate::probe::{start_time, video_stream};

/// Reads this much at once from something that is not a file.
const PIECE: usize = 1 << 16;

pub trait ReadSeek: Read + Seek + Send + 'static {}

impl<T: Read + Seek + Send + 'static> ReadSeek for T {}

/// Where picture or sound is.
pub enum Source {
    File(PathBuf),
    /// Anything else that can be read from any place.
    Reader(Box<dyn ReadSeek>),
}

struct Opened {
    input: Input,
    /// When its clock starts.
    start: f64,
    /// How far it was read.
    at: f64,
}

/// A stream that goes into the new file.
struct Taken {
    input: usize,
    stream: usize,
    is_video: bool,
    base: Rational,
    /// The same in the new file.
    new_base: Rational,
    /// When the clock of its input starts.
    start: f64,
    has_ended: bool,
}

impl Taken {
    fn time(&self, stamp: Option<i64>) -> Option<f64> {
        stamp.map(|t| t as f64 * f64::from(self.base) - self.start)
    }

    /// Adds a packet to the new file, whose clock starts at `begin`.
    fn write(
        &self,
        index: usize,
        mut packet: Packet,
        begin: f64,
        output: &mut Output,
    ) -> Result<()> {
        let offset = ((begin + self.start) / f64::from(self.base)).round() as i64;
        packet.set_pts(packet.pts().map(|t| t - offset));
        packet.set_dts(packet.dts().map(|t| t - offset));
        packet.rescale_ts(self.base, self.new_base);
        packet.set_stream(index);
        packet.set_position(-1);
        packet.write_interleaved(output).during("writing the file")
    }
}

/// Writes the picture and the sound of some sources into one file. With a
/// `span`, in seconds, only that part is read. A picture can only start with a
/// whole frame, so the file can start before that: the result tells how much.
/// `go_on` returns false to stop, which leaves nothing.
pub fn join(
    sources: Vec<Source>,
    span: Option<Range<f64>>,
    to: &Path,
    mut go_on: impl FnMut() -> bool,
) -> Result<Option<f64>> {
    let mut inputs = vec![];
    for source in sources {
        let input = start(source)?;
        inputs.push(Opened {
            start: start_time(&input),
            input,
            at: 0.0,
        });
    }
    let mut taken = choose(&inputs);
    if taken.is_empty() {
        return Err(MediaError::NoVideo(to.into()));
    }
    for (i, opened) in inputs.iter_mut().enumerate() {
        for mut stream in opened.input.streams_mut() {
            let this = (i, stream.index());
            if !taken.iter().any(|t| (t.input, t.stream) == this) {
                // SAFETY: the stream lives as long as its input.
                unsafe { (*stream.as_mut_ptr()).discard = ffi::AVDiscard::AVDISCARD_ALL };
            }
        }
        if let Some(span) = &span {
            let at = (span.start + opened.start) * f64::from(ffi::AV_TIME_BASE);
            let at = at.round() as i64;
            opened
                .input
                .seek(at, ..at + 1)
                .during("finding the start")?;
        }
    }
    let mut output = prepare(&inputs, &mut taken, to)?;

    // The picture decides where the new file starts.
    let mut begin = match &span {
        Some(_) if taken.iter().any(|t| t.is_video) => None,
        Some(span) => Some(span.start),
        None => Some(0.0),
    };
    let end = span.as_ref().map_or(f64::INFINITY, |s| s.end);
    let mut early = vec![];
    loop {
        if !go_on() {
            return Ok(None);
        }
        // The one that is behind, so that both stay close in the file.
        let is_open = |i: usize| taken.iter().any(|t| t.input == i && !t.has_ended);
        let next = (0..inputs.len()).filter(|i| is_open(*i));
        let next = next.min_by(|a, b| inputs[*a].at.total_cmp(&inputs[*b].at));
        let Some(i) = next else { break };
        let mut packet = Packet::empty();
        match packet.read(&mut inputs[i].input) {
            Ok(()) => {}
            Err(ffmpeg::Error::Eof) => {
                let its = taken.iter_mut().filter(|t| t.input == i);
                its.for_each(|t| t.has_ended = true);
                continue;
            }
            Err(e) => return Err(MediaError::Ffmpeg("reading", e)),
        }
        let this = (i, packet.stream());
        let Some(index) = taken.iter().position(|t| (t.input, t.stream) == this) else {
            continue;
        };
        let take = &mut taken[index];
        let Some(read) = take.time(packet.dts().or(packet.pts())) else {
            continue;
        };
        let shown = take.time(packet.pts()).unwrap_or(read);
        inputs[i].at = inputs[i].at.max(read);
        if read >= end {
            take.has_ended = true;
            continue;
        }
        let Some(begin) = begin else {
            if !take.is_video {
                early.push((index, packet, shown));
            } else if packet.is_key() {
                begin = Some(shown);
                take.write(index, packet, shown, &mut output)?;
                for (index, packet, time) in early.drain(..) {
                    if time >= shown {
                        taken[index].write(index, packet, shown, &mut output)?;
                    }
                }
            }
            continue;
        };
        if span.is_none() || shown >= begin {
            take.write(index, packet, begin, &mut output)?;
        }
    }
    output.write_trailer().during("finishing the file")?;
    let begin = begin.ok_or_else(|| MediaError::NoFrames(to.into()))?;
    Ok(Some(span.map_or(0.0, |s| (s.start - begin).max(0.0))))
}

fn start(source: Source) -> Result<Input> {
    let reader = match source {
        Source::File(path) => return open(&path),
        Source::Reader(reader) => reader,
    };
    crate::init();
    let io = StreamIo::from_read_seek_with_capacity(reader, PIECE);
    let io = io.during("starting to read")?;
    format::input_from_stream(io, None, None).during("reading what is there")
}

/// The picture of the first source that has one. The sound of the last, as a
/// picture can come with sound of its own that is not as good.
fn choose(inputs: &[Opened]) -> Vec<Taken> {
    let take = |input: usize, stream: ffmpeg::Stream, is_video: bool| Taken {
        input,
        stream: stream.index(),
        is_video,
        base: stream.time_base(),
        new_base: stream.time_base(),
        start: inputs[input].start,
        has_ended: false,
    };
    let all = || inputs.iter().enumerate();
    let video = all().find_map(|(i, o)| video_stream(&o.input).map(|s| take(i, s, true)));
    let sound = |(i, o): (usize, &Opened)| {
        let stream = o.input.streams().best(Type::Audio)?;
        Some(take(i, stream, false))
    };
    let audio = all().rev().find_map(sound);
    video.into_iter().chain(audio).collect()
}

fn prepare(inputs: &[Opened], taken: &mut [Taken], to: &Path) -> Result<Output> {
    let output = format::output(to);
    let mut output = output.map_err(|e| MediaError::Open(to.into(), e))?;
    let is_mp4 = to.extension().is_some_and(|e| e == "mp4" || e == "mov");
    for take in &*taken {
        let from = inputs[take.input].input.stream(take.stream);
        let from = from.expect("it was just chosen");
        let stream = output.add_stream(None::<ffmpeg::Codec>);
        let mut stream = stream.during("starting the file")?;
        stream.set_parameters(from.parameters());
        stream.set_time_base(take.base);
        stream.set_avg_frame_rate(from.avg_frame_rate());
        let is_hevc = from.parameters().id() == codec::Id::HEVC;
        // Every format has its own names for codecs. QuickTime does not play
        // HEVC under the one that FFmpeg would use.
        let tag = match is_hevc && is_mp4 {
            true => u32::from_le_bytes(*b"hvc1"),
            false => 0,
        };
        // SAFETY: the stream was just added, and nothing else uses it.
        unsafe { (*(*stream.as_mut_ptr()).codecpar).codec_tag = tag };
    }
    output.write_header().during("starting the file")?;
    for (i, take) in taken.iter_mut().enumerate() {
        take.new_base = output.stream(i).expect("just added").time_base();
    }
    Ok(output)
}

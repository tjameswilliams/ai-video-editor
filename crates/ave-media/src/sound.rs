//! Reading sound from a file at any position, as 48 kHz stereo.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};

use ffmpeg::format::{context::Input, sample};
use ffmpeg::software::resampling;
use ffmpeg::util::error::EAGAIN;
use ffmpeg::util::frame::Audio as RawAudio;
use ffmpeg::{ChannelLayout, codec, decoder, ffi, media};

use crate::error::{During, MediaError, Result, open};
use crate::probe::start_time;

pub const SAMPLE_RATE: u32 = 48_000;

/// Left and right.
pub type Sample = [f32; 2];

/// Kept behind the read position, for callers that step back a little.
const KEEP: usize = SAMPLE_RATE as usize;
/// Compressed sound needs a moment to settle after a seek.
const PREROLL: i64 = SAMPLE_RATE as i64 / 10;
/// Reading on is faster than seeking for jumps shorter than this.
const READ_ON: i64 = SAMPLE_RATE as i64 * 2;
/// Timestamps wobble a little in many files. Further off than this means the
/// file really has a gap, or repeats itself.
const WOBBLE: i64 = SAMPLE_RATE as i64 / 50;

const FORMAT: ffmpeg::format::Sample = ffmpeg::format::Sample::F32(sample::Type::Packed);

pub struct SoundReader {
    path: PathBuf,
    input: Input,
    decoder: decoder::Audio,
    stream: usize,
    time_base: f64,
    start: f64,
    resampler: Option<(InputFormat, resampling::Context)>,
    samples: VecDeque<Sample>,
    /// Position of the first sample in `samples`.
    first: i64,
    from_start: bool,
    finished: bool,
}

/// Writes the sound of a file between two times as a WAV file.
pub fn save_sound(from: &Path, span: Range<f64>, to: &Path) -> Result<()> {
    const BLOCK: usize = 1 << 14;
    let mut reader = SoundReader::open(from)?;
    let position = |time: f64| (time.max(0.0) * f64::from(SAMPLE_RATE)).round() as i64;
    let (mut at, end) = (position(span.start), position(span.end));
    let mut file = SoundWriter::create(to)?;
    let mut block = vec![[0.0; 2]; BLOCK];
    while at < end {
        let block = &mut block[..BLOCK.min((end - at) as usize)];
        reader.read(at, block)?;
        file.write(block)?;
        at += block.len() as i64;
    }
    file.finish()
}

/// Writes a WAV file in stereo, with two bytes for each sample.
pub struct SoundWriter {
    file: BufWriter<File>,
    bytes: u64,
}

impl SoundWriter {
    pub fn create(path: &Path) -> Result<Self> {
        let mut writer = Self {
            file: BufWriter::new(File::create(path)?),
            bytes: 0,
        };
        writer.write_header()?;
        Ok(writer)
    }

    fn write_header(&mut self) -> Result<()> {
        // The format has no room for more than this. Readers then go on to the
        // end of the file.
        let bytes = u32::try_from(self.bytes).unwrap_or(u32::MAX);
        let file = &mut self.file;
        file.write_all(b"RIFF")?;
        file.write_all(&bytes.saturating_add(36).to_le_bytes())?;
        file.write_all(b"WAVEfmt ")?;
        file.write_all(&16u32.to_le_bytes())?;
        for half in [1u16, 2] {
            file.write_all(&half.to_le_bytes())?;
        }
        file.write_all(&SAMPLE_RATE.to_le_bytes())?;
        file.write_all(&(SAMPLE_RATE * 4).to_le_bytes())?;
        for half in [4u16, 16] {
            file.write_all(&half.to_le_bytes())?;
        }
        file.write_all(b"data")?;
        file.write_all(&bytes.to_le_bytes())?;
        Ok(())
    }

    pub fn write(&mut self, samples: &[Sample]) -> Result<()> {
        for value in samples.iter().flatten() {
            let value = (value.clamp(-1.0, 1.0) * f32::from(i16::MAX)).round() as i16;
            self.file.write_all(&value.to_le_bytes())?;
        }
        self.bytes += samples.len() as u64 * 4;
        Ok(())
    }

    /// Completes the file, which now knows how long it is.
    pub fn finish(mut self) -> Result<()> {
        self.file.seek(SeekFrom::Start(0))?;
        self.write_header()?;
        self.file.flush()?;
        Ok(())
    }
}

type InputFormat = (ffmpeg::format::Sample, u32, u16);

impl SoundReader {
    pub fn open(path: &Path) -> Result<Self> {
        let mut input = open(path)?;
        let stream = input
            .streams()
            .best(media::Type::Audio)
            .ok_or_else(|| MediaError::NoAudio(path.into()))?;
        let mut decoder = codec::Context::from_parameters(stream.parameters())
            .during("opening sound")?
            .decoder();
        decoder.set_packet_time_base(stream.time_base());
        let (index, time_base) = (stream.index(), f64::from(stream.time_base()));
        read_only(&mut input, index);
        Ok(Self {
            path: path.into(),
            stream: index,
            time_base,
            start: start_time(&input),
            decoder: decoder.audio().during("opening sound")?,
            input,
            resampler: None,
            samples: VecDeque::new(),
            first: 0,
            from_start: true,
            finished: false,
        })
    }

    /// Fills `out` with the sound from `position`, counted in samples at
    /// [`SAMPLE_RATE`] from the start of the file. Outside the file is silence.
    pub fn read(&mut self, position: i64, out: &mut [Sample]) -> Result<()> {
        let end = position + out.len() as i64;
        let behind = position < self.first && !self.from_start;
        if behind || !self.finished && position > self.end() + READ_ON {
            self.seek(position)?;
        }
        while !self.finished && self.end() < end {
            let unused = (position - self.first - KEEP as i64).clamp(0, self.samples.len() as i64);
            if unused > 0 {
                self.samples.drain(..unused as usize);
                self.first += unused;
                self.from_start = false;
            }
            self.decode_next()?;
        }
        out.fill([0.0; 2]);
        let from = position.max(self.first);
        let to = end.min(self.end());
        if from < to {
            let range = (from - self.first) as usize..(to - self.first) as usize;
            let target = &mut out[(from - position) as usize..];
            for (o, s) in target.iter_mut().zip(self.samples.range(range)) {
                *o = *s;
            }
        }
        Ok(())
    }

    /// Where the sound ends. Only known once everything before it has been read.
    pub(crate) fn known_end(&self) -> Option<i64> {
        self.finished.then(|| self.end())
    }

    fn end(&self) -> i64 {
        self.first + self.samples.len() as i64
    }

    fn seek(&mut self, position: i64) -> Result<()> {
        self.samples.clear();
        self.resampler = None;
        self.finished = false;
        let from = (position - PREROLL).max(0);
        let seconds = from as f64 / f64::from(SAMPLE_RATE) + self.start;
        let target = (seconds * f64::from(ffi::AV_TIME_BASE)) as i64;
        self.from_start = from == 0 || self.input.seek(target, ..target).is_err();
        if self.from_start {
            self.input = open(&self.path)?;
            read_only(&mut self.input, self.stream);
        }
        self.first = from;
        self.decoder.flush();
        Ok(())
    }

    fn decode_next(&mut self) -> Result<()> {
        let mut raw = RawAudio::empty();
        loop {
            match self.decoder.receive_frame(&mut raw) {
                Ok(()) => break,
                Err(ffmpeg::Error::Eof) => {
                    self.finished = true;
                    return self.drain_resampler();
                }
                Err(ffmpeg::Error::Other { errno: EAGAIN }) => self.send_packet()?,
                Err(ffmpeg::Error::InvalidData) => {}
                Err(e) => return Err(MediaError::Ffmpeg("decoding sound", e)),
            }
        }
        if raw.samples() == 0 {
            return Ok(());
        }
        if let Some(t) = raw.timestamp() {
            let seconds = t as f64 * self.time_base - self.start;
            self.line_up((seconds * f64::from(SAMPLE_RATE)).round() as i64)?;
        }
        self.resample(raw)
    }

    /// Makes the next decoded sample land at `position`.
    fn line_up(&mut self, position: i64) -> Result<()> {
        let waiting = self.resampler.as_ref().map_or(0, |(_, r)| {
            // SAFETY: the context is valid.
            unsafe { ffi::swr_get_delay(r.as_ptr().cast_mut(), i64::from(SAMPLE_RATE)) }
        });
        let drift = position - (self.end() + waiting);
        if self.samples.is_empty() && self.resampler.is_none() {
            self.first = position;
        } else if drift.abs() > WOBBLE {
            self.drain_resampler()?;
            let length = (position - self.first).max(0) as usize;
            self.samples.resize(length, [0.0; 2]);
        }
        Ok(())
    }

    fn resample(&mut self, mut raw: RawAudio) -> Result<()> {
        let layout = match raw.channel_layout() {
            layout if layout.is_empty() => ChannelLayout::default(i32::from(raw.channels())),
            layout => layout,
        };
        raw.set_channel_layout(layout);
        let format = (raw.format(), raw.rate(), raw.channels());
        if self.resampler.as_ref().is_none_or(|(f, _)| *f != format) {
            self.drain_resampler()?;
            let context = resampling::Context::get(
                raw.format(),
                layout,
                raw.rate(),
                FORMAT,
                ChannelLayout::STEREO,
                SAMPLE_RATE,
            )
            .during("converting sound")?;
            self.resampler = Some((format, context));
        }
        let room = raw.samples() as u64 * u64::from(SAMPLE_RATE) / u64::from(raw.rate()) + 256;
        let mut out = RawAudio::new(FORMAT, room as usize, ChannelLayout::STEREO);
        let (_, resampler) = self.resampler.as_mut().expect("just created");
        resampler.run(&raw, &mut out).during("converting sound")?;
        self.keep(&out);
        Ok(())
    }

    /// Takes the last few samples out of the resampler.
    fn drain_resampler(&mut self) -> Result<()> {
        if let Some((_, mut resampler)) = self.resampler.take() {
            let mut out = RawAudio::new(FORMAT, 4096, ChannelLayout::STEREO);
            resampler.flush(&mut out).during("converting sound")?;
            self.keep(&out);
        }
        Ok(())
    }

    fn keep(&mut self, out: &RawAudio) {
        self.samples
            .extend(out.plane::<(f32, f32)>(0).iter().map(|(l, r)| [*l, *r]));
    }

    fn send_packet(&mut self) -> Result<()> {
        for (stream, packet) in self.input.packets() {
            if stream.index() == self.stream {
                return match self.decoder.send_packet(&packet) {
                    Ok(()) | Err(ffmpeg::Error::InvalidData) => Ok(()),
                    Err(e) => Err(MediaError::Ffmpeg("decoding sound", e)),
                };
            }
        }
        self.decoder.send_eof().during("decoding sound")
    }
}

/// Turns sound at [`SAMPLE_RATE`] into another rate, such as the one the
/// speakers are set to. Make a new one to start somewhere else.
pub struct RateChanger {
    context: resampling::Context,
    rate: u32,
}

impl RateChanger {
    pub fn new(rate: u32) -> Result<Self> {
        let stereo = ChannelLayout::STEREO;
        let context = resampling::Context::get(FORMAT, stereo, SAMPLE_RATE, FORMAT, stereo, rate)
            .during("converting sound")?;
        Ok(Self { context, rate })
    }

    /// Adds `sound` to `out` at the new rate. The last few samples come out
    /// with the next call, or with [`Self::finish`].
    pub fn change(&mut self, sound: &[Sample], out: &mut Vec<Sample>) -> Result<()> {
        let mut raw = RawAudio::new(FORMAT, sound.len(), ChannelLayout::STEREO);
        raw.set_rate(SAMPLE_RATE);
        let plane = raw.plane_mut::<(f32, f32)>(0);
        for (to, [left, right]) in plane.iter_mut().zip(sound) {
            *to = (*left, *right);
        }
        let room = sound.len() as u64 * u64::from(self.rate) / u64::from(SAMPLE_RATE) + 256;
        let mut changed = RawAudio::new(FORMAT, room as usize, ChannelLayout::STEREO);
        self.context
            .run(&raw, &mut changed)
            .during("converting sound")?;
        out.extend(changed.plane::<(f32, f32)>(0).iter().map(|(l, r)| [*l, *r]));
        Ok(())
    }

    /// Adds what is still held back to `out`.
    pub fn finish(&mut self, out: &mut Vec<Sample>) -> Result<()> {
        let mut changed = RawAudio::new(FORMAT, 4096, ChannelLayout::STEREO);
        self.context
            .flush(&mut changed)
            .during("converting sound")?;
        out.extend(changed.plane::<(f32, f32)>(0).iter().map(|(l, r)| [*l, *r]));
        Ok(())
    }
}

/// Passes over the other streams, so that sound is not held up by reading a
/// large picture off the disk.
fn read_only(input: &mut Input, index: usize) {
    for mut stream in input.streams_mut().filter(|s| s.index() != index) {
        // SAFETY: the stream belongs to the input, which is borrowed mutably.
        unsafe { (*stream.as_mut_ptr()).discard = ffi::AVDiscard::AVDISCARD_ALL };
    }
}

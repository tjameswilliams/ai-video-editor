//! Preparing the sound of a file for services that write down what is said.

use std::path::Path;

use ffmpeg::format::{self, sample};
use ffmpeg::software::resampling;
use ffmpeg::util::error::EAGAIN;
use ffmpeg::util::frame::Audio as RawAudio;
use ffmpeg::{ChannelLayout, Packet, Rational, codec, encoder};

use crate::error::{During, MediaError, Result};
use crate::sound::{SAMPLE_RATE, Sample, SoundReader};

/// What models for speech use themselves, so more would be wasted.
const RATE: u32 = 16_000;
/// Samples of the file for each one that is kept.
const STEP: i64 = (SAMPLE_RATE / RATE) as i64;
/// Services take files up to 25 MB, which is 13 minutes if nothing can be
/// compressed.
const LONGEST: usize = 600 * RATE as usize;
/// How far before the longest length a part can end, to not cut a word.
const SEARCH: usize = 60 * RATE as usize;
/// The moment of quiet to look for.
const MOMENT: usize = RATE as usize * 3 / 10;
/// Below this, about -54 dB, nothing is said. Models make up words for silence.
const SILENT: i16 = 65;

/// Reads the sound of a file in parts that are short enough to send.
pub struct SpeechReader {
    reader: SoundReader,
    /// Where the next part starts, in samples at [`RATE`].
    position: i64,
    is_over: bool,
}

/// A part of a file's sound, in seconds of the file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpeechPart {
    pub start: f64,
    pub end: f64,
    /// There is nothing in it, so nothing was saved.
    pub is_silent: bool,
}

impl SpeechReader {
    pub fn open(path: &Path) -> Result<Self> {
        Ok(Self {
            reader: SoundReader::open(path)?,
            position: 0,
            is_over: false,
        })
    }

    /// Saves the next part as a FLAC file: small, exact in time, and known to
    /// every service. Returns `None` after the last part, and also if `go_on`
    /// says to stop.
    pub fn next(&mut self, to: &Path, go_on: impl Fn() -> bool) -> Result<Option<SpeechPart>> {
        let mut samples = vec![];
        let mut converter = Converter::new()?;
        let mut block = vec![[0.0; 2]; SAMPLE_RATE as usize];
        while !self.is_over && samples.len() < LONGEST {
            if !go_on() {
                return Ok(None);
            }
            let at = (self.position + converter.taken) * STEP;
            self.reader.read(at, &mut block)?;
            let mut sound = block.as_slice();
            if let Some(end) = self
                .reader
                .known_end()
                .filter(|e| *e <= at + sound.len() as i64)
            {
                sound = &sound[..(end - at).max(0) as usize];
                self.is_over = true;
            }
            converter.add(sound, &mut samples)?;
        }
        converter.finish(&mut samples)?;
        if samples.is_empty() {
            return Ok(None);
        }
        if !self.is_over {
            samples.truncate(LONGEST);
            samples.truncate(quietest(&samples));
        }
        let seconds = |position: i64| position as f64 / f64::from(RATE);
        let start = self.position;
        self.position += samples.len() as i64;
        let is_silent = samples
            .iter()
            .all(|s| s.unsigned_abs() < SILENT.unsigned_abs());
        if !is_silent {
            save(&samples, to)?;
        }
        Ok(Some(SpeechPart {
            start: seconds(start),
            end: seconds(self.position),
            is_silent,
        }))
    }
}

/// The middle of the quietest moment near the end.
fn quietest(samples: &[i16]) -> usize {
    let from = samples.len().saturating_sub(SEARCH);
    let moments = samples[from..].as_chunks::<MOMENT>().0.iter().enumerate();
    let loudness = |moment: &[i16]| -> i64 { moment.iter().map(|s| i64::from(*s).pow(2)).sum() };
    // The last one if several are the same, for longer parts.
    let quietest = moments
        .rev()
        .min_by_key(|(_, moment)| loudness(&moment[..]));
    quietest.map_or(samples.len(), |(i, _)| from + i * MOMENT + MOMENT / 2)
}

/// Makes sound mono with fewer samples.
struct Converter {
    context: resampling::Context,
    /// How many samples at [`RATE`] it was given.
    taken: i64,
}

const FROM: format::Sample = format::Sample::F32(sample::Type::Packed);
const TO: format::Sample = format::Sample::I16(sample::Type::Packed);

impl Converter {
    fn new() -> Result<Self> {
        let mono = ChannelLayout::MONO;
        let context = resampling::Context::get(FROM, mono, SAMPLE_RATE, TO, mono, RATE);
        Ok(Self {
            context: context.during("converting sound")?,
            taken: 0,
        })
    }

    fn add(&mut self, sound: &[Sample], to: &mut Vec<i16>) -> Result<()> {
        if sound.is_empty() {
            return Ok(());
        }
        let mut raw = RawAudio::new(FROM, sound.len(), ChannelLayout::MONO);
        raw.set_rate(SAMPLE_RATE);
        for (o, [left, right]) in raw.plane_mut::<f32>(0).iter_mut().zip(sound) {
            *o = f32::midpoint(*left, *right);
        }
        let mut out = RawAudio::new(TO, sound.len() / STEP as usize + 256, ChannelLayout::MONO);
        self.context
            .run(&raw, &mut out)
            .during("converting sound")?;
        to.extend_from_slice(out.plane::<i16>(0));
        self.taken += sound.len() as i64 / STEP;
        Ok(())
    }

    fn finish(&mut self, to: &mut Vec<i16>) -> Result<()> {
        if self.taken == 0 {
            return Ok(());
        }
        let mut out = RawAudio::new(TO, 4096, ChannelLayout::MONO);
        self.context.flush(&mut out).during("converting sound")?;
        to.extend_from_slice(out.plane::<i16>(0));
        Ok(())
    }
}

fn save(samples: &[i16], to: &Path) -> Result<()> {
    let during = "saving sound";
    let codec = encoder::find(codec::Id::FLAC).ok_or(MediaError::MissingEncoder("FLAC"))?;
    let mut output = format::output_as(to, "flac").map_err(|e| MediaError::Open(to.into(), e))?;
    let mut audio = codec::Context::new_with_codec(codec)
        .encoder()
        .audio()
        .during(during)?;
    let time_base = Rational(1, RATE as i32);
    audio.set_rate(RATE as i32);
    audio.set_format(TO);
    audio.set_channel_layout(ChannelLayout::MONO);
    audio.set_time_base(time_base);
    let mut encoder = audio.open().during(during)?;
    output.add_stream_with(&encoder).during(during)?;
    output.write_header().during(during)?;
    let mut packet = Packet::empty();
    let mut write = |encoder: &mut encoder::audio::Encoder| -> Result<()> {
        loop {
            match encoder.receive_packet(&mut packet) {
                Ok(()) => {}
                Err(ffmpeg::Error::Eof | ffmpeg::Error::Other { errno: EAGAIN }) => return Ok(()),
                Err(e) => return Err(MediaError::Ffmpeg(during, e)),
            }
            packet.set_stream(0);
            packet.write_interleaved(&mut output).during(during)?;
        }
    };
    let size = (encoder.frame_size() as usize).max(1);
    for (i, frame) in samples.chunks(size).enumerate() {
        let mut raw = RawAudio::new(TO, frame.len(), ChannelLayout::MONO);
        raw.set_rate(RATE);
        raw.set_pts(Some((i * size) as i64));
        raw.plane_mut::<i16>(0).copy_from_slice(frame);
        encoder.send_frame(&raw).during(during)?;
        write(&mut encoder)?;
    }
    encoder.send_eof().during(during)?;
    write(&mut encoder)?;
    output.write_trailer().during(during)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parts_end_where_it_is_quiet() {
        let mut samples = vec![1000i16; SEARCH * 2];
        assert_eq!(quietest(&samples), SEARCH * 2 - MOMENT / 2);
        // Quiet before the last minute does not count.
        samples[..SEARCH].fill(0);
        let quiet = SEARCH + 10 * MOMENT;
        samples[quiet..quiet + MOMENT].fill(3);
        assert_eq!(quietest(&samples), quiet + MOMENT / 2);
    }
}

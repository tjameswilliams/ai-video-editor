//! Writes what a camera and a microphone give to a file.
//!
//! Cameras do not keep to a steady pace, and files in which every picture has
//! the same length are the easiest to edit. So each place in the file gets the
//! picture that was the newest at that time, and sound goes where its own time
//! says.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use ave_core::time::FrameRate;
use ave_media::{
    MediaError, MediaWriter, OutputSettings, Quality, SAMPLE_RATE, Sample, SoundWriter, VideoFrame,
};

/// Sound further off than this has a gap, or comes twice. Less is the clocks of
/// the equipment wobbling.
const WOBBLE: i64 = SAMPLE_RATE as i64 / 50;
/// How long to wait for the last of the sound and pictures.
const PATIENCE: Duration = Duration::from_millis(700);

/// A finished recording. The file is deleted when this is dropped.
#[derive(Debug)]
pub struct Take {
    pub path: PathBuf,
    pub seconds: f64,
    /// None when it is only sound.
    pub size: Option<(u32, u32)>,
}

impl Drop for Take {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub(crate) struct Plan {
    /// Without an ending, as that depends on what is in the file.
    pub path: PathBuf,
    pub frame_rate: f64,
    pub has_sound: bool,
    /// The picture on screen when the recording starts. None records only sound.
    pub picture: Option<Arc<VideoFrame>>,
    pub start: f64,
    /// Pictures that were sent but not looked at yet.
    pub waiting: Arc<AtomicUsize>,
}

pub(crate) enum Arrived {
    Picture(f64, Arc<VideoFrame>),
    Sound(f64, Vec<Sample>),
    /// The recording ends at this time.
    End(f64),
}

/// Writes everything that arrives until the end.
pub(crate) fn write(plan: Plan, arrivals: &Receiver<Arrived>) -> Result<Take, MediaError> {
    let waiting = plan.waiting.clone();
    let mut writer = Writer::create(plan)?;
    let mut end: Option<(f64, Instant)> = None;
    loop {
        let wait = end.map_or(Duration::MAX, |(_, until)| {
            until.saturating_duration_since(Instant::now())
        });
        let arrived = match end {
            None => arrivals.recv().map_err(|_| RecvTimeoutError::Disconnected),
            Some(_) => arrivals.recv_timeout(wait),
        };
        match arrived {
            Ok(Arrived::Picture(time, picture)) => {
                writer.picture(time, picture)?;
                // The count starts over with each recording, and may miss one.
                let _ =
                    waiting.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_sub(1));
            }
            Ok(Arrived::Sound(time, samples)) => writer.sound(time, &samples, end.map(|e| e.0))?,
            Ok(Arrived::End(time)) => end = Some((time, Instant::now() + PATIENCE)),
            Err(_) => break,
        }
        if let Some((end, _)) = end
            && writer.is_complete(end)
        {
            break;
        }
    }
    // Without an end nobody waits for the file any more.
    match end {
        Some((end, _)) => writer.finish(end),
        None => Err(MediaError::Io(std::io::ErrorKind::Interrupted.into())),
    }
}

enum File {
    Video(Box<MediaWriter>),
    Sound(SoundWriter),
}

struct Writer {
    file: File,
    path: PathBuf,
    size: Option<(u32, u32)>,
    start: f64,
    rate: f64,
    has_sound: bool,
    /// What is written so far.
    frames: i64,
    samples: i64,
    newest: Option<Arc<VideoFrame>>,
    /// When the last picture was seen.
    seen: f64,
    /// Up to when sound arrived.
    heard: f64,
    /// Deletes the file if it is never finished.
    unfinished: Option<Unfinished>,
}

struct Unfinished(PathBuf);

impl Drop for Unfinished {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

impl Writer {
    fn create(plan: Plan) -> Result<Self, MediaError> {
        let rate = FrameRate::new(plan.frame_rate);
        let size = plan.picture.as_ref().map(|p| (p.width(), p.height()));
        let path = with_ending(&plan.path, if size.is_some() { "mp4" } else { "wav" });
        let file = match size {
            None => File::Sound(SoundWriter::create(&path)?),
            Some((width, height)) => {
                let settings = OutputSettings {
                    width,
                    height,
                    frame_rate: (rate.frames, rate.seconds),
                    quality: Quality::High,
                    sound: plan.has_sound,
                };
                File::Video(Box::new(MediaWriter::create(&path, &settings)?))
            }
        };
        Ok(Self {
            file,
            unfinished: Some(Unfinished(path.clone())),
            path,
            size,
            start: plan.start,
            rate: 1.0 / rate.time_of(1),
            has_sound: plan.has_sound,
            frames: 0,
            samples: 0,
            newest: plan.picture,
            seen: f64::MIN,
            heard: f64::MIN,
        })
    }

    fn picture(&mut self, time: f64, picture: Arc<VideoFrame>) -> Result<(), MediaError> {
        if Some((picture.width(), picture.height())) != self.size {
            return Ok(());
        }
        // Until then the one before it was the newest.
        self.write_pictures(((time - self.start) * self.rate).round() as i64)?;
        self.newest = Some(picture);
        self.seen = time;
        Ok(())
    }

    fn write_pictures(&mut self, until: i64) -> Result<(), MediaError> {
        let (File::Video(writer), Some(picture)) = (&mut self.file, &self.newest) else {
            return Ok(());
        };
        while self.frames < until {
            writer.write_frame(&mut picture.copy())?;
            self.frames += 1;
        }
        Ok(())
    }

    /// Adds sound up to the end of the recording, if that is known.
    fn sound(&mut self, time: f64, samples: &[Sample], end: Option<f64>) -> Result<(), MediaError> {
        self.heard = time + samples.len() as f64 / f64::from(SAMPLE_RATE);
        let ahead = self.sample_at(time) - self.samples;
        let is_first = self.samples == 0;
        let mut samples = samples;
        if ahead > WOBBLE || is_first && ahead > 0 {
            self.write_silence(ahead)?;
        } else if ahead < -WOBBLE || is_first {
            let twice = samples.len().min(ahead.unsigned_abs() as usize);
            samples = &samples[twice..];
        }
        if let Some(end) = end {
            let left = (self.sample_at(end) - self.samples).max(0) as usize;
            samples = &samples[..samples.len().min(left)];
        }
        self.write_sound(samples)
    }

    fn sample_at(&self, time: f64) -> i64 {
        ((time - self.start) * f64::from(SAMPLE_RATE)).round() as i64
    }

    fn write_silence(&mut self, mut count: i64) -> Result<(), MediaError> {
        const BLOCK: i64 = 4096;
        while count > 0 {
            let block = count.min(BLOCK);
            self.write_sound(&vec![[0.0; 2]; block as usize])?;
            count -= block;
        }
        Ok(())
    }

    fn write_sound(&mut self, samples: &[Sample]) -> Result<(), MediaError> {
        self.samples += samples.len() as i64;
        match &mut self.file {
            File::Video(writer) => writer.write_sound(samples),
            File::Sound(writer) => writer.write(samples),
        }
    }

    /// Whether everything up to the end of the recording is there.
    fn is_complete(&self, end: f64) -> bool {
        let pictures = self.size.is_none() || self.seen >= end;
        pictures && (!self.has_sound || self.heard >= end)
    }

    fn finish(mut self, end: f64) -> Result<Take, MediaError> {
        let frames = (((end - self.start) * self.rate).round() as i64).max(1);
        self.write_pictures(frames)?;
        let seconds = match self.size {
            Some(_) => self.frames as f64 / self.rate,
            None => (end - self.start).max(0.1),
        };
        if self.has_sound {
            let all = (seconds * f64::from(SAMPLE_RATE)).round() as i64;
            self.write_silence(all - self.samples)?;
        }
        match self.file {
            File::Video(writer) => writer.finish()?,
            File::Sound(writer) => writer.finish()?,
        }
        // From here on the recording looks after its file.
        std::mem::forget(self.unfinished.take());
        Ok(Take {
            path: self.path,
            seconds,
            size: self.size,
        })
    }
}

fn with_ending(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".");
    name.push(ending);
    path.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::channel;

    use ave_media::{CameraPicture, FrameReader, SoundReader, probe, upright};

    use super::*;

    const RATE: f64 = SAMPLE_RATE as f64;

    fn gray(value: u8) -> Arc<VideoFrame> {
        let picture = CameraPicture {
            size: (64, 64),
            luma: (&[value; 64 * 64], 64),
            chroma: (&[128; 64 * 32], 64),
            bt601: false,
        };
        Arc::new(VideoFrame::new(upright(&picture, Default::default())))
    }

    /// Records what `arrives`, which starts at second 100.
    fn record(picture: bool, has_sound: bool, arrives: Vec<Arrived>) -> (Take, tempfile::TempDir) {
        let folder = tempfile::tempdir().unwrap();
        let plan = Plan {
            path: folder.path().join("A take"),
            frame_rate: 10.0,
            has_sound,
            picture: picture.then(|| gray(40)),
            start: 100.0,
            waiting: Arc::default(),
        };
        let (send, arrivals) = channel();
        arrives.into_iter().for_each(|a| send.send(a).unwrap());
        (write(plan, &arrivals).unwrap(), folder)
    }

    /// The brightness of every frame in the file, to the nearest ten.
    fn brightness(take: &Take) -> Vec<u8> {
        let frames = (take.seconds * 10.0).round() as u32;
        let mut reader = FrameReader::open(&take.path).unwrap();
        let mut at = |frame: u32| {
            let frame = reader.frame_at(f64::from(frame) / 10.0 + 0.05).unwrap();
            let (bytes, stride) = frame.plane(0);
            ((f64::from(bytes[32 * stride + 32]) / 10.0).round() * 10.0) as u8
        };
        (0..frames).map(&mut at).collect()
    }

    /// Where sound is heard, in hundredths of a second.
    fn heard(take: &Take) -> Vec<usize> {
        let mut reader = SoundReader::open(&take.path).unwrap();
        let mut samples = vec![[0.0; 2]; (take.seconds * RATE) as usize];
        reader.read(0, &mut samples).unwrap();
        let parts = samples.chunks(480).map(|part| part[240][0] > 0.25);
        let parts: Vec<bool> = parts.collect();
        (1..parts.len())
            .filter(|&i| parts[i] != parts[i - 1])
            .collect()
    }

    fn tone(from: f64, to: f64) -> Arrived {
        Arrived::Sound(from, vec![[0.5; 2]; ((to - from) * RATE).round() as usize])
    }

    #[test]
    fn every_frame_gets_the_newest_picture() {
        let (take, _folder) = record(
            true,
            false,
            vec![
                // From before the recording, and not on time.
                Arrived::Picture(99.9, gray(50)),
                Arrived::Picture(100.02, gray(60)),
                // Two for one place, and then none for a while.
                Arrived::Picture(100.18, gray(70)),
                Arrived::Picture(100.22, gray(80)),
                Arrived::Picture(100.5, gray(90)),
                Arrived::End(100.8),
            ],
        );
        assert_eq!(brightness(&take), [60, 60, 80, 80, 80, 90, 90, 90]);
        let video = probe(&take.path).unwrap();
        assert!(video.audio.is_none());
        assert_eq!((take.seconds, take.size), (0.8, Some((64, 64))));
    }

    #[test]
    fn sound_goes_where_its_time_says() {
        let (take, _folder) = record(
            false,
            true,
            vec![
                // Begins before the recording does.
                tone(99.9, 100.1),
                // A little late, which is only the clock.
                tone(100.11, 100.3),
                Arrived::End(100.6),
                // A real gap, and more than was asked for.
                tone(100.5, 100.7),
            ],
        );
        assert_eq!(take.path.extension().unwrap(), "wav");
        assert!((take.seconds - 0.6).abs() < 1e-9);
        let heard = heard(&take);
        assert!(
            heard[0].abs_diff(29) <= 1 && heard[1].abs_diff(50) <= 1,
            "{heard:?}"
        );
        // Wherever the end is, the file is as long as the recording.
        let length = probe(&take.path).unwrap().duration;
        assert!((length - 0.6).abs() < 0.001, "{length}");
    }

    #[test]
    fn the_last_sound_may_arrive_after_the_end() {
        let (take, _folder) = record(
            false,
            true,
            vec![tone(100.0, 100.2), Arrived::End(100.5), tone(100.2, 101.0)],
        );
        assert_eq!(heard(&take), Vec::<usize>::new());
        assert!((probe(&take.path).unwrap().duration - 0.5).abs() < 0.001);
    }

    #[test]
    fn files_go_when_nobody_wants_them() {
        let (take, folder) = record(true, true, vec![Arrived::End(100.3)]);
        let files = || std::fs::read_dir(folder.path()).unwrap().count();
        assert_eq!(files(), 1);
        drop(take);
        assert_eq!(files(), 0);
        // One that was given up before its end.
        let plan = Plan {
            path: folder.path().join("Given up"),
            frame_rate: 10.0,
            has_sound: true,
            picture: None,
            start: 0.0,
            waiting: Arc::default(),
        };
        let (send, arrivals) = channel();
        send.send(tone(0.0, 0.2)).unwrap();
        drop(send);
        assert!(write(plan, &arrivals).is_err());
        assert_eq!(files(), 0);
    }
}

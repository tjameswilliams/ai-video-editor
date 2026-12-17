//! Writes small files, reads them back and checks what comes out.

use std::f64::consts::TAU;
use std::path::{Path, PathBuf};

use ave_core::model::{Clip, Rotation, Timeline, Track, TrackKind};
use ave_media::{
    FrameReader, MediaError, MediaWriter, Mixer, OutputSettings, Quality, Quiet, RateChanger,
    SAMPLE_RATE, STILL_HEIGHT, Sample, SoundReader, Source, SpeechReader, Still, USUAL_CUT,
    VideoFrame, VideoInfo, cuts, differences, join, nv12_frame, peaks, probe, silences,
    still_count, stills, watch,
};
use tempfile::TempDir;

const RATE: usize = SAMPLE_RATE as usize;

fn settings(frame_rate: (i32, i32), sound: bool) -> OutputSettings {
    OutputSettings {
        width: 64,
        height: 64,
        frame_rate,
        quality: Quality::High,
        sound,
    }
}

/// Plain frames of one color, each brighter than the last, so a frame tells its
/// number. After 100 they start again.
fn write_frames(path: &Path, settings: &OutputSettings, count: usize) {
    let mut writer = MediaWriter::create(path, settings).unwrap();
    for i in 0..count {
        let mut frame = nv12_frame(settings.width, settings.height);
        frame.data_mut(0).fill(20 + 2 * (i % 100) as u8);
        for pair in frame.data_mut(1).as_chunks_mut::<2>().0 {
            pair.copy_from_slice(&[100, 150]);
        }
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
}

fn number(frame: &VideoFrame) -> usize {
    let (data, stride) = frame.plane(0);
    (usize::from(data[32 * stride + 32]) - 20).div_ceil(2)
}

/// A file with one black frame a second and the given sound.
fn write_sound(path: &Path, sound: &[Sample]) {
    let mut writer = MediaWriter::create(path, &settings((1, 1), true)).unwrap();
    for block in sound.chunks(RATE) {
        let mut frame = nv12_frame(64, 64);
        frame.data_mut(0).fill(16);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
        writer.write_sound(block).unwrap();
    }
    writer.finish().unwrap();
}

fn tone(frequency: f64, seconds: f64) -> Vec<Sample> {
    (0..(seconds * RATE as f64) as usize)
        .map(|i| {
            let s = (TAU * frequency * i as f64 / RATE as f64).sin() as f32 * 0.5;
            [s, s]
        })
        .collect()
}

/// Pitch from how often the sound crosses zero, and loudness.
fn measure(sound: &[Sample]) -> (f64, f64) {
    let ups = sound.windows(2).filter(|w| w[0][0] < 0.0 && w[1][0] >= 0.0);
    let power: f64 = sound.iter().map(|s| f64::from(s[0]).powi(2)).sum();
    (
        ups.count() as f64 * RATE as f64 / sound.len() as f64,
        (power / sound.len() as f64).sqrt(),
    )
}

fn near(got: f64, want: f64, tolerance: f64) {
    assert!(
        (got - want).abs() <= tolerance,
        "got {got}, expected {want}"
    );
}

fn sound_clip(file: &str, seconds: f64) -> Clip {
    Clip {
        id: "c".into(),
        file: file.into(),
        media_duration: seconds,
        trim_end: seconds,
        ..Clip::default()
    }
}

fn mix(folder: &TempDir, tracks: Vec<Track>, from: f64, seconds: f64) -> Vec<Sample> {
    let timeline = Timeline {
        tracks,
        ..Timeline::default()
    };
    let folder: PathBuf = folder.path().into();
    let mut mixer = Mixer::new(&timeline, move |name| folder.join(name));
    let mut out = vec![[9.0; 2]; (seconds * RATE as f64).round() as usize];
    let start = (from * RATE as f64).round() as i64;
    // In pieces of an awkward size, as playback and export ask for it.
    for (i, block) in out.chunks_mut(1601).enumerate() {
        mixer.mix(start + i as i64 * 1601, block).unwrap();
    }
    out
}

fn audio_track(clips: Vec<Clip>) -> Track {
    Track {
        kind: TrackKind::Audio,
        clips,
        ..Track::default()
    }
}

#[test]
fn every_frame_can_be_read_in_any_order() {
    let folder = TempDir::new().unwrap();
    for (name, rate) in [
        ("a.mp4", (30, 1)),
        ("b.mov", (30000, 1001)),
        ("c.webm", (24, 1)),
        ("d.mkv", (25, 1)),
    ] {
        let path = folder.path().join(name);
        write_frames(&path, &settings(rate, false), 100);
        let middle = |n: usize| (n as f64 + 0.5) * f64::from(rate.1) / f64::from(rate.0);
        let start = |n: usize| n as f64 * f64::from(rate.1) / f64::from(rate.0);
        let mut reader = FrameReader::open(&path).unwrap();
        let forwards = 0..100;
        let backwards = (0..100).rev();
        let jumping = (0..100).map(|i| i * 37 % 100);
        for n in forwards.chain(backwards).chain(jumping) {
            assert_eq!(number(&reader.frame_at(middle(n)).unwrap()), n, "{name}");
            // Exactly on a frame's start means that frame, not the one before.
            assert_eq!(number(&reader.frame_at(start(n)).unwrap()), n, "{name}");
        }
        let first = reader.frame_at(-5.0).unwrap();
        assert_eq!(number(&first), 0);
        for (plane, color) in [(1, 100), (2, 150)] {
            assert!(first.plane(plane).0[100].abs_diff(color) <= 2, "{name}");
        }
        assert_eq!(number(&reader.frame_at(500.0).unwrap()), 99);
        assert_eq!(number(&reader.frame_at(middle(3)).unwrap()), 3);
    }
}

#[test]
fn long_files_play_backwards_in_little_memory() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    // Long enough to have several points to seek to.
    write_frames(&path, &settings((30, 1), false), 700);
    let mut reader = FrameReader::open(&path).unwrap();
    // Room for about 20 frames.
    reader.limit_cache(20 * 64 * 64 * 2);
    let mut check = |n: usize| {
        let frame = reader.frame_at((n as f64 + 0.5) / 30.0).unwrap();
        assert_eq!(number(&frame), n % 100, "frame {n}");
    };
    (0..60).chain([5]).for_each(&mut check);
    (0..700).rev().step_by(3).for_each(&mut check);
    (0..200).map(|i| i * 263 % 700).for_each(&mut check);
}

#[test]
fn probe_reads_the_basics() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    write_sound(&path, &tone(440.0, 3.0));
    let info = probe(&path).unwrap();
    near(info.duration, 3.0, 0.05);
    let video = info.video.unwrap();
    assert_eq!((video.width, video.height), (64, 64));
    let sideways = VideoInfo {
        width: 1440,
        height: 1080,
        rotation: Rotation::Clockwise90,
        pixel_aspect: 4.0 / 3.0,
        ..video.clone()
    };
    assert_eq!(sideways.shown_size(), (1080, 1920));
    assert_eq!(video.codec, "h264");
    assert_eq!(info.audio.unwrap().sample_rate, SAMPLE_RATE);

    std::fs::write(&path, "not a video").unwrap();
    assert!(matches!(probe(&path), Err(MediaError::Open(..))));
}

#[test]
fn sound_reads_the_same_from_anywhere() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    // Rising pitch, so that no two places sound alike.
    let sweep: Vec<Sample> = (0..8 * RATE)
        .map(|i| {
            let t = i as f64 / RATE as f64;
            [(TAU * (200.0 + 50.0 * t) * t).sin() as f32 * 0.5; 2]
        })
        .collect();
    write_sound(&path, &sweep);
    let mut reader = SoundReader::open(&path).unwrap();
    for start in [0, 1000, 5 * RATE, 2 * RATE + 7, 100, 7 * RATE] {
        let mut out = vec![[0.0; 2]; 4800];
        reader.read(start as i64, &mut out).unwrap();
        let error = out
            .iter()
            .zip(&sweep[start..])
            .map(|(a, b)| (a[0] - b[0]).abs());
        let worst = error.fold(0.0, f32::max);
        assert!(worst < 0.05, "at {start}: off by {worst}");
    }
    let mut out = vec![[9.0; 2]; 200];
    reader.read(-100, &mut out).unwrap();
    assert!(out[..100].iter().all(|s| *s == [0.0; 2]));
    reader.read(20 * RATE as i64, &mut out).unwrap();
    assert!(out.iter().all(|s| *s == [0.0; 2]));
}

#[test]
fn speed_keeps_or_changes_pitch() {
    let folder = TempDir::new().unwrap();
    write_sound(&folder.path().join("a.mp4"), &tone(440.0, 12.0));
    for speed in [0.5, 0.9, 1.5, 2.0, 4.0] {
        for preserve_pitch in [true, false] {
            let clip = Clip {
                speed,
                preserve_pitch,
                ..sound_clip("a.mp4", 12.0)
            };
            let length = 12.0 / speed;
            let out = mix(&folder, vec![audio_track(vec![clip])], 0.0, length + 1.0);
            let played = &out[4800..(length * RATE as f64) as usize - 4800];
            let (pitch, loudness) = measure(played);
            let expected = if preserve_pitch { 440.0 } else { 440.0 * speed };
            near(pitch, expected, 1.5);
            near(loudness, 0.5 / 2f64.sqrt(), 0.01);
            let after = &out[(length * RATE as f64) as usize + 1..];
            assert!(after.iter().all(|s| *s == [0.0; 2]), "silent afterwards");
        }
    }
}

#[test]
fn stretched_sound_stays_in_step_with_the_picture() {
    // A short burst every second has to land where the picture's second lands,
    // also through ramps, with and without keeping the pitch.
    let folder = TempDir::new().unwrap();
    let mut bursts = vec![[0.0; 2]; 10 * RATE];
    for second in 1..10 {
        for i in 0..3000 {
            let s = (i as f32 * 0.6).sin() * (1.0 - i as f32 / 3000.0);
            bursts[second * RATE + i] = [s, s];
        }
    }
    write_sound(&folder.path().join("a.mp4"), &bursts);
    for preserve_pitch in [true, false] {
        let clip = Clip {
            speed: 2.0,
            speed_ramp_in: 3.0,
            speed_ramp_out: 3.0,
            preserve_pitch,
            ..sound_clip("a.mp4", 10.0)
        };
        let profile = clip.speed_profile();
        let out = mix(
            &folder,
            vec![audio_track(vec![clip])],
            0.0,
            profile.output_duration(),
        );
        for second in 1..10 {
            let expected = profile.to_output(second as f64);
            let around = ((expected - 0.2) * RATE as f64) as usize;
            let heard = out[around..].iter().position(|s| s[0].abs() > 0.2).unwrap();
            near((around + heard) as f64 / RATE as f64, expected, 0.035);
        }
    }
}

#[test]
fn the_mix_follows_volume_fades_position_and_mutes() {
    let folder = TempDir::new().unwrap();
    write_sound(&folder.path().join("a.mp4"), &tone(1000.0, 4.0));
    let base = || Clip {
        start: 1.0,
        volume: 0.5,
        trim_start: 1.0,
        trim_end: 3.0,
        ..sound_clip("a.mp4", 4.0)
    };
    let full = 0.5 / 2f64.sqrt();
    let level = |sound: &[Sample], at: f64| {
        let at = (at * RATE as f64) as usize;
        measure(&sound[at..at + 960]).1
    };
    let quiet = Track {
        volume: 0.5,
        ..audio_track(vec![base()])
    };
    let out = mix(&folder, vec![quiet.clone()], 0.0, 4.0);
    assert!(out[..RATE].iter().all(|s| *s == [0.0; 2]));
    assert!(out[3 * RATE..].iter().all(|s| *s == [0.0; 2]));
    near(level(&out, 2.0), full * 0.25, 0.003);

    let faded = Clip {
        fade_in: 1.0,
        fade_out: 0.5,
        ..base()
    };
    let out = mix(&folder, vec![audio_track(vec![faded])], 0.0, 4.0);
    near(level(&out, 1.25), full * 0.5 * 0.26, 0.005);
    near(level(&out, 2.2), full * 0.5, 0.003);
    near(level(&out, 2.75), full * 0.5 * 0.48, 0.005);

    // Two tracks add up. Muted, hidden and frozen ones do not count.
    let hidden = Track {
        visible: false,
        ..audio_track(vec![base()])
    };
    let muted = Track {
        muted: true,
        ..audio_track(vec![base()])
    };
    let still = audio_track(vec![Clip {
        freeze_at: Some(1.0),
        ..base()
    }]);
    let tracks = vec![quiet.clone(), quiet.clone(), hidden, muted, still];
    let out = mix(&folder, tracks, 0.0, 4.0);
    near(level(&out, 2.0), full * 0.5, 0.005);
    let solo = Track {
        solo: true,
        ..quiet
    };
    let out = mix(&folder, vec![solo, audio_track(vec![base()])], 0.0, 4.0);
    near(level(&out, 2.0), full * 0.25, 0.003);
}

#[test]
fn files_without_sound_are_silent_and_missing_ones_are_errors() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    write_frames(&path, &settings((30, 1), false), 30);
    let out = mix(
        &folder,
        vec![audio_track(vec![sound_clip("a.mp4", 1.0)])],
        0.0,
        1.0,
    );
    assert!(out.iter().all(|s| *s == [0.0; 2]));

    let timeline = Timeline {
        tracks: vec![audio_track(vec![sound_clip("gone.mp4", 1.0)])],
        ..Timeline::default()
    };
    let mut mixer = Mixer::new(&timeline, |name| folder.path().join(name));
    let result = mixer.mix(0, &mut [[0.0; 2]; 10]);
    assert!(matches!(result, Err(MediaError::Open(..))));
}

#[test]
fn an_unfinished_file_never_replaces_a_good_one() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    std::fs::write(&path, "the old one").unwrap();
    let chosen = settings((30, 1), false);
    let mut writer = MediaWriter::create(&path, &chosen).unwrap();
    writer.write_frame(&mut nv12_frame(64, 64)).unwrap();
    drop(writer);
    assert_eq!(std::fs::read(&path).unwrap(), b"the old one");
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 1);

    write_frames(&path, &chosen, 3);
    assert!(probe(&path).unwrap().video.is_some());
    let unknown = MediaWriter::create(&folder.path().join("a.avi"), &chosen);
    assert!(matches!(unknown, Err(MediaError::UnknownFormat(_))));
}

#[test]
#[cfg(target_os = "macos")]
fn the_hardware_encoder_keeps_every_frame() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    let mut chosen = settings((30, 1), false);
    (chosen.width, chosen.height) = (640, 360);
    write_frames(&path, &chosen, 60);
    let mut reader = FrameReader::open(&path).unwrap();
    for n in 0..60 {
        let frame = reader.frame_at((n as f64 + 0.5) / 30.0).unwrap();
        assert_eq!(number(&frame), n);
    }
}

#[test]
fn peaks_show_where_the_sound_is() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    let mut sound = vec![[0.0; 2]; RATE];
    sound.extend(tone(440.0, 1.0));
    sound.extend(vec![[0.0; 2]; RATE / 2]);
    write_sound(&path, &sound);
    let all = peaks(&path, || true).unwrap().unwrap();
    // Compressed sound is a little longer than what went in.
    assert!((250..270).contains(&all.len()), "{}", all.len());
    assert!(all[..95].iter().all(|p| *p < 5));
    // The tone goes to half of full volume.
    let loud = &all[105..195];
    assert!(loud.iter().all(|p| (115..145).contains(p)), "{loud:?}");
    assert!(all[206..250].iter().all(|p| *p < 5));
    assert!(peaks(&path, || false).unwrap().is_none());

    let silent = folder.path().join("b.mp4");
    let no_sound = settings((10, 1), false);
    write_frames(&silent, &no_sound, 5);
    assert!(peaks(&silent, || true).unwrap().unwrap().is_empty());
}

#[test]
fn silences_are_found_where_they_are() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    let quiet = |seconds: f64| vec![[0.0; 2]; (seconds * RATE as f64) as usize];
    let sound = [
        tone(440.0, 1.0),
        quiet(1.0),
        tone(440.0, 1.0),
        quiet(0.3),
        tone(440.0, 0.7),
        quiet(2.0),
    ];
    write_sound(&path, &sound.concat());
    let find = |part, quiet| silences(&path, part, quiet, || true).unwrap().unwrap();
    let near = |got: &[(f64, f64)], want: &[(f64, f64)]| {
        assert_eq!(got.len(), want.len(), "{got:?}");
        for (g, w) in got.iter().zip(want) {
            assert!(
                (g.0 - w.0).abs() < 0.03 && (g.1 - w.1).abs() < 0.05,
                "{got:?}"
            );
        }
    };
    let usual = Quiet::default();
    near(&find((0.0, 6.0), usual), &[(1.0, 2.0), (4.0, 6.0)]);
    // A part that ends in a silence still sees that it is long enough.
    near(&find((0.5, 1.2), usual), &[(1.0, 1.7)]);
    near(&find((2.1, 3.9), usual), &[]);
    let short = Quiet {
        least: 0.2,
        ..usual
    };
    near(&find((2.1, 3.9), short), &[(3.0, 3.3)]);
    // Below the volume of the tone nothing else is quiet, above it all is.
    let loud = Quiet {
        below: 0.0,
        ..usual
    };
    near(&find((0.0, 6.0), loud), &[(0.0, 6.0)]);
    assert!(
        silences(&path, (0.0, 6.0), usual, || false)
            .unwrap()
            .is_none()
    );
}

#[test]
fn stills_divide_a_file_evenly() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("a.mp4");
    write_frames(&path, &settings((30, 1), false), 90);
    let mut shown: Vec<Still> = vec![];
    stills(&path, |i, still| {
        assert_eq!(i, shown.len());
        shown.push(still);
        true
    })
    .unwrap();
    assert_eq!((shown.len(), still_count(3.0)), (6, 6));
    let full = |still: &Still| f64::from(still.pixels[1]);
    for (i, still) in shown.iter().enumerate() {
        assert_eq!((still.width, still.height), (STILL_HEIGHT, STILL_HEIGHT));
        assert_eq!(still.pixels.len() as u32, STILL_HEIGHT * STILL_HEIGHT * 4);
        // A still may come from anywhere in the first half of its part, which
        // is 15 frames long. Every frame is a little brighter than the last.
        let number = (full(still) - full(&shown[0])) / (2.0 * 255.0 / 219.0);
        let expected = i as f64 * 15.0;
        assert!((number - expected).abs() <= 8.0, "{i}: {number}");
        assert_eq!(still.pixels[3], 255);
    }
    let mut count = 0;
    stills(&path, |_, _| {
        count += 1;
        count < 2
    })
    .unwrap();
    assert_eq!(count, 2);
    // An hour does not get thousands.
    assert_eq!((still_count(3600.0), still_count(0.1)), (300, 1));
}

/// Writes mono sound with 8000 samples a second.
fn write_wav(path: &Path, samples: impl ExactSizeIterator<Item = i16>) {
    let bytes = samples.len() as u32 * 2;
    let mut file = b"RIFF".to_vec();
    file.extend((36 + bytes).to_le_bytes());
    file.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    file.extend(8000u32.to_le_bytes());
    file.extend(16000u32.to_le_bytes());
    file.extend(b"\x02\0\x10\0data");
    file.extend(bytes.to_le_bytes());
    file.extend(samples.flat_map(i16::to_le_bytes));
    std::fs::write(path, file).unwrap();
}

#[test]
fn cuts_are_where_the_picture_changes_at_once() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("film.mp4");
    let mut writer = MediaWriter::create(&path, &settings((10, 1), false)).unwrap();
    // It gets brighter slowly, cuts to black at 2 seconds and to white at 3.
    for i in 0..40u8 {
        let light = match i {
            0..20 => 60 + 6 * i,
            20..30 => 16,
            _ => 235,
        };
        let mut frame = nv12_frame(64, 64);
        frame.data_mut(0).fill(light);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    let mut seen = 0;
    let found = cuts(&path, USUAL_CUT, |_| {
        seen += 1;
        true
    });
    let found = found.unwrap().unwrap();
    assert_eq!((found.len(), seen), (2, 40));
    near(found[0], 2.0, 0.001);
    near(found[1], 3.0, 0.001);
    assert_eq!(cuts(&path, USUAL_CUT, |time| time < 1.0).unwrap(), None);
}

#[test]
fn speech_is_split_where_nothing_is_said() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("talk.wav");
    // A hum of 700 seconds with a pause at 580, and then 10 of nothing.
    let hum = |i: usize| {
        let second = i as f64 / 8000.0;
        let is_quiet = (580.0..581.0).contains(&second) || second > 700.0;
        let hum = (second * 440.0 * TAU).sin();
        if is_quiet { 0 } else { (hum * 9000.0) as i16 }
    };
    write_wav(&path, (0..710 * 8000).map(hum));
    let mut reader = SpeechReader::open(&path).unwrap();
    let part = folder.path().join("part.flac");
    let first = reader.next(&part, || true).unwrap().unwrap();
    assert_eq!(first.start, 0.0);
    assert!((580.1..580.9).contains(&first.end), "{first:?}");
    near(probe(&part).unwrap().duration, first.end, 0.01);
    assert!(std::fs::metadata(&part).unwrap().len() < 24_000_000);

    let second = reader.next(&part, || true).unwrap().unwrap();
    assert_eq!(second.start, first.end);
    near(second.end, 710.0, 0.01);
    // The sound is where it was: the hum starts again at 581.
    let mut sound = vec![[0.0; 2]; SAMPLE_RATE as usize];
    SoundReader::open(&part)
        .unwrap()
        .read(0, &mut sound)
        .unwrap();
    let start = sound.iter().position(|s| s[0].abs() > 0.1).unwrap();
    near(
        second.start + start as f64 / f64::from(SAMPLE_RATE),
        581.0,
        0.01,
    );
    assert_eq!(reader.next(&part, || true).unwrap(), None);
}

#[test]
fn speech_is_not_looked_for_in_silence() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("quiet.wav");
    write_wav(&path, vec![3i16; 8000].into_iter());
    let part = folder.path().join("part.flac");
    let mut reader = SpeechReader::open(&path).unwrap();
    assert!(reader.next(&part, || true).unwrap().unwrap().is_silent);
    assert!(!part.exists());
    let mut reader = SpeechReader::open(&path).unwrap();
    assert_eq!(reader.next(&part, || false).unwrap(), None);
}

#[test]
fn picture_and_sound_are_joined_without_encoding() {
    let folder = TempDir::new().unwrap();
    let at = |name: &str| folder.path().join(name);
    write_frames(&at("picture.mp4"), &settings((10, 1), false), 90);
    // Low at first, then high from the sixth second on.
    let mut sound = tone(200.0, 5.0);
    sound.extend(tone(800.0, 4.0));
    write_sound(&at("sound.mp4"), &sound);
    let files = || {
        vec![
            Source::File(at("picture.mp4")),
            Source::File(at("sound.mp4")),
        ]
    };

    for name in ["whole.mp4", "whole.mkv"] {
        let before = join(files(), None, &at(name), || true).unwrap();
        assert_eq!(before, Some(0.0));
        let info = probe(&at(name)).unwrap();
        near(info.duration, 9.0, 0.1);
        assert_eq!(info.audio.unwrap().codec, "aac");
        let mut frames = FrameReader::open(&at(name)).unwrap();
        for frame in [0, 37, 89] {
            let time = frame as f64 / 10.0 + 0.05;
            assert_eq!(number(&frames.frame_at(time).unwrap()), frame, "{name}");
        }
    }

    // Only a part, from something that is not a file.
    let picture = std::io::Cursor::new(std::fs::read(at("picture.mp4")).unwrap());
    let sources = vec![
        Source::Reader(Box::new(picture)),
        Source::File(at("sound.mp4")),
    ];
    let before = join(sources, Some(4.5..7.0), &at("part.mp4"), || true);
    let before = before.unwrap().unwrap();
    assert!((0.0..4.6).contains(&before), "{before}");
    let info = probe(&at("part.mp4")).unwrap();
    near(info.duration, before + 2.5, 0.15);
    let mut frames = FrameReader::open(&at("part.mp4")).unwrap();
    for frame in [45, 52, 69] {
        let time = before + frame as f64 / 10.0 - 4.5 + 0.05;
        assert_eq!(number(&frames.frame_at(time).unwrap()), frame);
    }
    let mut heard = vec![[0.0; 2]; RATE / 5];
    let mut reader = SoundReader::open(&at("part.mp4")).unwrap();
    for (from, pitch) in [(0.1, 200.0), (0.8, 800.0)] {
        let from = ((before + from) * RATE as f64) as i64;
        reader.read(from, &mut heard).unwrap();
        near(measure(&heard).0, pitch, 12.0);
    }

    assert_eq!(join(files(), None, &at("no.mp4"), || false).unwrap(), None);
}

#[test]
fn differences_tell_what_changed_where() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("screen.mp4");
    let size = OutputSettings {
        width: 640,
        height: 360,
        ..settings((10, 1), false)
    };
    let mut writer = MediaWriter::create(&path, &size).unwrap();
    for i in 0..40 {
        let mut frame = nv12_frame(640, 360);
        frame.data_mut(0).fill(200);
        frame.data_mut(1).fill(128);
        // From 1.2 seconds on there is a dark button around 480, 90.
        if i >= 12 {
            let stride = frame.stride(0);
            for row in frame.data_mut(0).chunks_mut(stride).take(110).skip(70) {
                row[440..520].fill(40);
            }
        }
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    let times: Vec<f64> = (0..7).map(|i| f64::from(i) * 0.5).collect();
    let found = differences(&path, &times, |_| true).unwrap().unwrap();
    assert_eq!(found.len(), 6);
    let changed: Vec<usize> = (0..6).filter(|i| found[*i].share > 0.0).collect();
    assert_eq!(changed, [2]);
    near(found[2].x, 75.0, 0.5);
    near(found[2].y, 25.0, 0.5);
    near(found[2].share, 80.0 * 40.0 / (640.0 * 360.0), 0.003);
    near(found[2].rows, 40.0 / 360.0, 0.02);
    near(found[2].width, 12.5, 0.5);
    near(found[2].height, 40.0 / 3.6, 0.7);
    assert_eq!(differences(&path, &times, |i| i < 3).unwrap(), None);

    let mut sizes = vec![];
    let backwards = [3.0, 1.0];
    watch(&path, &backwards, 320, |i, still| {
        let at = (45 * still.width + 240) as usize * 4;
        sizes.push((i, still.width, still.height, still.pixels[at] < 100));
        true
    })
    .unwrap();
    assert_eq!(sizes, [(0, 320, 180, true), (1, 320, 180, false)]);
}

#[test]
fn sound_changes_rate_for_the_speakers_without_changing_pitch() {
    let sound = tone(440.0, 2.0);
    for rate in [24_000, 44_100] {
        let mut changer = RateChanger::new(rate).unwrap();
        let mut out = vec![];
        // In small pieces, as the player hands them over.
        for piece in sound.chunks(240) {
            changer.change(piece, &mut out).unwrap();
        }
        changer.finish(&mut out).unwrap();
        near(out.len() as f64, 2.0 * f64::from(rate), 50.0);
        let ups = out.windows(2).filter(|w| w[0][0] < 0.0 && w[1][0] >= 0.0);
        near(ups.count() as f64 / 2.0, 440.0, 2.0);
        let (_, loudness) = measure(&out[1000..out.len() - 1000]);
        near(loudness, 0.5 / 2f64.sqrt(), 0.01);
    }
}

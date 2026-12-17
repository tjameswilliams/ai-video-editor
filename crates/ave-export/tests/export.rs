//! Exports small timelines and reads the result back.

use std::path::PathBuf;

use std::path::Path;

use ave_core::easing::Easing;
use ave_core::effects::{Effect, Letterbox};
use ave_core::model::{Clip, Overlay, Timeline, Track, TrackKind, Transition, TransitionKind};
use ave_export::{
    ExportError, ExportOptions, Part, export, save_frame, save_part, stills, video_end,
};
use ave_media::{
    FrameReader, MediaError, MediaWriter, OutputSettings, Quality, SoundReader, nv12_frame, probe,
    save_sound,
};
use ave_store::{Library, MediaDetails, MediaKind, NewMedia};
use tempfile::TempDir;

const SIZE: (u32, u32) = (64, 64);

/// 90 gray frames at 30 a second, each brighter than the last, and a hum.
fn write_source(path: &Path) {
    let settings = OutputSettings {
        width: SIZE.0,
        height: SIZE.1,
        frame_rate: (30, 1),
        quality: Quality::High,
        sound: true,
    };
    let mut writer = MediaWriter::create(path, &settings).unwrap();
    for i in 0..90u32 {
        let mut frame = nv12_frame(SIZE.0, SIZE.1);
        frame.data_mut(0).fill(20 + 2 * i as u8);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
        let sound: Vec<_> = (0..1600)
            .map(|s| [((i * 1600 + s) as f32 * 0.05).sin() * 0.3; 2])
            .collect();
        writer.write_sound(&sound).unwrap();
    }
    writer.finish().unwrap();
}

fn setup() -> TempDir {
    let folder = TempDir::new().unwrap();
    write_source(&folder.path().join("a.mp4"));
    folder
}

fn clip(id: &str, start: f64, from: f64, to: f64) -> Clip {
    Clip {
        id: id.into(),
        file: "a.mp4".into(),
        start,
        media_duration: 3.0,
        trim_start: from,
        trim_end: to,
        ..Clip::default()
    }
}

fn timeline(clips: Vec<Clip>) -> Timeline {
    Timeline {
        width: SIZE.0,
        height: SIZE.1,
        tracks: vec![Track {
            clips,
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

fn locate(folder: &TempDir) -> impl Fn(&str) -> PathBuf + Send + Sync + 'static {
    let root = folder.path().to_path_buf();
    move |name| root.join(name)
}

fn run(folder: &TempDir, timeline: &Timeline) -> Result<(), ExportError> {
    let options = ExportOptions {
        quality: Quality::High,
        ..ExportOptions::default()
    };
    let output = folder.path().join("out.mp4");
    export(timeline, locate(folder), &output, &options, |_, _| true)
}

/// Exports, then tells which source frame each output frame shows. Black is -2.
fn shown(folder: &TempDir, timeline: &Timeline) -> Vec<i32> {
    run(folder, timeline).unwrap();
    let path = folder.path().join("out.mp4");
    let count = (probe(&path).unwrap().duration * 30.0).round() as usize;
    let mut reader = FrameReader::open(&path).unwrap();
    (0..count)
        .map(|n| {
            let frame = reader.frame_at((n as f64 + 0.5) / 30.0).unwrap();
            let (data, stride) = frame.plane(0);
            (i32::from(data[32 * stride + 32]) - 20).div_euclid(2)
        })
        .collect()
}

fn near(got: &[i32], want: impl IntoIterator<Item = i32>) {
    let want: Vec<_> = want.into_iter().collect();
    assert_eq!(got.len(), want.len(), "{got:?}");
    let close = got.iter().zip(&want).all(|(a, b)| (a - b).abs() <= 1);
    assert!(close, "got {got:?}\nexpected {want:?}");
}

#[test]
fn cuts_gaps_and_reversed_clips_show_the_right_frames() {
    let folder = setup();
    let reversed = Clip {
        reverse: true,
        ..clip("b", 1.5, 1.0, 2.0)
    };
    let fast = Clip {
        speed: 2.0,
        ..clip("c", 2.5, 0.0, 2.0)
    };
    let got = shown(
        &folder,
        &timeline(vec![clip("a", 0.0, 1.0, 2.0), reversed, fast]),
    );
    let black = std::iter::repeat_n(-2, 15);
    let expected = (30..60)
        .chain(black)
        .chain((30..60).rev())
        .chain((0..60).step_by(2));
    near(&got, expected);
}

#[test]
fn transitions_and_hidden_tracks_export_as_planned() {
    let folder = setup();
    let mut t = timeline(vec![clip("a", 0.0, 0.0, 1.0), clip("b", 0.5, 2.0, 3.0)]);
    t.tracks[0].transitions.push(Transition {
        from: "a".into(),
        to: "b".into(),
        kind: TransitionKind::Crossfade,
        easing: Easing::Linear,
    });
    t.tracks.insert(
        0,
        Track {
            visible: false,
            clips: vec![clip("hidden", 0.0, 2.5, 3.0)],
            ..Track::default()
        },
    );
    let blend = (0..15).map(|i| (15 + i) + (60 + i - 15 - i) * i / 15);
    near(&shown(&folder, &t), (0..15).chain(blend).chain(75..90));
}

#[test]
fn sound_is_as_long_as_the_picture() {
    let folder = setup();
    run(&folder, &timeline(vec![clip("a", 0.0, 0.0, 2.0)])).unwrap();
    let info = probe(&folder.path().join("out.mp4")).unwrap();
    assert!((info.duration - 2.0).abs() < 0.03, "{}", info.duration);
    assert!(info.audio.is_some());

    let mut silent = timeline(vec![clip("a", 0.0, 0.0, 2.0)]);
    silent.tracks[0].muted = true;
    run(&folder, &silent).unwrap();
    assert!(
        probe(&folder.path().join("out.mp4"))
            .unwrap()
            .audio
            .is_none()
    );
}

#[test]
fn problems_are_reported_and_leave_nothing_behind() {
    let folder = setup();
    let files = || std::fs::read_dir(folder.path()).unwrap().count();
    let mut lost = clip("b", 1.0, 0.0, 1.0);
    lost.file = "gone.mp4".into();
    // Once as picture and once as sound only.
    let picture = timeline(vec![clip("a", 0.0, 0.0, 1.0), lost.clone()]);
    let mut sound = picture.clone();
    sound.tracks[0].clips.pop();
    sound.tracks.push(Track {
        kind: TrackKind::Audio,
        clips: vec![lost],
        ..Track::default()
    });
    for t in [picture, sound] {
        let result = run(&folder, &t);
        assert!(
            matches!(result, Err(ExportError::Media(MediaError::Open(..)))),
            "{result:?}"
        );
        assert_eq!(files(), 1);
    }
    assert!(matches!(
        run(&folder, &timeline(vec![])),
        Err(ExportError::Empty)
    ));

    let output = folder.path().join("out.mp4");
    let long = timeline(vec![clip("a", 0.0, 0.0, 3.0)]);
    let cancelled = export(
        &long,
        locate(&folder),
        &output,
        &ExportOptions::default(),
        |n, _| n < 10,
    );
    assert!(matches!(cancelled, Err(ExportError::Cancelled)));
    assert_eq!(files(), 1);
}

#[test]
fn unknown_graphics_stop_the_export_unless_allowed() {
    let folder = setup();
    let mut t = timeline(vec![clip("a", 0.0, 0.0, 0.5)]);
    t.tracks.push(Track {
        kind: TrackKind::Graphics,
        overlays: vec![Overlay {
            component: "my.own".into(),
            end: 0.5,
            ..Overlay::default()
        }],
        ..Track::default()
    });
    match run(&folder, &t) {
        Err(ExportError::Unsupported(things)) => {
            assert_eq!(things, ["the graphic \u{201c}my.own\u{201d}"]);
        }
        other => panic!("{other:?}"),
    }
    let options = ExportOptions {
        allow_missing: true,
        ..ExportOptions::default()
    };
    let output = folder.path().join("out.mp4");
    export(&t, locate(&folder), &output, &options, |_, _| true).unwrap();
}

#[test]
fn graphics_are_in_the_video() {
    let folder = setup();
    let white = serde_json::json!({"fillColor": "#ffffff", "strokeWidth": 0, "borderRadius": 0});
    let overlay = Overlay {
        component: "shape.rect".into(),
        properties: white.as_object().unwrap().clone(),
        start: 0.2,
        end: 0.5,
        ..Overlay::default()
    };
    let mut t = timeline(vec![]);
    t.tracks.push(Track {
        kind: TrackKind::Graphics,
        overlays: vec![overlay],
        ..Track::default()
    });
    run(&folder, &t).unwrap();
    let mut reader = FrameReader::open(&folder.path().join("out.mp4")).unwrap();
    let mut luma = |time| reader.frame_at(time).unwrap().plane(0).0[0];
    assert!(luma(0.15) < 20);
    assert!(luma(0.25) > 230);
    assert!(luma(0.45) > 230);
}

#[test]
fn single_frames_look_like_the_export() {
    let folder = setup();
    let red = serde_json::json!({"fillColor": "#ff2010", "strokeWidth": 0, "borderRadius": 0});
    let overlay = Overlay {
        component: "shape.rect".into(),
        properties: red.as_object().unwrap().clone(),
        start: 1.0,
        end: 2.0,
        ..Overlay::default()
    };
    let mut t = timeline(vec![clip("a", 0.0, 1.0, 3.0)]);
    t.tracks.insert(
        0,
        Track {
            kind: TrackKind::Graphics,
            overlays: vec![overlay],
            ..Track::default()
        },
    );
    let found = stills(&t, locate(&folder), &[1.5, 0.5, 9.0], 32).unwrap();
    let middle = |i: usize| {
        let still = &found[i];
        assert_eq!((still.width, still.height), (32, 32));
        <[u8; 3]>::try_from(&still.pixels[(16 * 32 + 16) * 3..][..3]).unwrap()
    };
    let near = |got: [u8; 3], want: [u8; 3]| {
        assert!(
            got.iter().zip(want).all(|(g, w)| g.abs_diff(w) < 5),
            "{got:?}"
        );
    };
    near(middle(0), [255, 32, 16]);
    // Half a second in is source frame 45, with a brightness of 110.
    near(middle(1), [109; 3]);
    near(middle(2), [0; 3]);
}

#[test]
fn cuts_between_many_short_clips_are_exact() {
    let folder = setup();
    let clips = (0..60).map(|i| clip(&format!("c{i}"), f64::from(i) / 10.0, 0.5, 0.6));
    let got = shown(&folder, &timeline(clips.collect()));
    near(&got, (0..60).flat_map(|_| 15..18));
}

#[test]
fn the_command_exports_a_project_from_a_library() {
    let folder = setup();
    let home = folder.path().join("library");
    let mut library = Library::open(&home).unwrap();
    let project = library
        .create_project("Trip", None, &Timeline::default())
        .unwrap();
    let incoming = library
        .importer()
        .copy(&folder.path().join("a.mp4"))
        .unwrap();
    let media = NewMedia {
        kind: MediaKind::Video,
        details: MediaDetails {
            name: "a.mp4".into(),
            ..Default::default()
        },
        size: Default::default(),
        origin: Default::default(),
        workflow: None,
    };
    let item = library.add_media(&project, incoming, &media).unwrap();
    library
        .edit(&project, "Add clip", |t| {
            *t = timeline(vec![clip("a", 0.0, 0.0, 1.0)]);
            t.tracks[0].clips[0].file = item.file.clone();
            Ok::<_, std::fmt::Error>(())
        })
        .unwrap();
    drop(library);

    let output = folder.path().join("out.mp4");
    let command = |size: &str| {
        std::process::Command::new(env!("CARGO_BIN_EXE_ave-export"))
            .arg("--library")
            .arg(&home)
            .args(["--project", &project, "--size", size])
            .arg(&output)
            .output()
            .unwrap()
    };
    let done = command("320x180");
    assert!(done.status.success(), "{done:?}");
    let video = probe(&output).unwrap().video.unwrap();
    assert_eq!((video.width, video.height), (320, 180));

    let refused = command("321x180");
    assert!(!refused.status.success());
    assert!(String::from_utf8_lossy(&refused.stderr).contains("must be even"));
}

#[test]
fn very_large_videos_become_hevc() {
    let folder = setup();
    let output = folder.path().join("large.mp4");
    let options = ExportOptions {
        size: Some((4352, 64)),
        ..ExportOptions::default()
    };
    let short = timeline(vec![clip("a", 0.0, 0.0, 0.2)]);
    export(&short, locate(&folder), &output, &options, |_, _| true).unwrap();
    let video = ave_media::probe(&output).unwrap().video.unwrap();
    assert_eq!((video.width, video.height), (4352, 64));
    #[cfg(target_os = "macos")]
    assert!(
        std::fs::read(&output)
            .unwrap()
            .windows(4)
            .any(|w| w == b"hvc1")
    );
}

#[test]
fn effects_are_exported() {
    let folder = setup();
    let mut t = timeline(vec![clip("a", 0.0, 2.0, 2.5)]);
    t.tracks[0].effects.letterbox = Effect::on(Letterbox { ratio: 2.0 });
    run(&folder, &t).unwrap();
    let mut reader = FrameReader::open(&folder.path().join("out.mp4")).unwrap();
    let frame = reader.frame_at(0.2).unwrap();
    let (data, stride) = frame.plane(0);
    let luma = |y: usize| data[y * stride + 32];
    assert!(luma(4) < 24 && luma(60) < 24, "no bars");
    assert!(luma(32) > 100, "no picture between them");
}

#[test]
fn parts_of_a_file_become_files() {
    let folder = setup();
    let file = |name: &str| folder.path().join(name);
    let from = file("a.mp4");
    let part = Part {
        span: 1.0..1.5,
        within: None,
        sound: true,
    };
    save_part(&from, &part, &file("part.mp4"), |_| true).unwrap();
    let info = probe(&file("part.mp4")).unwrap();
    assert!((info.duration - 0.5).abs() < 0.03 && info.audio.is_some());
    let mut reader = FrameReader::open(&file("part.mp4")).unwrap();
    let luma = |frame: &ave_media::VideoFrame| i32::from(frame.plane(0).0[10]);
    // Frame 30 of the file comes first.
    assert!((luma(&reader.frame_at(0.0).unwrap()) - 80).abs() <= 2);
    assert!((luma(&reader.frame_at(9.0).unwrap()) - 108).abs() <= 2);

    let small = Part {
        span: 2.0..2.2,
        within: Some((40, 20)),
        sound: false,
    };
    save_part(&from, &small, &file("small.mp4"), |_| true).unwrap();
    let info = probe(&file("small.mp4")).unwrap();
    let video = info.video.unwrap();
    assert_eq!((video.width, video.height), (20, 20));
    assert!(info.audio.is_none());
    let stopped = save_part(&from, &small, &file("stopped.mp4"), |_| false);
    assert!(matches!(stopped, Err(ExportError::Cancelled)));
    assert!(!file("stopped.mp4").exists());

    let (end, frame) = video_end(&from).unwrap();
    assert!((end - 3.0).abs() < 1e-3 && (frame - 1.0 / 30.0).abs() < 1e-6);
    for (time, level) in [(0.5, 50), (99.0, 198)] {
        save_frame(&from, time, &file("frame.png")).unwrap();
        let picture = image::open(file("frame.png")).unwrap().to_rgb8();
        assert_eq!(picture.dimensions(), SIZE);
        let wanted = (f64::from(level) - 16.0) * 255.0 / 219.0;
        assert!((f64::from(picture.get_pixel(30, 30)[0]) - wanted).abs() < 4.0);
    }

    save_sound(&from, 0.5..1.0, &file("part.wav")).unwrap();
    let info = probe(&file("part.wav")).unwrap();
    assert!((info.duration - 0.5).abs() < 1e-3 && info.video.is_none());
    let read = |path: &Path, at: i64| {
        let mut samples = vec![[0.0f32; 2]; 100];
        SoundReader::open(path)
            .unwrap()
            .read(at, &mut samples)
            .unwrap();
        samples
    };
    let (old, new) = (read(&from, 24100), read(&file("part.wav"), 100));
    assert!(
        old.iter()
            .zip(&new)
            .all(|(a, b)| (a[0] - b[0]).abs() < 1e-3)
    );
    assert!(new.iter().any(|s| s[0].abs() > 0.1));
}

//! Joining clips, their sound, and smaller copies, with real files.

mod common;

use ave_core::transcript::{Segment, Transcript};
use common::{Setup, has, setup};
use serde_json::json;

fn two_clips(s: &mut Setup) -> (String, String) {
    s.run("add_clip", json!({"media": "talk.mp4", "to": 2}));
    s.run("add_clip", json!({"media": "talk.mp4", "from": 4, "to": 6}));
    let t = s.timeline();
    let clips = &t.tracks[0].clips;
    (clips[0].id.clone(), clips[1].id.clone())
}

#[test]
fn sound_is_extracted_and_put_back() {
    let (mut s, clip) = Setup::with_clip();
    let text = s.run("extract_audio", json!({"clip": clip}));
    has(&text, "talk.mp4 (audio)");
    has(&text, "follows clip");
    let sound = s.timeline().tracks[1].clips[0].id.clone();
    let text = s.run("set_clip_lock", json!({"clip": sound, "locked": false}));
    has(&text, "not locked to it");
    has(
        &s.fails("extract_audio", json!({"clip": clip})),
        "no sound that can be moved",
    );
    has(
        &s.fails("set_clip_lock", json!({"clip": clip, "locked": true})),
        "not taken out of a video clip",
    );
    s.run("extract_audio", json!({"clip": clip, "back": true}));
    let t = s.timeline();
    assert!(t.tracks.len() == 1 && !t.tracks[0].clips[0].audio_muted);
}

#[test]
fn parts_of_a_shot_are_joined_without_a_new_file() {
    let (mut s, clip) = Setup::with_clip();
    s.run("split_clip", json!({"clip": clip, "at": 2}));
    let ids: Vec<String> = s.timeline().tracks[0]
        .clips
        .iter()
        .map(|c| c.id.clone())
        .collect();
    has(&s.run("join_clips", json!({"clips": ids})), "from 0 to 6");
    let t = s.timeline();
    assert_eq!(t.tracks[0].clips.len(), 1);
    has(
        &s.fails("join_clips", json!({"clips": [clip]})),
        "two or more",
    );
}

#[test]
fn different_shots_are_drawn_into_one_file() {
    let mut s = setup();
    let (a, b) = two_clips(&mut s);
    s.run("move_item", json!({"id": b, "to": 3}));
    let file = s.timeline().tracks[0].clips[0].file.clone();
    let segment = |text: &str, start: f64| Segment {
        text: text.into(),
        start,
        end: start + 1.0,
        ..Segment::default()
    };
    let said = Transcript {
        language: Some("en".into()),
        segments: vec![
            segment("Hello", 0.5),
            segment("Cut", 2.5),
            segment("Bye", 4.5),
        ],
    };
    let mut library = s.here.library.lock().unwrap();
    library.save_transcript(&file, &said).unwrap();
    drop(library);

    has(
        &s.run("join_clips", json!({"clips": [b, a]})),
        "from 0 to 4",
    );
    let t = s.timeline();
    let [clip] = t.tracks[0].clips.as_slice() else {
        panic!("{:?}", t.tracks[0].clips);
    };
    assert_ne!(clip.file, file);
    let library = s.here.library.lock().unwrap();
    let media = library.media(&s.here.project).unwrap();
    let item = media.iter().find(|m| m.file == clip.file).unwrap();
    assert_eq!(item.details.name, "talk.mp4 and 1 more");
    // As large as the footage, not as the project.
    assert_eq!((item.size.width, item.size.height), (Some(64), Some(32)));
    // The words moved along with the cut.
    let words = library.transcript(&clip.file).unwrap().unwrap();
    let words: Vec<_> = words.segments.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(words, ["Hello", "Bye"]);
    let folder = library.file_path("");
    drop(library);

    // It shows what was there: the brightness jumps where the cut is.
    let bright = |file: &str, at: f64| {
        let path = folder.join(file);
        let picture = s.folder.path().join("frame.png");
        ave_export::save_frame(&path, at, &picture).unwrap();
        let picture = image::open(&picture).unwrap().to_rgb8();
        i32::from(picture.get_pixel(32, 16)[0])
    };
    for (joined, original) in [(1.05, 1.05), (3.05, 5.05)] {
        let (now, was) = (bright(&clip.file, joined), bright(&file, original));
        assert!((now - was).abs() <= 4, "{joined}: {now} and {was}");
    }
}

#[test]
fn large_videos_get_a_smaller_copy() {
    let (mut s, clip) = Setup::with_clip();
    has(
        &s.fails("shrink_video", json!({"media": "talk.mp4"})),
        "not larger",
    );
    s.run("trim_item", json!({"id": clip, "start": 1}));
    let before = s.timeline().tracks[0].clips[0].clone();
    let text = s.run("shrink_video", json!({"media": "talk.mp4", "height": 16}));
    has(&text, "talk.mp4 (14p)");
    let t = s.timeline();
    let clip = &t.tracks[0].clips[0];
    assert_ne!(clip.file, before.file);
    assert_eq!((clip.trim_start, clip.trim_end), (1.0, before.trim_end));
    let library = s.here.library.lock().unwrap();
    let media = library.media(&s.here.project).unwrap();
    let item = media.iter().find(|m| m.file == clip.file).unwrap();
    assert!(item.size.height <= Some(16), "{:?}", item.size);
    assert!(media.iter().any(|m| m.file == before.file));
}

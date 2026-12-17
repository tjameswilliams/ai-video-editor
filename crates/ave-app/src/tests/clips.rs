//! Menus, several clips at once, clips on the preview, tracks and the media.

use std::time::Duration;

use super::*;
pub use crate::works::State as Work;

/// A sound at a steady loudness with silence from 1 to 2 of its 3 seconds.
pub fn sound(folder: &Path) -> PathBuf {
    let path = folder.join("talk.wav");
    let rate = 16_000u32;
    let samples: Vec<u8> = (0..rate * 3)
        .flat_map(|i| {
            let loud = !(rate..2 * rate).contains(&i);
            let wave = (f64::from(i) * 0.2).sin() * 12_000.0;
            (if loud { wave as i16 } else { 0 }).to_le_bytes()
        })
        .collect();
    let size = samples.len() as u32;
    let mut file = b"RIFF".to_vec();
    file.extend((36 + size).to_le_bytes());
    file.extend(b"WAVEfmt ");
    file.extend(16u32.to_le_bytes());
    file.extend([1, 0, 1, 0]);
    file.extend(rate.to_le_bytes());
    file.extend((rate * 2).to_le_bytes());
    file.extend([2, 0, 16, 0]);
    file.extend(b"data");
    file.extend(size.to_le_bytes());
    file.extend(samples);
    std::fs::write(&path, file).unwrap();
    path
}

impl Test {
    pub fn choose_at(&self, at: Point<Pixels>, entry: &str, cx: &mut VisualTestContext) {
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::default());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::default());
        cx.run_until_parked();
        self.click_row(entry, cx);
    }

    /// Replaces all the text of a field that does not select it by itself.
    fn rename(&self, id: &'static str, text: &str, key: &str, cx: &mut VisualTestContext) {
        self.click(id, cx);
        cx.simulate_keystrokes("cmd-a");
        cx.simulate_input(text);
        cx.simulate_keystrokes(key);
        cx.run_until_parked();
    }

    fn selected(&self, cx: &mut VisualTestContext) -> Vec<String> {
        self.session
            .read_with(cx, |s, _| s.open.as_ref().unwrap().selected.clone())
    }

    /// The name of a track, left of it.
    fn track_name(&self, track: usize, cx: &mut VisualTestContext) -> Point<Pixels> {
        let at = self.at(0.0, track, cx);
        point(px(252.0), at.y - px(10.0))
    }

    fn starts(&self, track: usize, cx: &mut VisualTestContext) -> Vec<f64> {
        let clips = &self.timeline(cx).tracks[track].clips;
        let mut starts: Vec<f64> = clips.iter().map(|c| c.start).collect();
        starts.sort_by(f64::total_cmp);
        starts
    }

    /// Waits for work on files. Returns what is left to read.
    pub fn done(&self, cx: &mut VisualTestContext) -> Option<Work> {
        for _ in 0..1500 {
            cx.run_until_parked();
            let works = self.window.read_with(cx, |w, _| w.works.clone());
            if !works.read_with(cx, |w, _| w.is_working()) {
                return works.read_with(cx, |w, _| w.last());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("it never ended");
    }
}

/// Two clips of 3 and 1 seconds after each other on one track.
fn with_two(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = start(true, cx);
    let cx = &mut visual;
    let long = video(test.folder.path(), "long.mp4", 90);
    let short = video(test.folder.path(), "short.mp4", 30);
    test.drop_files(&[&long, &short], cx);
    test.session.update(cx, |s, cx| {
        let join = |t: &mut Timeline| {
            let (track, clip) = (t.tracks[0].id.clone(), t.tracks[1].clips[0].id.clone());
            t.move_clip(&clip, 3.0, Some(&track), false)?;
            let empty = t.tracks[1].id.clone();
            t.delete_track(&empty)
        };
        s.edit("Join", join, cx);
    });
    cx.run_until_parked();
    (test, visual)
}

#[gpui_kit::test]
fn several_clips_are_moved_and_changed_together(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_two(cx);
    cx.simulate_keystrokes("cmd-a");
    cx.run_until_parked();
    assert_eq!(test.selected(cx).len(), 2);
    let (from, to) = (test.at(1.0, 0, cx), test.at(3.0, 0, cx));
    test.drag(from, to, cx);
    let starts = test.starts(0, cx);
    assert!(near(starts[0], 2.0) && near(starts[1], 5.0), "{starts:?}");
    assert_eq!(test.selected(cx).len(), 2);
    assert_eq!(test.undo(cx).as_deref(), Some("Move"));

    test.enter("volume", "50", "enter", cx);
    test.enter("fadein", "0.2", "enter", cx);
    let clips = test.timeline(cx).tracks[0].clips.clone();
    assert!(clips.iter().all(|c| c.volume == 0.5 && c.fade_in == 0.2));
    test.click("flip-h", cx);
    test.enter("size", "40", "enter", cx);
    let clips = test.timeline(cx).tracks[0].clips.clone();
    assert!(clips.iter().all(|c| c.flip_h && c.placement.width == 40.0));
    cx.simulate_keystrokes("cmd-z");
    let clips = test.timeline(cx).tracks[0].clips.clone();
    assert!(clips.iter().all(|c| c.placement == Placement::FULL));

    // A number that differs is not changed by looking at it.
    test.select(3.0, 0, cx);
    assert_eq!(test.selected(cx).len(), 1);
    test.enter("volume", "80", "enter", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.run_until_parked();
    let before = test.timeline(cx);
    test.click("volume", cx);
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(test.timeline(cx), before);
    assert_eq!(test.problem(cx), None);
}

#[gpui_kit::test]
fn clips_are_joined_from_the_menu(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_two(cx);
    cx.simulate_keystrokes("cmd-a");
    cx.run_until_parked();
    let at = test.at(1.0, 0, cx);
    test.choose_at(at, "Join 2 clips", cx);
    assert_eq!(test.done(cx), None);
    let clips = test.timeline(cx).tracks[0].clips.clone();
    assert_eq!(clips.len(), 1);
    assert!(near(clips[0].end(), 4.0));
    assert_eq!(test.selected(cx), [clips[0].id.clone()]);
    assert_eq!(test.media(cx)[0].details.name, "long and 1 more");
    assert_eq!(test.undo(cx).as_deref(), Some("Join clips"));

    // One clip cannot be joined.
    cx.simulate_keystrokes("cmd-j");
    cx.run_until_parked();
    assert!(test.problem(cx).unwrap().contains("two or more"));
}

#[gpui_kit::test]
fn clips_are_dragged_on_the_preview(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_two(cx);
    cx.simulate_keystrokes("escape");
    let frame = test.window.read_with(cx, |w, cx| w.handles.read(cx).place);
    let at = |x: f32, y: f32| {
        let (width, height) = (frame.size.width, frame.size.height);
        frame.origin + point(width * (x / 100.0), height * (y / 100.0))
    };
    let placement = |cx: &mut _| {
        let t = test.timeline(cx);
        t.tracks[0]
            .clips
            .iter()
            .find(|c| c.start == 0.0)
            .unwrap()
            .placement
    };
    // The first drag only selects it, as it fills the frame.
    test.session.update(cx, |s, cx| s.select(None, false, cx));
    test.drag(at(50.0, 50.0), at(70.0, 50.0), cx);
    assert_eq!(placement(cx), Placement::FULL);
    assert_eq!(test.selected(cx).len(), 1);
    test.drag(at(50.0, 50.0), at(70.0, 40.0), cx);
    let now = placement(cx);
    assert!(
        (now.x - 70.0).abs() < 0.3 && (now.y - 40.0).abs() < 0.3,
        "{now:?}"
    );
    assert_eq!(test.undo(cx).as_deref(), Some("Change position"));
    cx.simulate_keystrokes("cmd-z");

    // From the bottom right corner, keeping its proportions.
    test.drag(at(100.0, 100.0), at(50.0, 50.0), cx);
    let now = placement(cx);
    assert!(
        (now.width - 50.0).abs() < 0.3 && now.width == now.height,
        "{now:?}"
    );
    assert!(
        (now.x - 25.0).abs() < 0.3 && (now.y - 25.0).abs() < 0.3,
        "{now:?}"
    );
    assert_eq!(test.undo(cx).as_deref(), Some("Change size"));
}

#[gpui_kit::test]
fn the_preview_lists_what_is_there_and_keeps_frames(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_two(cx);
    let clip = test.timeline(cx).tracks[0].clips[0].id.clone();
    let shape = test.add_graphic("shape.rect", cx);
    test.session.update(cx, |s, cx| {
        let put = |o: &mut Overlay| o.placement = Placement::FULL;
        s.edit("Put", |t| t.change_overlay(&shape.id, put), cx);
    });
    cx.run_until_parked();
    let frame = test.window.read_with(cx, |w, cx| w.handles.read(cx).place);
    let middle = frame.center();
    test.choose_at(middle, "long", cx);
    assert_eq!(test.selected(cx), [clip]);

    test.choose_at(middle, "Add this frame to the media", cx);
    assert!(matches!(test.done(cx), Some(Work::Noted(_))));
    let media = test.media(cx);
    assert_eq!(media[0].kind, ave_store::MediaKind::Image);
    assert_eq!(
        (media[0].size.width, media[0].size.height),
        (Some(64), Some(64))
    );
}

#[gpui_kit::test]
fn sound_is_taken_out_and_put_back(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_two(cx);
    test.select(1.0, 0, cx);
    test.click("extract-sound", cx);
    let t = test.timeline(cx);
    assert_eq!(
        (t.tracks.len(), t.tracks[1].name.as_str()),
        (2, "long (audio)")
    );
    assert!(t.tracks[1].clips[0].locked);
    test.click("sound-back", cx);
    assert_eq!(test.timeline(cx).tracks.len(), 1);
}

#[gpui_kit::test]
fn tracks_are_changed_in_their_panel_and_menu(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    let other = video(test.folder.path(), "b.mp4", 30);
    test.drop_files(&[&file, &other], cx);
    let name = test.track_name(0, cx);
    cx.simulate_click(name, Modifiers::default());
    cx.run_until_parked();
    test.rename("track-name-field", "Main", "enter", cx);
    test.enter("volume", "60", "enter", cx);
    let track = test.timeline(cx).tracks[0].clone();
    assert_eq!((track.name.as_str(), track.volume), ("Main", 0.6));
    test.click("track-down", cx);
    let names = |cx: &mut _| {
        let tracks = test.timeline(cx).tracks;
        tracks.iter().map(|t| t.name.clone()).collect::<Vec<_>>()
    };
    assert_eq!(names(cx), ["b", "Main"]);
    // An empty name is put back.
    test.click("track-name-field", cx);
    cx.simulate_keystrokes("cmd-a backspace enter");
    cx.run_until_parked();
    assert_eq!(names(cx), ["b", "Main"]);

    // Closes the panel, whose buttons are called the same.
    let name = test.track_name(1, cx);
    cx.simulate_click(name, Modifiers::default());
    cx.run_until_parked();
    test.choose_at(name, "Move up", cx);
    assert_eq!(names(cx), ["Main", "b"]);
    let name = test.track_name(1, cx);
    test.choose_at(name, "Delete track", cx);
    assert_eq!(names(cx), ["Main"]);
    let name = test.track_name(0, cx);
    test.choose_at(name, "Select everything on it", cx);
    assert_eq!(test.selected(cx).len(), 1);
}

#[gpui_kit::test]
fn silence_is_shown_and_removed(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = sound(test.folder.path());
    test.drop_files(&[&file], cx);
    let at = test.at(0.5, 0, cx) - point(px(0.0), px(6.0));
    test.choose_at(at, "Remove silence...", cx);
    for _ in 0..500 {
        cx.run_until_parked();
        let form = test.window.read_with(cx, |w, _| w.silence_form()).unwrap();
        if form.read_with(cx, |f, _| f.is_ready()) {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    test.click("apply-silence", cx);
    let t = test.timeline(cx);
    assert_eq!(t.tracks[0].clips.len(), 2);
    // A tenth of a second is left on each side.
    assert!((t.duration() - 2.2).abs() < 0.1, "{}", t.duration());
    assert_eq!(test.undo(cx).as_deref(), Some("Remove silence"));
    assert!(test.window.read_with(cx, |w, _| w.silence_form()).is_none());
}

#[gpui_kit::test]
fn files_are_described_and_removed(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 30);
    test.drop_files(&[&file], cx);
    let id = test.media(cx)[0].id.clone();
    let row = |cx: &mut VisualTestContext| {
        cx.run_until_parked();
        let id: &'static str = format!("media-{id}").leak();
        cx.update(|window, _| window.find(id).bounds().center())
    };
    let at = row(cx);
    test.choose_at(at, "Make it a favorite", cx);
    assert!(test.media(cx)[0].details.favorite);
    let at = row(cx);
    test.choose_at(at, "About this file...", cx);
    test.rename("media-name", "Sunset", "tab", cx);
    test.enter("media-tags", "sea, evening", "tab", cx);
    test.click("save-media", cx);
    let details = test.media(cx)[0].details.clone();
    assert_eq!((details.name.as_str(), details.tags.len()), ("Sunset", 2));
    assert!(details.favorite);

    // It is on the timeline, so it cannot go before the clip.
    let at = row(cx);
    test.choose_at(at, "About this file...", cx);
    test.click("remove-media", cx);
    assert!(!cx.has_pending_prompt());
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    test.select(0.5, 0, cx);
    cx.simulate_keystrokes("backspace");
    cx.run_until_parked();
    let at = row(cx);
    test.choose_at(at, "About this file...", cx);
    test.click("remove-media", cx);
    cx.simulate_prompt_answer("Remove");
    cx.run_until_parked();
    assert!(test.media(cx).is_empty());
}

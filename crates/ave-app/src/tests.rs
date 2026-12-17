//! Drives the whole window without a screen or speakers.

mod ai;
mod chat;
mod clips;
mod connections;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;
mod graphics;
mod guides;
mod making;
mod markers;
mod projects;
mod recording;
mod scenes;
mod transcripts;
mod updates;
mod welcome;
mod zooms;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ave_ai::MemoryKeys;
use ave_capture::pretend::Pretend;
use ave_core::clipboard::InTheWay;
use ave_core::effects::Rgb;
use ave_core::model::{Clip, Overlay, Placement, Rotation, Timeline, TrackKind, TransitionKind};
use ave_core::settings::ClipSetting;
use ave_media::{MediaWriter, OutputSettings, Quality, nv12_frame};
use ave_store::{Library, MediaItem};
use gpui_kit::prelude::*;
use gpui_kit::test::TestWindowExt;
use gpui_kit::{
    Entity, ExternalPaths, FileDropEvent, Modifiers, MouseButton, Pixels, Point, TestAppContext,
    VisualTestContext, point, px,
};
use tempfile::TempDir;

use crate::exporter::{Exporter, State};
use crate::layout::{NAMES, RULER};
use crate::session::Session;
use crate::window::MainWindow;

/// Writes a short gray video.
fn video(folder: &Path, name: &str, frames: u32) -> PathBuf {
    let path = folder.join(name);
    let settings = OutputSettings {
        width: 64,
        height: 64,
        frame_rate: (30, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(&path, &settings).unwrap();
    for _ in 0..frames {
        let mut frame = nv12_frame(64, 64);
        frame.data_mut(0).fill(120);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    path
}

struct Test {
    session: Entity<Session>,
    window: Entity<MainWindow>,
    equipment: Arc<Pretend>,
    folder: TempDir,
}

/// Opens the window on a new library, with one project when `project` is set.
fn start(project: bool, cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    open(project, true, cx)
}

/// The same, where people may not have seen the window before.
fn open(project: bool, welcomed: bool, cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    // The player and the exporter report from threads of their own.
    cx.executor().allow_parking();
    let folder = tempfile::tempdir().unwrap();
    let mut library = Library::open(folder.path().join("library")).unwrap();
    library
        .set_setting(crate::welcome::WELCOMED, &welcomed)
        .unwrap();
    cx.update(crate::set_up);
    let session = cx.new(|_| Session::new(library, true));
    let equipment = Arc::new(Pretend::default());
    let opening = cx.update(|cx| {
        let (session, equipment) = (session.clone(), equipment.clone());
        gpui_kit::open_window(Default::default(), cx, |window, cx| {
            let keys = Arc::new(MemoryKeys::default());
            cx.new(|cx| MainWindow::new(session, keys, equipment, window, cx))
        })
    });
    cx.run_until_parked();
    let (window, main) = cx.foreground_executor().block_on(opening).unwrap();
    if project {
        session.update(cx, |s, cx| {
            assert!(s.create_project("Film", None, (64, 64), 30.0, cx));
        });
    }
    cx.run_until_parked();
    let mut visual = VisualTestContext::from_window(window, cx);
    // Fields only hear about focus in the window in front.
    visual.update(|window, _| window.activate_window());
    visual.run_until_parked();
    let test = Test {
        session,
        window: main,
        equipment,
        folder,
    };
    (test, visual)
}

fn shows(id: &'static str, cx: &mut VisualTestContext) -> bool {
    cx.update(|window, _| window.try_find(id).is_some())
}

/// Waits until something is on the screen.
fn until_shows(id: &'static str, cx: &mut VisualTestContext) {
    for _ in 0..1000 {
        cx.run_until_parked();
        if shows(id, cx) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    panic!("{id} never appeared");
}

impl Test {
    fn timeline(&self, cx: &mut VisualTestContext) -> Timeline {
        self.session
            .read_with(cx, |s, _| (*s.open.as_ref().unwrap().timeline).clone())
    }

    fn problem(&self, cx: &mut VisualTestContext) -> Option<String> {
        self.session.read_with(cx, |s, _| s.problem.clone())
    }

    fn position(&self, cx: &mut VisualTestContext) -> f64 {
        let read = |s: &Session, _: &_| s.open.as_ref().unwrap().player.position();
        self.session.read_with(cx, read)
    }

    fn drop_files(&self, files: &[&Path], cx: &mut VisualTestContext) {
        let position = point(px(600.0), px(300.0));
        let paths = ExternalPaths(files.iter().map(|f| f.to_path_buf()).collect());
        cx.simulate_event(FileDropEvent::Entered { position, paths });
        cx.simulate_event(FileDropEvent::Submit { position });
        cx.run_until_parked();
    }

    /// A place on the timeline panel, in the middle of a video track. The
    /// timeline shows 50 pixels a second.
    fn at(&self, time: f64, track: usize, cx: &mut VisualTestContext) -> Point<Pixels> {
        let size = cx.update(|window, _| window.viewport_size());
        let top = size.height - px(260.0);
        let left = px(240.0 + NAMES as f32 + time as f32 * 50.0);
        point(left, top + px(RULER as f32 + 28.0 + 56.0 * track as f32))
    }

    /// The same on the first track when that is one with graphics.
    fn at_graphic(&self, time: f64, cx: &mut VisualTestContext) -> Point<Pixels> {
        self.at(time, 0, cx) - point(px(0.0), px(10.0))
    }

    /// Adds a graphic and returns it. It is selected then.
    fn add_graphic(&self, id: &str, cx: &mut VisualTestContext) -> Overlay {
        let graphic = ave_graphics::find(id).unwrap();
        self.session.update(cx, |s, cx| {
            s.add_graphic(graphic, Default::default(), cx);
        });
        cx.run_until_parked();
        self.graphic(cx)
    }

    /// The selected graphic.
    fn graphic(&self, cx: &mut VisualTestContext) -> Overlay {
        let read = |s: &Session, _: &_| s.open.as_ref().unwrap().graphic().unwrap().clone();
        self.session.read_with(cx, read)
    }

    fn undo(&self, cx: &mut VisualTestContext) -> Option<String> {
        let undo = |s: &Session, _: &_| s.open.as_ref().unwrap().undo.clone();
        self.session.read_with(cx, undo)
    }

    /// Clicks a clip to select it.
    fn select(&self, time: f64, track: usize, cx: &mut VisualTestContext) {
        let at = self.at(time, track, cx);
        cx.simulate_click(at, Modifiers::default());
        cx.run_until_parked();
    }

    fn click(&self, id: &'static str, cx: &mut VisualTestContext) {
        cx.update(|window, cx| window.click(id, cx));
        cx.run_until_parked();
    }

    /// Replaces the text of a field and presses a key.
    fn enter(&self, id: &'static str, text: &str, key: &str, cx: &mut VisualTestContext) {
        self.click(id, cx);
        cx.simulate_input(text);
        cx.simulate_keystrokes(key);
        cx.run_until_parked();
    }

    fn media(&self, cx: &mut VisualTestContext) -> Vec<MediaItem> {
        self.session
            .read_with(cx, |s, _| s.open.as_ref().unwrap().media.clone())
    }

    fn exporter(&self, cx: &mut VisualTestContext) -> Entity<Exporter> {
        self.window.read_with(cx, |w, _| w.exporter.clone())
    }

    /// Repeats the first clip, so that exporting takes a while.
    fn make_it_long(&self, cx: &mut VisualTestContext) {
        self.session.update(cx, |s, cx| {
            s.edit(
                "Repeat",
                |t| {
                    let id = t.tracks[0].clips[0].id.clone();
                    for _ in 0..400 {
                        let copied = t.copy(std::slice::from_ref(&id)).unwrap();
                        t.paste(&copied, t.duration(), InTheWay::Keep)?;
                    }
                    Ok(())
                },
                cx,
            );
        });
    }

    /// Goes through the export form, saving as `name` in the test's folder.
    fn export_as(&self, name: &str, cx: &mut VisualTestContext) -> PathBuf {
        self.click("choose-export-file", cx);
        let output = self.folder.path().join(name);
        cx.simulate_new_path_selection(|_| Some(output.clone()));
        cx.run_until_parked();
        output
    }

    /// Waits for the running export and returns how it went.
    fn exported(&self, cx: &mut VisualTestContext) -> String {
        let exporter = self.exporter(cx);
        for _ in 0..600 {
            cx.run_until_parked();
            let ended = exporter.read_with(cx, |e, _| match &e.state {
                State::Running(_) => None,
                State::Idle => Some("nothing".to_string()),
                State::Done(path) => Some(format!("done: {}", path.display())),
                State::Failed(problem) => Some(problem.clone()),
            });
            if let Some(ended) = ended {
                return ended;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("the export never ended");
    }

    fn drag(&self, from: Point<Pixels>, to: Point<Pixels>, cx: &mut VisualTestContext) {
        cx.simulate_mouse_move(from, None, Modifiers::default());
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(to, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::default());
        cx.run_until_parked();
    }
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() < 0.03
}

#[gpui_kit::test]
fn dropped_files_each_get_a_track(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let long = video(test.folder.path(), "long.mp4", 90);
    let short = video(test.folder.path(), "short.mp4", 30);
    test.drop_files(&[&long, &short], cx);
    let timeline = test.timeline(cx);
    let names: Vec<_> = timeline.tracks.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["long", "short"]);
    assert!(near(timeline.tracks[0].clips[0].end(), 3.0));
    assert!(near(timeline.tracks[1].clips[0].end(), 1.0));
    assert!(timeline.tracks.iter().all(|t| t.kind == TrackKind::Video));
    let media = |s: &Session, _: &_| (s.open.as_ref().unwrap().media.len(), s.importing);
    assert_eq!(test.session.read_with(cx, media), (2, 0));
    // Each file can be undone on its own.
    cx.simulate_keystrokes("cmd-z");
    assert_eq!(test.timeline(cx).tracks.len(), 1);
    cx.simulate_keystrokes("cmd-shift-z");
    assert_eq!(test.timeline(cx), timeline);
}

#[gpui_kit::test]
fn bad_files_are_explained_and_the_rest_still_arrive(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let good = video(test.folder.path(), "good.mp4", 30);
    let bad = test.folder.path().join("notes.mp4");
    std::fs::write(&bad, "not a video").unwrap();
    let picture = test.folder.path().join("logo.PNG");
    std::fs::write(&picture, "").unwrap();
    test.drop_files(&[&good, &bad], cx);
    assert_eq!(
        test.problem(cx).as_deref(),
        Some("notes: this is not a video or sound file")
    );
    assert_eq!(test.timeline(cx).tracks.len(), 1);
    test.drop_files(&[&picture], cx);
    assert!(
        test.problem(cx)
            .unwrap()
            .contains("this picture cannot be opened")
    );
    // A failed file leaves the one before it alone, whichever comes first.
    test.drop_files(&[&bad, &good], cx);
    assert!(test.problem(cx).unwrap().contains("notes"));
    assert_eq!(test.timeline(cx).tracks.len(), 2);
}

#[gpui_kit::test]
fn dropping_without_a_project_says_what_to_do(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(false, cx);
    let file = video(test.folder.path(), "a.mp4", 30);
    test.drop_files(&[&file], cx);
    assert_eq!(
        test.problem(cx).as_deref(),
        Some("Open or create a project first")
    );
}

#[gpui_kit::test]
fn clips_are_moved_trimmed_split_and_deleted(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file, &file], cx);

    let (from, to) = (test.at(1.0, 0, cx), test.at(3.0, 0, cx));
    test.drag(from, to, cx);
    assert!(near(test.timeline(cx).tracks[0].clips[0].start, 2.0));

    let (from, to) = (test.at(4.98, 0, cx), test.at(4.0, 0, cx));
    test.drag(from, to, cx);
    assert!(near(test.timeline(cx).tracks[0].clips[0].end(), 4.02));

    // Onto the other track, then back with one undo.
    let before = test.timeline(cx);
    let (from, to) = (test.at(3.0, 0, cx), test.at(5.0, 1, cx));
    test.drag(from, to, cx);
    let moved = test.timeline(cx);
    assert_eq!(
        (moved.tracks[0].clips.len(), moved.tracks[1].clips.len()),
        (0, 2)
    );
    cx.simulate_keystrokes("cmd-z");
    assert_eq!(test.timeline(cx), before);

    // Nothing selected: everything under the playhead is cut.
    let empty = test.at(6.0, 0, cx);
    cx.simulate_click(empty, Modifiers::default());
    test.session.update(cx, |s, cx| s.seek(2.5, cx));
    cx.simulate_keystrokes("s");
    let cut = test.timeline(cx);
    assert_eq!(
        (cut.tracks[0].clips.len(), cut.tracks[1].clips.len()),
        (2, 2)
    );
    assert_eq!(cut.tracks[1].clips[1].start, 2.5);

    // With a clip selected, only that one.
    let clip = test.at(1.0, 1, cx);
    cx.simulate_click(clip, Modifiers::default());
    cx.simulate_keystrokes("s");
    assert!(test.problem(cx).unwrap().contains("what is selected"));
    cx.simulate_keystrokes("backspace");
    let left = test.timeline(cx);
    assert_eq!(
        (left.tracks[0].clips.len(), left.tracks[1].clips.len()),
        (2, 1)
    );
}

#[gpui_kit::test]
fn a_click_is_not_an_edit(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    let before = test.timeline(cx);
    let from = test.at(1.0, 0, cx);
    test.drag(from, from + point(px(2.0), px(1.0)), cx);
    assert_eq!(test.timeline(cx), before);
    assert_eq!(test.undo(cx).as_deref(), Some("Add a"));
}

#[gpui_kit::test]
fn scrubbing_stands_on_frames_and_stops_at_the_end(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    let ruler = |time, cx: &mut _| test.at(time, 0, cx) - point(px(0.0), px(40.0));
    let (from, to) = (ruler(0.5, cx), ruler(1.51, cx));
    test.drag(from, to, cx);
    assert_eq!(test.position(cx), 1.5);
    cx.simulate_keystrokes("right");
    assert_eq!(test.position(cx), 46.0 / 30.0);
    cx.simulate_keystrokes("left left");
    assert_eq!(test.position(cx), 44.0 / 30.0);
    cx.simulate_keystrokes("end");
    assert_eq!(test.position(cx), test.timeline(cx).duration());
    cx.simulate_keystrokes("home left");
    assert_eq!(test.position(cx), 0.0);
}

#[gpui_kit::test]
fn typing_a_name_does_not_edit_or_play(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    let clip = test.at(1.0, 0, cx);
    cx.simulate_click(clip, Modifiers::default());
    test.session.update(cx, |s, cx| s.seek(1.0, cx));
    let before = test.timeline(cx);
    cx.simulate_keystrokes("cmd-n");
    cx.run_until_parked();
    cx.simulate_input("my s x");
    cx.simulate_keystrokes("backspace left enter");
    cx.run_until_parked();
    let names = |s: &Session, _: &_| {
        let names: Vec<_> = s.projects.iter().map(|p| p.name.clone()).collect();
        (names, s.open.as_ref().unwrap().name.clone())
    };
    let (names, open) = test.session.read_with(cx, names);
    assert_eq!(open, "my s");
    assert_eq!(names.len(), 2);
    // The first project was left as it was.
    let first = |s: &mut Session, cx: &mut gpui_kit::Context<Session>| {
        let film = s.projects.iter().find(|p| p.name == "Film").unwrap();
        let id = film.id.clone();
        s.open_project(&id, cx);
    };
    test.session.update(cx, first);
    assert_eq!(test.timeline(cx), before);
}

#[gpui_kit::test]
fn space_plays_whatever_was_clicked_last(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    cx.update(|window, cx| window.click("fit", cx));
    let playing = |s: &Session, _: &_| s.open.as_ref().unwrap().player.is_playing();
    cx.simulate_keystrokes("space");
    assert!(test.session.read_with(cx, playing));
    cx.simulate_keystrokes("space");
    assert!(!test.session.read_with(cx, playing));
    cx.update(|window, cx| window.click("play", cx));
    assert!(test.session.read_with(cx, playing));
    cx.simulate_keystrokes("space");
    assert!(!test.session.read_with(cx, playing));
}

#[gpui_kit::test]
fn escape_leaves_the_new_project_form(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    cx.simulate_keystrokes("cmd-n");
    cx.simulate_input("Another");
    // The keys of the window behind the form must do nothing.
    cx.simulate_keystrokes("tab space s backspace");
    let playing = |s: &Session, _: &_| s.open.as_ref().unwrap().player.is_playing();
    assert!(!test.session.read_with(cx, playing));
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 1);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    let projects = |s: &Session, _: &_| s.projects.len();
    assert_eq!(test.session.read_with(cx, projects), 1);
    cx.simulate_keystrokes("space");
    assert!(test.session.read_with(cx, playing));
}

/// One 3 second clip, selected.
fn with_clip(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = start(true, cx);
    let cx = &mut visual;
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file], cx);
    test.select(1.0, 0, cx);
    (test, visual)
}

#[gpui_kit::test]
fn typed_numbers_change_the_clip_and_can_be_undone(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let clip = |cx: &mut _| -> Clip { test.timeline(cx).tracks[0].clips[0].clone() };
    test.enter("volume", "50", "enter", cx);
    assert_eq!(clip(cx).volume, 0.5);
    assert_eq!(test.undo(cx).as_deref(), Some("Change volume"));
    // Out of range is brought back into it, and units are allowed.
    test.enter("volume", "900 %", "enter", cx);
    assert_eq!(clip(cx).volume, 2.0);
    test.enter("speed", "1,5x", "enter", cx);
    assert_eq!(clip(cx).speed, 1.5);
    assert!(near(clip(cx).end(), 2.0));
    // After Enter the keys belong to the timeline again.
    cx.simulate_keystrokes("cmd-z");
    assert_eq!(clip(cx).speed, 1.0);

    // Nonsense and Escape both leave the clip alone.
    let before = test.timeline(cx);
    test.enter("volume", "loud", "enter", cx);
    test.enter("volume", "10", "escape", cx);
    assert_eq!(test.timeline(cx), before);
    cx.simulate_keystrokes("cmd-z");
    assert_eq!(clip(cx).volume, 0.5);
}

#[gpui_kit::test]
fn a_number_still_being_typed_goes_to_its_own_clip(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 90);
    test.drop_files(&[&file, &file], cx);
    test.select(1.0, 0, cx);
    test.click("volume", cx);
    cx.simulate_input("25");
    test.select(1.0, 1, cx);
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks[0].clips[0].volume, 0.25);
    assert_eq!(timeline.tracks[1].clips[0].volume, 1.0);
    // The keys work on the timeline again.
    cx.simulate_keystrokes("backspace");
    assert_eq!(test.timeline(cx).tracks[1].clips.len(), 0);
}

#[gpui_kit::test]
fn dragging_a_slider_shows_the_change_and_makes_it_once(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let volume = |cx: &mut _| test.timeline(cx).tracks[0].clips[0].volume;
    let field = cx.update(|window, _| window.find("volume").bounds());
    let at = |x: f32| point(field.left() - px(x), field.center().y);
    let none = Modifiers::default();
    cx.simulate_mouse_move(at(65.0), None, none);
    cx.simulate_mouse_down(at(65.0), MouseButton::Left, none);
    for x in [60.0, 50.0, 40.0] {
        cx.simulate_mouse_move(at(x), MouseButton::Left, none);
    }
    let shown = volume(cx);
    assert!(shown > 1.0 && shown < 2.0, "{shown}");
    assert_eq!(test.undo(cx).as_deref(), Some("Add a"));
    cx.simulate_mouse_up(at(40.0), MouseButton::Left, none);
    cx.run_until_parked();
    assert_eq!(volume(cx), shown);
    cx.simulate_keystrokes("cmd-z");
    assert_eq!(volume(cx), 1.0);
    assert_eq!(test.undo(cx).as_deref(), Some("Add a"));
}

#[gpui_kit::test]
fn pictures_are_placed_turned_and_held(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let clip = |cx: &mut _| -> Clip { test.timeline(cx).tracks[0].clips[0].clone() };
    test.enter("size", "40", "enter", cx);
    test.enter("x", "25", "enter", cx);
    let small = Placement {
        x: 25.0,
        ..Placement::FULL.scaled(40.0)
    };
    assert_eq!(clip(cx).placement, small);
    test.click("fit-frame", cx);
    assert_eq!(clip(cx).placement, Placement::FULL);
    cx.update(|window, cx| window.click(("turn", 1usize), cx));
    test.click("flip-h", cx);
    test.click("reverse", cx);
    let turned = clip(cx);
    assert_eq!(turned.rotation, Rotation::Clockwise90);
    assert!(turned.flip_h && turned.reverse);

    test.session.update(cx, |s, cx| s.seek(1.0, cx));
    cx.run_until_parked();
    test.click("freeze", cx);
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks[0].clips.len(), 3);
    assert!(near(timeline.duration(), 6.0));
}

#[gpui_kit::test]
fn transitions_and_zooms_are_added_changed_and_removed(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.session.update(cx, |s, cx| s.seek(1.5, cx));
    cx.simulate_keystrokes("s");
    test.select(2.0, 0, cx);
    test.click("join-before", cx);
    let track = |cx: &mut _| test.timeline(cx).tracks[0].clone();
    let joined = track(cx);
    assert_eq!(joined.transitions[0].kind, TransitionKind::Crossfade);
    let length = |cx: &mut _| {
        let track = track(cx);
        let (start, end) = track.transitions[0].span(&track).unwrap();
        end - start
    };
    assert!(near(length(cx), 1.0));
    test.enter("transition(before)", "0.5", "enter", cx);
    assert!(near(length(cx), 0.5));
    test.click("unjoin-before", cx);
    assert!(track(cx).transitions.is_empty());
    assert!(near(track(cx).end(), 3.0));

    test.click("add-zoom", cx);
    test.enter("zoom(0, scale)", "3", "enter", cx);
    let zooms = |cx: &mut _| track(cx).clips[1].zooms.clone();
    assert_eq!(zooms(cx)[0].scale, 3.0);
    // An end before the start is refused, and the field says what is true.
    let before = zooms(cx);
    test.enter("zoom(0, end)", "0", "enter", cx);
    assert!(test.problem(cx).is_some());
    assert_eq!(zooms(cx), before);
    cx.update(|window, cx| window.click(("remove-zoom", 0usize), cx));
    assert!(zooms(cx).is_empty());
}

#[gpui_kit::test]
fn a_project_is_exported_to_the_chosen_file(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.click("export", cx);
    // Keys must not reach the timeline behind the form.
    cx.simulate_keystrokes("backspace");
    test.click("mov", cx);
    cx.update(|window, cx| window.click(("export-size", 99usize), cx));
    cx.simulate_input("99x50");
    cx.simulate_keystrokes("enter");
    assert!(!cx.did_prompt_for_new_path());
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("128x96");
    let output = test.export_as("Film", cx);
    let output = output.with_extension("mov");
    assert_eq!(test.exported(cx), format!("done: {}", output.display()));
    let info = ave_media::probe(&output).unwrap();
    let video = info.video.unwrap();
    assert_eq!((video.width, video.height), (128, 96));
    assert!(near(info.duration, 3.0));
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 1);
    // The form is gone and the keys work.
    cx.simulate_keystrokes("s backspace");
    assert_eq!(test.timeline(cx).duration(), 0.0);
}

#[gpui_kit::test]
fn an_export_can_be_cancelled_and_holds_back_quitting(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.make_it_long(cx);
    test.click("export", cx);
    let output = test.export_as("Film.mp4", cx);
    assert!(!cx.simulate_close());
    assert!(cx.has_pending_prompt());
    cx.simulate_prompt_answer("Keep exporting");
    cx.run_until_parked();
    test.click("cancel-export", cx);
    assert_eq!(test.exported(cx), "nothing");
    let left = std::fs::read_dir(test.folder.path()).unwrap();
    let names: Vec<_> = left.map(|f| f.unwrap().file_name()).collect();
    assert!(!output.exists() && names.len() == 2, "{names:?}");
    // With nothing running there is nothing to ask.
    assert!(cx.simulate_close());
}

#[gpui_kit::test]
fn a_failed_export_says_why(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.click("export", cx);
    test.export_as("missing folder/Film.mp4", cx);
    let problem = test.exported(cx);
    assert!(problem.contains("missing folder"), "{problem}");
    test.click("dismiss-export", cx);
    assert_eq!(test.exported(cx), "nothing");
}

/// Shows the effects of the selected clip.
fn with_effects(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = with_clip(cx);
    test.click("show-effects", &mut visual);
    (test, visual)
}

#[gpui_kit::test]
fn effects_are_switched_set_and_timed(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_effects(cx);
    let clip = |cx: &mut _| -> Clip { test.timeline(cx).tracks[0].clips[0].clone() };
    test.click("Posterize", cx);
    assert!(clip(cx).effects.posterize.enabled);
    assert_eq!(test.undo(cx).as_deref(), Some("Add effect: Posterize"));
    test.enter("effect(posterize, 0)", "40", "enter", cx);
    assert_eq!(clip(cx).effects.posterize.params.levels, 16);

    // Added after another effect, so that its range is second in the list.
    test.click("time-Posterize", cx);
    test.click("ColorCorrection", cx);
    test.enter("effect(colorcorrection, 0)", "-35", "enter", cx);
    assert_eq!(clip(cx).effects.color_correction.params.exposure, -0.35);
    assert_eq!(
        test.undo(cx).as_deref(),
        Some("Change effect: Color correction")
    );
    test.click("time-ColorCorrection", cx);
    test.enter("window(1, start)", "1", "enter", cx);
    test.enter("window(1, fadeout)", "0.25", "enter", cx);
    let windows = clip(cx).effect_windows;
    assert_eq!(windows[0].effect, ave_core::effects::EffectKind::Posterize);
    assert!(near(windows[0].end, 3.0));
    assert_eq!((windows[1].start, windows[1].ramp_out), (1.0, 0.25));
    // A range that ends before it starts is refused.
    test.enter("window(1, end)", "0.5", "enter", cx);
    assert!(test.problem(cx).is_some());
    assert!(near(clip(cx).effect_windows[1].end, 3.0));
    cx.update(|window, cx| window.click(("remove-window", 0usize), cx));
    assert_eq!(clip(cx).effect_windows.len(), 1);

    // Switching off keeps the settings.
    test.click("ColorCorrection", cx);
    let after = clip(cx).effects.color_correction;
    assert!(!after.enabled && after.params.exposure == -0.35);
}

#[gpui_kit::test]
fn colors_are_one_change_however_often_they_move(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_effects(cx);
    let color = |cx: &mut _| -> Rgb {
        let timeline = test.timeline(cx);
        timeline.tracks[0].clips[0].effects.chroma_key.params.color
    };
    test.click("ChromaKey", cx);
    let inspector = test.window.read_with(cx, |w, _| w.inspector.clone());
    let picker = inspector.read_with(cx, |i, _| i.color_pickers()[0].clone());
    let pick = |color: u32, close: bool, cx: &mut VisualTestContext| {
        picker.update_in(cx, |p, window, cx| {
            p.set_open(!close, cx);
            p.update_color(gpui_kit::rgb(color).into(), window, cx);
        });
        cx.run_until_parked();
    };
    pick(0x0000ff, false, cx);
    pick(0x0047bb, false, cx);
    // Shown, but not yet made.
    assert_eq!(color(cx), Rgb(0, 0x47, 0xbb));
    assert_eq!(test.undo(cx).as_deref(), Some("Add effect: Chroma key"));
    pick(0x00b140, true, cx);
    assert_eq!(color(cx), Rgb(0, 0xb1, 0x40));
    assert_eq!(test.undo(cx).as_deref(), Some("Change effect: Chroma key"));
    test.session.update(cx, |s, cx| s.undo(cx));
    cx.run_until_parked();
    assert_eq!(color(cx), Rgb(0, 255, 0));
}

#[gpui_kit::test]
fn track_effects_are_set_on_the_track(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    cx.update(|window, cx| window.click(("track-effects", 0usize), cx));
    cx.run_until_parked();
    test.click("Vhs", cx);
    test.enter("effect(vhs, 0)", "20", "enter", cx);
    let track = test.timeline(cx).tracks[0].clone();
    assert_eq!(track.effects.vhs.params.grain, 0.2);
    assert!(!track.clips[0].effects.vhs.enabled);
    test.click("time-Vhs", cx);
    assert!(near(test.timeline(cx).tracks[0].effect_windows[0].end, 3.0));
    // Nothing is selected, so this key must not delete anything.
    cx.simulate_keystrokes("backspace");
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 1);
    // A clip takes the panel back.
    test.select(1.0, 0, cx);
    test.enter("volume", "50", "enter", cx);
    assert_eq!(test.timeline(cx).tracks[0].clips[0].volume, 0.5);
}

#[gpui_kit::test]
fn the_region_is_dragged_on_the_preview(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_effects(cx);
    test.click("Region", cx);
    let region = |cx: &mut _| {
        let timeline = test.timeline(cx);
        let region = timeline.tracks[0].clips[0].effects.region.params;
        (region.x, region.y, region.width, region.height)
    };
    assert_eq!(region(cx), (35.0, 35.0, 30.0, 30.0));
    let place = test.window.read_with(cx, |w, cx| w.region.read(cx).place);
    let at = |x: f32, y: f32| {
        place.origin
            + point(
                place.size.width * (x / 100.0),
                place.size.height * (y / 100.0),
            )
    };
    let close = |a: (f32, f32, f32, f32), b: (f32, f32, f32, f32)| {
        let all = [a.0 - b.0, a.1 - b.1, a.2 - b.2, a.3 - b.3];
        assert!(all.iter().all(|d| d.abs() < 0.3), "{a:?} {b:?}");
    };
    test.drag(at(50.0, 50.0), at(30.0, 60.0), cx);
    close(region(cx), (15.0, 45.0, 30.0, 30.0));
    assert_eq!(test.undo(cx).as_deref(), Some("Move region"));
    test.drag(at(45.0, 75.0), at(65.0, 70.0), cx);
    close(region(cx), (15.0, 45.0, 50.0, 25.0));

    // In a mirrored picture the box follows the pointer, not the numbers.
    test.session.update(cx, |s, cx| {
        let id = s.open.as_ref().unwrap().selected[0].clone();
        let flip = |t: &mut Timeline| t.set_clip(&id, ClipSetting::FlipH(true));
        s.edit("Flip", flip, cx);
    });
    cx.run_until_parked();
    test.drag(at(60.0, 60.0), at(70.0, 60.0), cx);
    close(region(cx), (5.0, 45.0, 50.0, 25.0));

    // A click changes nothing, and outside the box there is nothing to drag.
    let before = test.timeline(cx);
    test.drag(at(60.0, 60.0), at(60.0, 60.0), cx);
    test.drag(at(10.0, 10.0), at(20.0, 20.0), cx);
    assert_eq!(test.timeline(cx), before);
}

#[gpui_kit::test]
fn clips_are_copied_cut_pasted_and_duplicated(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let starts = |cx: &mut _| -> Vec<f64> {
        let timeline = test.timeline(cx);
        let mut starts: Vec<_> = timeline.tracks[0].clips.iter().map(|c| c.start).collect();
        starts.sort_by(f64::total_cmp);
        starts
    };
    test.enter("volume", "50", "enter", cx);
    cx.simulate_keystrokes("cmd-c end cmd-v cmd-v");
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks[0].clips.len(), 3);
    assert!(near(timeline.duration(), 9.0));
    assert!(timeline.tracks[0].clips.iter().all(|c| c.volume == 0.5));
    assert_eq!(test.position(cx), timeline.duration());
    assert_eq!(test.undo(cx).as_deref(), Some("Paste"));

    // The last one pasted is selected. Cut, it is still there to paste.
    cx.simulate_keystrokes("cmd-x");
    assert_eq!(test.undo(cx).as_deref(), Some("Cut"));
    assert_eq!(starts(cx).len(), 2);
    cx.simulate_keystrokes("end cmd-v");
    assert_eq!(starts(cx).len(), 3);

    test.select(1.0, 0, cx);
    cx.simulate_keystrokes("cmd-d");
    let after = starts(cx);
    assert!(near(after[1], 3.0) && near(after[2], 6.0) && near(after[3], 9.0));

    // Into a new project, with its media.
    let name = |s: &Session, _: &_| s.open.as_ref().unwrap().media[0].details.name.clone();
    cx.simulate_keystrokes("cmd-c");
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("cmd-v");
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks[0].clips[0].volume, 0.5);
    assert_eq!(test.session.read_with(cx, name), "a");

    // With nothing copied or selected these do nothing.
    let empty = test.at(8.0, 0, cx);
    cx.simulate_click(empty, Modifiers::default());
    cx.simulate_keystrokes("cmd-x cmd-d");
    assert_eq!(test.timeline(cx), timeline);
}

#[gpui_kit::test]
fn dragged_clips_line_up_unless_told_not_to(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let long = video(test.folder.path(), "long.mp4", 90);
    let short = video(test.folder.path(), "short.mp4", 30);
    test.drop_files(&[&long, &short], cx);
    let start = |cx: &mut _| test.timeline(cx).tracks[1].clips[0].start;
    let end = test.timeline(cx).tracks[0].clips[0].end();
    // Its start goes to the end of the long one, a few pixels away.
    let (from, to) = (test.at(0.5, 1, cx), test.at(3.4, 1, cx));
    test.drag(from, to, cx);
    assert_eq!(start(cx), end);
    cx.simulate_keystrokes("cmd-z");
    // Its end lines up as well.
    let to = test.at(2.6, 1, cx);
    test.drag(from, to, cx);
    let clip = test.timeline(cx).tracks[1].clips[0].clone();
    assert!((clip.end() - end).abs() < 1e-9);
    cx.simulate_keystrokes("cmd-z");
    // Too far away.
    let to = test.at(1.7, 1, cx);
    test.drag(from, to, cx);
    assert!((start(cx) - 1.2).abs() < 1e-3);
    cx.simulate_keystrokes("cmd-z n");
    let to = test.at(3.4, 1, cx);
    test.drag(from, to, cx);
    assert!((start(cx) - 2.9).abs() < 1e-3);
    cx.simulate_keystrokes("n cmd-z");

    // A trimmed edge goes to the playhead.
    test.session.update(cx, |s, cx| s.seek(2.0, cx));
    let (from, to) = (test.at(2.98, 0, cx), test.at(2.1, 0, cx));
    test.drag(from, to, cx);
    let trimmed = test.timeline(cx).tracks[0].clips[0].end();
    assert!((trimmed - 2.0).abs() < 1e-9, "{trimmed}");
}

#[gpui_kit::test]
fn clips_show_their_pictures_and_sound(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = test.folder.path().join("loud.mp4");
    let settings = OutputSettings {
        width: 128,
        height: 64,
        frame_rate: (30, 1),
        quality: Quality::High,
        sound: true,
    };
    let mut writer = MediaWriter::create(&file, &settings).unwrap();
    for i in 0..60 {
        let mut frame = nv12_frame(128, 64);
        frame.data_mut(0).fill(if i < 30 { 40 } else { 200 });
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
        // Silent, then a square wave at half volume.
        let level = if i < 30 { 0.0 } else { 0.5 };
        let sound: Vec<_> = (0..1600)
            .map(|s| [if s / 50 % 2 == 0 { level } else { -level }; 2])
            .collect();
        writer.write_sound(&sound).unwrap();
    }
    writer.finish().unwrap();
    let silent = video(test.folder.path(), "silent.mp4", 30);
    test.drop_files(&[&file, &silent], cx);

    let timeline = test.timeline(cx);
    let clip = |track: usize| timeline.tracks[track].clips[0].clone();
    let previews = test
        .window
        .read_with(cx, |w, cx| w.timeline.read(cx).previews.clone());
    // The brightness of a still, and how wide it is.
    let still = |time: f64, cx: &mut VisualTestContext| {
        previews.read_with(cx, |p, _| {
            let still = p.film(&clip(0)).unwrap().at(time, 2.0).unwrap().clone();
            (still.as_bytes(0).unwrap()[0], still.size(0).width.0)
        })
    };
    let check = |cx: &mut VisualTestContext| {
        let ((dark, width), (bright, _)) = (still(0.2, cx), still(1.8, cx));
        assert!(
            (20..40).contains(&dark) && (205..225).contains(&bright),
            "{dark} {bright}"
        );
        assert_eq!(width, 192);
        previews.read_with(cx, |p, _| {
            let wave = p.wave(&clip(0)).unwrap();
            assert!(wave.loudest(0.1, 0.8) < 0.05);
            assert!((0.4..0.65).contains(&wave.loudest(1.2, 1.8)));
            assert!(p.wave(&clip(1)).unwrap().is_silent());
        });
    };
    check(cx);

    // Opened again they come from the library: the media can be gone.
    let first = test
        .session
        .read_with(cx, |s, _| s.open.as_ref().unwrap().id.clone());
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    cx.run_until_parked();
    previews.read_with(cx, |p, _| assert!(p.film(&clip(0)).is_none()));
    let media = test
        .session
        .read_with(cx, |s, _| s.media_folder().join(clip(0).file));
    std::fs::remove_file(media).unwrap();
    test.session.update(cx, |s, cx| s.open_project(&first, cx));
    cx.run_until_parked();
    check(cx);

    // A damaged one is made again.
    let kept = test
        .session
        .read_with(cx, |s, _| s.preview_path(&clip(1).file, "jpg"));
    let whole = std::fs::read(&kept).unwrap();
    std::fs::write(&kept, "broken").unwrap();
    let other = test.session.read_with(cx, |s, _| s.projects[0].id.clone());
    for id in [&other, &first] {
        test.session.update(cx, |s, cx| s.open_project(id, cx));
        cx.run_until_parked();
    }
    assert_eq!(std::fs::read(&kept).unwrap(), whole);
}

#[gpui_kit::test]
fn graphics_are_added_moved_and_trimmed_on_the_timeline(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.session.update(cx, |s, cx| s.seek(1.0, cx));
    let text = test.add_graphic("text.basic", cx);
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks[0].kind, TrackKind::Graphics);
    assert!(near(text.start, 1.0) && near(text.end, 6.0));
    assert_eq!(test.undo(cx).as_deref(), Some("Add text"));

    test.drag(test.at_graphic(3.0, cx), test.at_graphic(5.0, cx), cx);
    // It lines up with the end of the clip below.
    assert!(near(test.graphic(cx).start, 3.0));
    test.drag(test.at_graphic(7.96, cx), test.at_graphic(7.0, cx), cx);
    let trimmed = test.graphic(cx);
    assert!(
        near(trimmed.start, 3.0) && near(trimmed.end, 7.04),
        "{trimmed:?}"
    );
    assert_eq!(test.undo(cx).as_deref(), Some("Trim"));

    // Splitting it does not touch what is under it.
    test.session.update(cx, |s, cx| s.seek(4.0, cx));
    cx.simulate_keystrokes("s");
    let split = test.timeline(cx);
    let parts = &split.tracks[0].overlays;
    assert!(parts.len() == 2 && near(parts[0].end, 4.0) && near(parts[1].start, 4.0));
    assert_eq!(split.tracks[1], timeline.tracks[1]);
    assert_eq!(test.undo(cx).as_deref(), Some("Split"));
    cx.simulate_keystrokes("cmd-z");

    cx.simulate_keystrokes("cmd-d");
    let copy = test.graphic(cx);
    assert!(copy.id != text.id && near(copy.start, trimmed.end));
    cx.simulate_keystrokes("backspace");
    assert_eq!(test.timeline(cx).tracks[0].overlays, [trimmed]);

    // A locked track keeps its graphics as they are.
    test.click("Lock-0", cx);
    let before = test.timeline(cx);
    test.drag(test.at_graphic(5.0, cx), test.at_graphic(6.0, cx), cx);
    assert_eq!(test.timeline(cx), before);
    assert!(before.tracks[0].locked);
}

#[gpui_kit::test]
fn graphics_are_dragged_on_the_preview(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let shape = test.add_graphic("shape.rect", cx);
    // It has not come in yet at its first moment, but can be dragged.
    let place = |x, y, width, height| Placement {
        x,
        y,
        width,
        height,
    };
    test.session.update(cx, |s, cx| {
        let put = |o: &mut Overlay| o.placement = place(50.0, 50.0, 40.0, 20.0);
        s.edit("Put", |t| t.change_overlay(&shape.id, put), cx);
    });
    cx.run_until_parked();
    let frame = test.window.read_with(cx, |w, cx| w.handles.read(cx).place);
    let at = |x: f32, y: f32| {
        let (width, height) = (frame.size.width, frame.size.height);
        frame.origin + point(width * (x / 100.0), height * (y / 100.0))
    };
    let check = |expected: Placement, cx: &mut VisualTestContext| {
        let now = test.graphic(cx).placement;
        let pairs = [
            (now.x, expected.x),
            (now.y, expected.y),
            (now.width, expected.width),
            (now.height, expected.height),
        ];
        let same = pairs.iter().all(|(a, b)| (a - b).abs() < 0.3);
        assert!(same, "{now:?} is not {expected:?}");
    };
    test.drag(at(45.0, 45.0), at(35.0, 60.0), cx);
    check(place(40.0, 65.0, 40.0, 20.0), cx);
    assert_eq!(test.undo(cx).as_deref(), Some("Move graphic"));
    // Its bottom right corner.
    test.drag(at(60.0, 75.0), at(70.0, 85.0), cx);
    check(place(45.0, 70.0, 50.0, 30.0), cx);
    assert_eq!(test.undo(cx).as_deref(), Some("Resize graphic"));
    cx.simulate_keystrokes("cmd-z cmd-z");
    check(place(50.0, 50.0, 40.0, 20.0), cx);

    // Clicking it selects it, also when the clip was selected.
    test.select(1.0, 0, cx);
    let moved_up = point(px(0.0), px(36.0));
    let clip = test.at(1.0, 0, cx) + moved_up;
    cx.simulate_click(clip, Modifiers::default());
    cx.run_until_parked();
    let selected = |s: &Session, _: &_| s.open.as_ref().unwrap().graphic().is_some();
    assert!(!test.session.read_with(cx, selected));
    let before = test.timeline(cx);
    cx.simulate_click(at(50.0, 50.0), Modifiers::default());
    cx.run_until_parked();
    assert!(test.session.read_with(cx, selected));
    assert_eq!(test.timeline(cx), before);
}

#[gpui_kit::test]
fn graphics_are_changed_in_their_panel(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.add_graphic("text.basic", cx);
    let text = |cx: &mut _| test.graphic(cx).properties["text"].clone();

    // Typing shows at once, and is one step to undo.
    test.click("setting-text", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Hello s");
    assert_eq!(text(cx), "Hello s");
    cx.simulate_input("now");
    assert_eq!(text(cx), "Hello snow");
    assert_eq!(test.timeline(cx).tracks.len(), 2, "typing cannot split");
    assert_eq!(test.undo(cx).as_deref(), Some("Change text"));
    test.session.update(cx, |s, cx| s.undo(cx));
    cx.run_until_parked();
    assert_eq!(text(cx), "New text");
    assert_eq!(test.undo(cx).as_deref(), Some("Add text"));

    test.enter("setting-fontSize", "90", "enter", cx);
    assert_eq!(test.graphic(cx).properties["fontSize"], 90);
    test.enter("graphic-x", "25%", "enter", cx);
    test.enter("graphic-opacity", "40", "enter", cx);
    test.enter("graphic-end", "2,5", "enter", cx);
    test.enter("graphic-enterseconds", "1", "enter", cx);
    let now = test.graphic(cx);
    assert_eq!((now.placement.x, now.opacity, now.end), (25.0, 0.4, 2.5));
    assert_eq!(now.enter.seconds, 1.0);
    // Nonsense and escape leave it as it is.
    test.enter("graphic-x", "left", "enter", cx);
    test.enter("graphic-x", "70", "escape", cx);
    assert_eq!(test.graphic(cx), now);
    // A number still being typed goes to its own graphic.
    test.click("graphic-x", cx);
    cx.simulate_input("60");
    let other = test.add_graphic("list.checklist", cx);
    let first = test.timeline(cx).overlay(&now.id).unwrap().clone();
    assert_eq!(
        (first.placement.x, other.placement.x == 60.0),
        (60.0, false)
    );

    let items = |cx: &mut _| -> Vec<String> {
        let properties = test.graphic(cx).properties;
        let items = properties["items"].as_array().unwrap();
        let text = |item: &serde_json::Value| item["text"].as_str().unwrap().to_string();
        items.iter().map(text).collect()
    };
    let before = items(cx);
    test.click("add-items", cx);
    assert_eq!(items(cx).len(), before.len() + 1);
    test.click("remove-items-0", cx);
    assert_eq!(items(cx)[..before.len() - 1], before[1..]);
    test.click("setting-items-0-text", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("First");
    assert_eq!(items(cx)[0], "First");
}

#[gpui_kit::test]
fn graphics_come_from_the_library(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let open = |cx: &mut VisualTestContext| {
        test.window
            .update_in(cx, |w, window, cx| w.show_graphics(window, cx));
        cx.run_until_parked();
    };
    open(cx);
    // Nothing behind the list listens to keys.
    let before = test.timeline(cx);
    cx.simulate_keystrokes("backspace escape");
    assert_eq!(test.timeline(cx), before);
    open(cx);
    test.click("graphic-titleCard.fullscreen", cx);
    let card = test.graphic(cx);
    assert_eq!(card.component, "titleCard.fullscreen");
    let closed = cx.update(|window, _| window.try_find("graphics").is_none());
    assert!(closed);
}

#[gpui_kit::test]
fn pictures_are_dropped_placed_and_shared(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let logo = test.folder.path().join("logo.jpg");
    image::RgbImage::from_pixel(40, 20, image::Rgb([200, 30, 30]))
        .save(&logo)
        .unwrap();
    test.drop_files(&[&logo], cx);
    assert_eq!(test.problem(cx), None);
    let picture = test.graphic(cx);
    let media = |s: &Session, _: &_| s.open.as_ref().unwrap().media.clone();
    let all = test.session.read_with(cx, media);
    let item = all.iter().find(|m| m.details.name == "logo").unwrap();
    assert_eq!((item.size.width, item.size.height), (Some(40), Some(20)));
    assert_eq!(picture.component, "image.basic");
    assert_eq!(picture.properties["src"], item.file.as_str());

    // From the list it comes in at the playhead.
    test.session.update(cx, |s, cx| {
        s.seek(2.0, cx);
        s.place(&item.id, cx);
    });
    cx.run_until_parked();
    assert!(near(test.graphic(cx).start, 2.0));

    // Pasted into another project, the picture comes along.
    cx.simulate_keystrokes("cmd-c");
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("cmd-v");
    assert_eq!(test.problem(cx), None);
    assert_eq!(test.graphic(cx).properties["src"], item.file.as_str());
    assert_eq!(test.session.read_with(cx, media).len(), 1);
}

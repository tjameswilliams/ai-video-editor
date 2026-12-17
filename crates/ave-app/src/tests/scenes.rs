//! The scenes: the app finds the cuts in a video, a prepared model looks at
//! them, and the panel is used to find a moment.

use ave_core::scenes::Scene;

use super::fake_ai::{Reply, Server};
use super::transcripts::meanings;
use super::*;

/// Two seconds each of gray, black and white.
fn film(folder: &Path) -> PathBuf {
    let path = folder.join("film.mp4");
    let settings = OutputSettings {
        width: 64,
        height: 64,
        frame_rate: (30, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(&path, &settings).unwrap();
    for i in 0..180 {
        let mut frame = nv12_frame(64, 64);
        frame.data_mut(0).fill([120, 16, 235][i / 60]);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    path
}

/// A project with the film on its only track, and its scenes in front.
fn with_film(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = start(true, cx);
    let cx = &mut visual;
    let file = film(test.folder.path());
    test.drop_files(&[&file], cx);
    cx.simulate_keystrokes("cmd-shift-t");
    cx.run_until_parked();
    (test, visual)
}

fn looked() -> Vec<Reply> {
    let answers = ["Fog.\nTags: lake", "A dark room.", "Snow.\nTags: winter"];
    answers.map(|a| Reply::chat(a, &[])).to_vec()
}

impl Test {
    /// Waits until nothing is being done with scenes. Returns what went wrong.
    fn viewed(&self, cx: &mut VisualTestContext) -> Option<String> {
        let viewer = self.window.read_with(cx, |w, _| w.viewer.clone());
        for _ in 0..1000 {
            cx.run_until_parked();
            if !viewer.read_with(cx, |v, _| v.is_working()) {
                return viewer.read_with(cx, |v, _| v.failed.as_ref().map(|f| f.1.clone()));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the scenes were never found");
    }

    fn scenes(&self, cx: &mut VisualTestContext) -> Vec<Scene> {
        let scenes = self
            .window
            .read_with(cx, |w, cx| w.viewer.read(cx).scenes.clone());
        scenes.values().flatten().cloned().collect()
    }

    fn is_there(&self, id: &'static str, cx: &mut VisualTestContext) -> bool {
        cx.run_until_parked();
        self.corner_of(id, cx).is_some()
    }
}

#[gpui_kit::test]
fn scenes_are_found_and_described(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_film(cx);
    test.click("find-scenes", cx);
    assert_eq!(test.viewed(cx), None);
    assert_eq!(test.scenes(cx).len(), 3);
    // Clicking one goes there, also without a description.
    test.click("scene-1", cx);
    assert!((2.0..2.04).contains(&test.position(cx)));
    assert!(!test.is_there("scene-search", cx));

    // Without a model, people hear what is missing.
    test.click("describe-scenes", cx);
    let problem = test.viewed(cx).unwrap();
    assert!(problem.contains("No AI model"), "{problem}");
    assert!(test.is_there("scenes-settings", cx));

    let server = Server::new(looked());
    test.use_ai(&server, cx);
    test.click("describe-scenes", cx);
    assert_eq!(test.viewed(cx), None);
    assert_eq!(server.count(), 3);
    let about: Vec<String> = test.scenes(cx).iter().map(Scene::in_words).collect();
    assert_eq!(about, ["Fog. (lake)", "A dark room.", "Snow. (winter)"]);
    assert!(!test.is_there("describe-scenes", cx));

    // Searching lists only what fits, and Enter goes there.
    test.enter("scene-search", "winter", "enter", cx);
    assert!(!test.is_there("scene-1", cx));
    assert!((4.0..4.04).contains(&test.position(cx)));
    cx.simulate_keystrokes("escape");
    assert!(test.is_there("scene-2", cx));
    // None of it edits the project.
    assert_eq!(test.undo(cx).as_deref(), Some("Add film"));
}

#[gpui_kit::test]
fn scenes_are_found_by_meaning(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_film(cx);
    let eyes = Server::new(looked());
    test.use_ai(&eyes, cx);
    test.click("find-scenes", cx);
    assert_eq!(test.viewed(cx), None);
    test.click("describe-scenes", cx);
    assert_eq!(test.viewed(cx), None);

    let server = Server::new(vec![meanings(&[
        [1.0, 0.0],
        [0.5, 0.5],
        [0.0, 1.0],
        [1.0, 0.0],
    ])]);
    test.search_with(&server, cx);
    test.click("scenes-by-meaning", cx);
    test.enter("scene-search", "somewhere cold", "enter", cx);
    test.click_when_there("scene-0", cx);
    assert!((4.0..4.04).contains(&test.position(cx)));
}

#[gpui_kit::test]
fn only_the_transcript_or_the_scenes_are_open(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_film(cx);
    assert!(test.is_there("close-scenes", cx));
    test.click("transcript-button", cx);
    assert!(test.is_there("close-transcript", cx) && !test.is_there("close-scenes", cx));
    test.click("scenes-button", cx);
    assert!(test.is_there("close-scenes", cx) && !test.is_there("close-transcript", cx));
    test.click("close-scenes", cx);
    assert!(!test.is_there("close-scenes", cx));
}

#[gpui_kit::test]
fn files_have_scenes_without_being_on_the_timeline(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_film(cx);
    let item = test.media(cx).remove(0);
    let clip = test.timeline(cx).tracks[0].clips[0].id.clone();
    test.session.update(cx, |s, cx| {
        s.select(Some(clip), false, cx);
        s.delete_selected(cx);
    });
    let panel = test.window.read_with(cx, |w, _| w.scenes.clone());
    panel.update(cx, |p, cx| p.show_file(&item, cx));
    cx.run_until_parked();
    test.click("find-scenes", cx);
    assert_eq!(test.viewed(cx), None);
    test.click("scene-2", cx);
    assert!(
        test.position(cx) < 0.05,
        "a file has no place on the timeline"
    );
    test.click("place-scene-file", cx);
    assert_eq!(test.timeline(cx).tracks[0].clips[0].file, item.file);
    test.click("scene-2", cx);
    assert!((4.0..4.04).contains(&test.position(cx)));
}

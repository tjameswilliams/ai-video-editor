//! The transcript: a prepared service writes down what is said, and the panel
//! is used to find places, correct words and make captions.

use ave_ai::Protocol;
use ave_tools::Listening;
use serde_json::{Value, json};

use super::fake_ai::{Reply, Server};
use super::*;

fn said() -> Value {
    json!({
        "language": "english",
        "segments": [
            {"start": 0.0, "end": 2.0, "text": "Ask Klaude, who knows.", "speaker": "A"},
            {"start": 4.02, "end": 6.0, "text": "It costs nothing.", "speaker": "B"},
        ],
        "words": [
            {"word": "Ask", "start": 0.0, "end": 0.5},
            {"word": "Klaude", "start": 0.5, "end": 1.0},
            {"word": "who", "start": 1.0, "end": 1.5},
            {"word": "knows", "start": 1.5, "end": 2.0},
            {"word": "It", "start": 4.02, "end": 4.5},
            {"word": "costs", "start": 4.5, "end": 5.0},
            {"word": "nothing", "start": 5.0, "end": 6.0},
        ],
    })
}

/// A hum of 8 seconds.
fn sound(folder: &Path) -> PathBuf {
    let path = folder.join("talk.wav");
    let samples = (0..8 * 8000u32).map(|i| ((f64::from(i) * 0.3).sin() * 9000.0) as i16);
    let bytes = samples.len() as u32 * 2;
    let mut file = b"RIFF".to_vec();
    file.extend((36 + bytes).to_le_bytes());
    file.extend(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
    file.extend(8000u32.to_le_bytes());
    file.extend(16000u32.to_le_bytes());
    file.extend(b"\x02\0\x10\0data");
    file.extend(bytes.to_le_bytes());
    file.extend(samples.flat_map(i16::to_le_bytes));
    std::fs::write(&path, file).unwrap();
    path
}

/// A project with sound on its only track, and its transcript in front.
fn with_sound(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = start(true, cx);
    let cx = &mut visual;
    let file = sound(test.folder.path());
    test.drop_files(&[&file], cx);
    cx.simulate_keystrokes("cmd-t");
    cx.run_until_parked();
    (test, visual)
}

impl Test {
    fn use_service(&self, server: &Server, cx: &mut VisualTestContext) {
        let settings = Listening {
            address: server.model(Protocol::Auto).address,
            ..Listening::default()
        };
        let listener = self.window.read_with(cx, |w, _| w.listener.clone());
        listener.update(cx, |l, cx| l.set_settings(settings, cx));
        cx.run_until_parked();
    }

    /// Waits until nothing is being transcribed. Returns what went wrong.
    fn heard(&self, cx: &mut VisualTestContext) -> Option<String> {
        let listener = self.window.read_with(cx, |w, _| w.listener.clone());
        for _ in 0..1000 {
            cx.run_until_parked();
            if !listener.read_with(cx, |l, _| l.is_working()) {
                return listener.read_with(cx, |l, _| l.failed.as_ref().map(|f| f.1.clone()));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("it was never transcribed");
    }

    /// What is said on the track, with who says it.
    fn lines(&self, cx: &mut VisualTestContext) -> Vec<(String, String)> {
        let timeline = self.timeline(cx);
        let said = self
            .window
            .read_with(cx, |w, cx| w.listener.read(cx).said.clone());
        let lines = timeline.tracks.iter().flat_map(|t| t.lines(&said));
        lines
            .map(|l| (l.speaker.unwrap_or_default(), l.text))
            .collect()
    }

    fn captions(&self, cx: &mut VisualTestContext) -> Vec<Overlay> {
        let timeline = self.timeline(cx);
        timeline
            .tracks
            .into_iter()
            .flat_map(|t| t.overlays)
            .collect()
    }
}

#[gpui_kit::test]
fn what_is_said_is_found_and_corrected(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_sound(cx);
    let server = Server::new(vec![Reply::json(&said())]);
    test.use_service(&server, cx);
    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);
    assert_eq!(server.count(), 1);

    // Clicking a line goes there.
    test.click("line-1", cx);
    assert!((4.02..4.05).contains(&test.position(cx)));
    // It is the current line then, and can be corrected.
    test.click("edit-line-1", cx);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    // Searching goes to the word.
    test.enter("transcript-search", "klaude", "enter", cx);
    assert!((test.position(cx) - 0.5).abs() < 0.04);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();

    test.click("line-0", cx);
    test.click("edit-line-0", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Ask Claude, who knows.");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    test.click("speaker-1", cx);
    cx.simulate_input("Robin");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let line = |who: &str, text: &str| (who.to_string(), text.to_string());
    let corrected = [
        line("Speaker A", "Ask Claude, who knows."),
        line("Robin", "It costs nothing."),
    ];
    assert_eq!(test.lines(cx), corrected);

    // Escape leaves a line as it was.
    test.click("line-0", cx);
    test.click("edit-line-0", cx);
    cx.simulate_input("Never mind");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(test.lines(cx), corrected);
    // None of it edits the project.
    assert_eq!(test.undo(cx).as_deref(), Some("Add talk"));
}

#[gpui_kit::test]
fn captions_are_made_and_follow_corrections(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_sound(cx);
    let server = Server::new(vec![Reply::json(&said())]);
    test.use_service(&server, cx);
    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);

    test.click("add-captions", cx);
    cx.simulate_keystrokes("down enter");
    cx.run_until_parked();
    assert_eq!(test.problem(cx), None);
    let made = test.captions(cx);
    assert_eq!(made.len(), 1);
    assert_eq!(
        made[0].properties["spans"][0]["text"],
        "Ask Klaude, who knows."
    );
    assert_eq!(test.graphic(cx).id, made[0].id);

    test.click("line-0", cx);
    test.click("edit-line-0", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Ask Claude.");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    test.click("update-captions", cx);
    let renewed = test.captions(cx);
    assert_eq!(renewed.len(), 1);
    assert_eq!(renewed[0].properties["spans"][0]["text"], "Ask Claude.");
    assert_eq!(test.undo(cx).as_deref(), Some("Update captions"));
}

#[gpui_kit::test]
fn the_service_is_set_up_after_it_failed(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_sound(cx);
    let server = Server::new(vec![Reply::error(401, "no such key"), Reply::json(&said())]);
    test.use_service(&server, cx);
    test.click("transcribe", cx);
    assert!(test.heard(cx).is_some());
    assert_eq!(test.lines(cx), []);

    test.click("transcript-settings", cx);
    test.click("service-model", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("whisper-2");
    test.enter("service-key", "a-test-key", "tab", cx);
    test.click("save-service", cx);
    let listener = test.window.read_with(cx, |w, _| w.listener.clone());
    let (settings, key) = listener.read_with(cx, |l, _| {
        (l.settings.clone(), l.keys.get(ave_tools::LISTENING))
    });
    assert_eq!(
        (settings.model.as_str(), settings.has_key),
        ("whisper-2", true)
    );
    assert_eq!(key.as_deref(), Ok("a-test-key"));

    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);
    assert_eq!(test.lines(cx).len(), 2);
    assert_eq!(server.body(1)["model"], json!(["whisper-2"]));
}

#[gpui_kit::test]
fn files_without_sound_are_known_to_be_silent(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    cx.simulate_keystrokes("cmd-t");
    cx.run_until_parked();
    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);
    let said = test
        .window
        .read_with(cx, |w, cx| w.listener.read(cx).said.clone());
    assert_eq!(said.len(), 1);
    assert_eq!(test.lines(cx), []);
}

/// What texts mean, as if there were only two topics.
pub fn meanings(all: &[[f64; 2]]) -> Reply {
    let data = all.iter().map(|m| json!({"embedding": m}));
    Reply::json(&json!({"data": data.collect::<Vec<_>>()}))
}

impl Test {
    pub fn search_with(&self, server: &Server, cx: &mut VisualTestContext) {
        let settings = ave_tools::Meaning {
            address: server.model(Protocol::Auto).address,
            ..ave_tools::Meaning::default()
        };
        let finder = self.window.read_with(cx, |w, _| w.finder.clone());
        finder.update(cx, |f, cx| f.set_settings(settings, cx));
        cx.run_until_parked();
    }

    pub fn corner_of(&self, id: &'static str, cx: &mut VisualTestContext) -> Option<Point<Pixels>> {
        let found = cx.update(|window, _| window.try_find(id));
        found.map(|f| f.bounds().origin)
    }

    /// Waits until something can be seen and clicked.
    pub fn click_when_there(&self, id: &'static str, cx: &mut VisualTestContext) {
        for _ in 0..1000 {
            cx.run_until_parked();
            if self.corner_of(id, cx).is_some() {
                return self.click(id, cx);
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{id} never came");
    }
}

#[gpui_kit::test]
fn places_are_found_by_meaning(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_sound(cx);
    let mut long = said();
    // Too long to be in one part with the next.
    long["segments"][0]["text"] = "Ask Klaude, who knows. ".repeat(30).into();
    let server = Server::new(vec![
        Reply::json(&long),
        Reply::error(404, "no such model"),
        meanings(&[[0.1, 1.0], [1.0, 0.0], [0.0, 1.0]]),
    ]);
    test.use_service(&server, cx);
    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);

    test.search_with(&server, cx);
    test.click("transcript-by-meaning", cx);
    test.enter("transcript-search", "the price", "enter", cx);
    test.click_when_there("transcript-search-settings", cx);
    // Saving what helps searches again.
    test.click("service-model", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("another-model");
    test.click("save-service", cx);
    // The closest is first, although it is said later.
    test.click_when_there("line-0", cx);
    assert!(
        (4.02..4.05).contains(&test.position(cx)),
        "{}",
        test.position(cx)
    );
    assert_eq!(server.body(2)["model"], "another-model");
    assert_eq!(server.body(2)["input"][2], "It costs nothing.");
    // Other words are found as before.
    test.click("transcript-by-meaning", cx);
    test.enter("transcript-search", "", "escape", cx);
    test.click("line-0", cx);
    assert!(test.position(cx) < 0.05);
}

#[gpui_kit::test]
fn files_are_searched_and_read(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_sound(cx);
    let clip = video(test.folder.path(), "sea.mp4", 30);
    test.session.update(cx, |s, cx| {
        s.import(vec![clip], crate::session::Place::Media, cx);
    });
    let name = |m: &MediaItem| m.details.name.clone();
    for _ in 0..1000 {
        cx.run_until_parked();
        if test.media(cx).len() == 2 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let media = test.media(cx);
    let id = |part: &str| {
        let item = media.iter().find(|m| name(m).contains(part)).unwrap();
        let id: &'static str = format!("media-{}", item.id).leak();
        id
    };
    let (sea, talk) = (id("sea"), id("talk"));
    let is_shown = |id: &'static str, cx: &mut VisualTestContext| {
        cx.run_until_parked();
        test.corner_of(id, cx).is_some()
    };
    test.enter("media-search", "sea", "tab", cx);
    assert!(is_shown(sea, cx) && !is_shown(talk, cx));
    test.enter("media-search", "", "escape", cx);
    assert!(is_shown(sea, cx) && is_shown(talk, cx));

    let server = Server::new(vec![
        meanings(&[[1.0, 0.0], [0.0, 1.0], [1.0, 0.0]]),
        Reply::json(&said()),
    ]);
    test.search_with(&server, cx);
    test.click("media-by-meaning", cx);
    test.enter("media-search", "someone speaking", "enter", cx);
    for _ in 0..1000 {
        cx.run_until_parked();
        if server.count() == 1 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let asked = server.body(0)["input"].clone();
    let best = asked[2].as_str().unwrap().to_string();
    let (first, second) = if best.contains("sea") {
        (sea, talk)
    } else {
        (talk, sea)
    };
    for _ in 0..1000 {
        cx.run_until_parked();
        let mut top = |id| test.corner_of(id, cx).map(|p| p.y);
        if top(first) < top(second) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let (a, b) = (test.corner_of(first, cx), test.corner_of(second, cx));
    assert!(a.unwrap().y < b.unwrap().y);

    // What is said in a file that is on no track.
    test.use_service(&server, cx);
    let item = media
        .iter()
        .find(|m| name(m).contains("talk"))
        .unwrap()
        .clone();
    let clips = test
        .timeline(cx)
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| c.id.clone())
        .collect::<Vec<_>>();
    test.session.update(cx, |s, cx| {
        s.select(clips.last().cloned(), false, cx);
        s.delete_selected(cx);
    });
    let transcript = test.window.read_with(cx, |w, _| w.transcript.clone());
    transcript.update(cx, |t, cx| t.show_file(&item, cx));
    cx.run_until_parked();
    test.click("transcribe", cx);
    assert_eq!(test.heard(cx), None);
    test.enter("transcript-search", "costs", "tab", cx);
    test.click("line-0", cx);
    assert!(
        test.position(cx) < 0.05,
        "a file has no place on the timeline"
    );
    test.click("place-file", cx);
    let files: Vec<_> = test
        .timeline(cx)
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| c.file.clone())
        .collect();
    assert_eq!(files, [item.file]);
}

//! Graphics written by a prepared AI service, and the forms around it.

use ave_ai::Protocol;
use ave_graphics::script::{NAME, REQUEST, SCRIPT, SOURCE};
use serde_json::json;

use super::fake_ai::{Reply, Server};
use super::*;
use crate::ai;

const TITLE: &str = r##"const SETTINGS = [
    #{ key: "title", label: "Title", type: "text", value: "Hello" },
];
fn render(ctx) {
    text(ctx.settings.title, #{ color: "#ff0000", font_size: 20 })
}"##;

fn submit(source: &str) -> Reply {
    let input = json!({"name": "Big hello", "source": source});
    Reply::chat("", &[("submit_graphic", input)])
}

fn patch(search: &str, replace: &str) -> Reply {
    let input = json!({"search": search, "replace": replace});
    Reply::chat("", &[("patch_graphic", input)])
}

impl Test {
    /// Has the app use this service.
    pub fn use_ai(&self, server: &Server, cx: &mut VisualTestContext) {
        let ai = self.window.read_with(cx, |w, _| w.ai.clone());
        ai.update(cx, |ai, cx| {
            let mut settings = ai.settings.clone();
            let model = ave_ai::Model {
                id: settings.active().id.clone(),
                ..server.model(Protocol::Chat)
            };
            settings.update(model).unwrap();
            ai.set_settings(settings, cx);
        });
    }

    /// Waits until nothing is being written. Returns whether it went well.
    fn written(&self, cx: &mut VisualTestContext) -> bool {
        let ai = self.window.read_with(cx, |w, _| w.ai.clone());
        for _ in 0..1000 {
            cx.run_until_parked();
            let failed = ai.read_with(cx, |ai, _| match &ai.state {
                ai::State::Working { .. } => None,
                ai::State::Idle => Some(false),
                ai::State::Failed(_) => Some(true),
            });
            if let Some(failed) = failed {
                return !failed;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the writing never ended");
    }

    fn describe(&self, request: &str, cx: &mut VisualTestContext) {
        cx.dispatch_action(crate::WriteGraphic);
        cx.run_until_parked();
        cx.simulate_input(request);
        self.click("write-graphic", cx);
    }
}

#[gpui_kit::test]
fn graphics_are_written_and_changed_by_ai(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![submit(TITLE), patch("\"#ff0000\"", "\"#00ff00\"")]);
    test.use_ai(&server, cx);

    test.describe("A big hello", cx);
    assert!(!shows("ai-request", cx), "the form is gone");
    assert!(test.written(cx), "{:?}", test.problem(cx));
    let graphic = test.graphic(cx);
    assert_eq!(graphic.component, SCRIPT);
    assert_eq!(graphic.properties[NAME], "Big hello");
    assert_eq!(graphic.properties["title"], "Hello");
    assert_eq!((graphic.start, graphic.end), (0.0, 5.0));
    assert_eq!(graphic.enter.kind, ave_core::overlays::MotionKind::None);
    assert!(near(test.position(cx), 1.0), "it can be seen");
    assert_eq!(test.undo(cx).as_deref(), Some("Add AI graphic"));

    // Its own settings and its name are changed like any other.
    test.click("setting-title", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Bye");
    test.click("setting-$name", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Greeting");
    let changed = test.graphic(cx).properties;
    assert_eq!(
        (&changed["title"], &changed[NAME]),
        (&json!("Bye"), &json!("Greeting"))
    );

    test.click("ai-wish", cx);
    cx.simulate_input("make it green");
    test.click("ai-change", cx);
    assert!(test.written(cx), "{:?}", test.problem(cx));
    let after = test.graphic(cx);
    assert!(
        after.properties[SOURCE]
            .as_str()
            .unwrap()
            .contains("#00ff00")
    );
    assert_eq!(after.properties["title"], "Bye");
    assert_eq!(after.properties[REQUEST], "A big hello\nmake it green");
    assert_eq!(after.id, graphic.id);
    test.session.update(cx, |s, cx| s.undo(cx));
    assert_eq!(test.graphic(cx).properties, changed, "one step to undo");
}

#[gpui_kit::test]
fn writing_goes_on_behind_other_work(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let server = Server::new(vec![submit(TITLE)]);
    test.use_ai(&server, cx);
    let project = |cx: &mut VisualTestContext| {
        let id = |s: &Session, _: &_| s.open.as_ref().unwrap().id.clone();
        test.session.read_with(cx, id)
    };
    let film = project(cx);
    test.describe("A title", cx);
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    assert!(test.written(cx), "{:?}", test.problem(cx));
    let graphics = |t: Timeline| t.tracks.iter().map(|t| t.overlays.len()).sum::<usize>();
    assert_eq!(graphics(test.timeline(cx)), 0);
    test.session.update(cx, |s, cx| s.open_project(&film, cx));
    assert_eq!(graphics(test.timeline(cx)), 1);
}

#[gpui_kit::test]
fn failed_writing_says_why_and_can_be_tried_again(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![Reply::error(404, "No such model"), submit(TITLE)]);
    test.use_ai(&server, cx);
    test.describe("A title", cx);
    assert!(!test.written(cx));
    let problem = test.problem(cx).unwrap();
    assert!(problem.contains("No such model"), "{problem}");
    assert!(test.timeline(cx).tracks.is_empty());
    test.click("retry-ai", cx);
    assert!(test.written(cx), "{:?}", test.problem(cx));
    assert_eq!(test.problem(cx), None);
    assert_eq!(test.graphic(cx).properties[REQUEST], "A title");

    // Stopping is not a failure.
    let silent = Reply {
        hangs: true,
        ..Reply::events(&[])
    };
    test.use_ai(&Server::new(vec![silent]), cx);
    test.click("ai-wish", cx);
    cx.simulate_input("bigger");
    cx.simulate_keystrokes("cmd-enter");
    test.click("stop-ai", cx);
    assert!(test.written(cx));
    assert_eq!(test.problem(cx), None);
    assert_eq!(test.graphic(cx).properties[REQUEST], "A title");
}

#[gpui_kit::test]
fn scripts_are_edited_by_hand(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    test.use_ai(&Server::new(vec![submit(TITLE)]), cx);
    test.describe("A title", cx);
    assert!(test.written(cx), "{:?}", test.problem(cx));
    let before = test.timeline(cx);

    let write = |text: &str, cx: &mut VisualTestContext| {
        test.click("script", cx);
        cx.simulate_keystrokes("cmd-a backspace");
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(text.into()));
        cx.simulate_keystrokes("cmd-v");
        test.click("save-script", cx);
    };
    test.click("edit-script", cx);
    write("fn render(ctx) { nothing_like_it() }", cx);
    assert!(shows("script", cx), "it stays open to be corrected");
    assert_eq!(test.timeline(cx), before);
    // Keys typed here do nothing behind the form.
    cx.simulate_keystrokes("escape");
    assert!(!shows("script", cx));
    assert_eq!(test.timeline(cx), before);

    test.click("edit-script", cx);
    let more = TITLE.replace("];", "    #{ key: \"size\", label: \"Size\", type: \"number\", value: 30, min: 1, max: 90 },\n];");
    write(&more, cx);
    assert!(!shows("script", cx));
    let properties = test.graphic(cx).properties;
    assert_eq!(properties[SOURCE], more);
    assert_eq!(properties["size"], 30);
    assert!(shows("setting-size", cx));
    assert_eq!(test.undo(cx).as_deref(), Some("Edit script"));
}

#[gpui_kit::test]
fn models_are_set_up_and_remembered(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let ai = test.window.read_with(cx, |w, _| w.ai.clone());
    let server = Server::new(vec![Reply::chat("yes", &[])]);
    let address = server.model(Protocol::Chat).address;
    let fill = |id: &'static str, text: &str, cx: &mut VisualTestContext| {
        test.click(id, cx);
        cx.simulate_keystrokes("cmd-a");
        cx.simulate_input(text);
    };

    // From the form to describe a graphic, and back to it.
    cx.dispatch_action(crate::WriteGraphic);
    cx.run_until_parked();
    cx.simulate_input("A ti");
    test.click("open-ai-settings", cx);
    fill("ai-name", "Mine", cx);
    fill("ai-address", "nowhere", cx);
    test.click("save-ai-settings", cx);
    assert!(shows("ai-address", cx), "this address makes no sense");
    fill("ai-address", &address, cx);
    fill("ai-model-name", "tiny", cx);
    fill("ai-key", "not-a-real-key", cx);
    test.click("try-ai-model", cx);
    while server.count() == 0 {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    cx.run_until_parked();
    let asked = server.asked.lock().unwrap()[0].headers.clone();
    assert!(asked.contains("bearer not-a-real-key"), "{asked}");
    let first = ai.read_with(cx, |ai, _| ai.settings.active().id.clone());

    // A copy has the same key, and can be the one that looks.
    test.click("add-ai-model", cx);
    fill("ai-model-name", "small", cx);
    test.click("ai-looks", cx);
    test.click("save-ai-settings", cx);
    assert!(!shows("ai-address", cx));
    cx.simulate_input("tle");
    test.click("ai-reviews", cx);

    // Another window on the same library knows it all.
    let keys = ai.read_with(cx, |ai, _| ai.keys.clone());
    let again = cx.new(|cx| ai::Ai::new(test.session.clone(), keys.clone(), cx));
    again.read_with(cx, |ai, _| {
        let (writer, reviewer) = (ai.settings.active(), ai.settings.reviewer());
        assert_eq!((&*writer.name, &*writer.model), ("Mine", "tiny"));
        assert_eq!((&*reviewer.name, &*reviewer.model), ("Mine 2", "small"));
        assert_eq!(writer.id, first);
        assert!(ai.reviews);
        for model in [writer, reviewer] {
            assert!(model.has_key);
            assert_eq!(keys.get(&model.id).unwrap(), "not-a-real-key");
        }
    });
    let saved = std::fs::read_dir(test.folder.path().join("library")).unwrap();
    for file in saved.map(|f| f.unwrap().path()).filter(|f| f.is_file()) {
        let data = std::fs::read(&file).unwrap();
        let key = b"not-a-real-key";
        assert!(!data.windows(key.len()).any(|w| w == key), "{file:?}");
    }

    // Forgotten and removed.
    cx.simulate_keystrokes("escape");
    cx.dispatch_action(crate::ShowAiSettings);
    cx.run_until_parked();
    test.click("forget-key", cx);
    let second = again.read_with(cx, |ai, _| ai.settings.reviewer().id.clone());
    cx.update(|window, cx| window.click(("ai-model", 1usize), cx));
    cx.run_until_parked();
    test.click("remove-ai-model", cx);
    test.click("save-ai-settings", cx);
    assert_eq!(keys.get(&first).unwrap(), "");
    assert_eq!(keys.get(&second).unwrap(), "");
    ai.read_with(cx, |ai, _| {
        assert_eq!(ai.settings.models().len(), 1);
        assert!(!ai.settings.active().has_key);
    });
}

//! The first steps of people who are new, and the check of their setup.

use ave_ai::Protocol;
use ave_tools::{
    COMFY, ComfySettings, LISTENING, Listening, MEANING, Meaning, PAINTING, Painting, WEB, Web,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::fake_ai::{Reply, Server};
use super::*;
use crate::starters::STARTERS;
use crate::welcome::WELCOMED;

const ANOTHER: usize = crate::services::SERVICES.len() - 1;

impl Test {
    fn welcomed(&self, cx: &mut VisualTestContext) -> bool {
        self.session
            .update(cx, |s, _| s.setting(WELCOMED).unwrap_or_default())
    }

    /// Waits until something can be seen.
    pub fn wait_for(&self, label: &str, cx: &mut VisualTestContext) {
        for _ in 0..500 {
            if self.has_row(label, cx) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{label} never appeared");
    }

    fn fill(&self, id: &'static str, text: &str, cx: &mut VisualTestContext) {
        self.click(id, cx);
        cx.simulate_keystrokes("cmd-a");
        cx.simulate_input(text);
    }
}

#[gpui_kit::test]
fn new_people_connect_an_ai_that_shows_them_around(cx: &mut TestAppContext) {
    let (test, cx) = &mut open(false, false, cx);
    assert!(shows("welcome", cx));
    let list = json!({"data": [
        {"id": "small", "created": 1},
        {"id": "big", "created": 2},
        {"id": "my-embedder", "created": 3},
    ]});
    let server = Server::new(vec![
        Reply::json(&list),
        Reply::error(401, "Wrong key"),
        Reply::chat("yes", &[]),
        Reply::chat("Hello! Is there a camera?", &[]),
    ]);
    let address = server.model(Protocol::Chat).address;

    test.click_row(crate::services::SERVICES[ANOTHER].name, cx);
    test.click("connect-service", cx);
    assert_eq!(server.count(), 0, "there is no address yet");
    test.fill("welcome-address", &address, cx);
    test.fill("welcome-key", "not-a-key", cx);
    test.click("show-models", cx);
    test.wait_for("small", cx);
    assert!(!test.has_row("my-embedder", cx));
    let ai = test.window.read_with(cx, |w, _| w.ai.clone());
    test.click_row("small", cx);

    // A wrong key is not saved.
    test.click("connect-service", cx);
    test.wait_for("Save anyway", cx);
    assert!(ai.read_with(cx, |ai, _| ai.settings.is_untouched()));
    test.fill("welcome-key", "the-right-key", cx);
    test.click("connect-service", cx);
    test.wait_for(STARTERS[0].title, cx);
    {
        let asked = server.asked.lock().unwrap();
        assert!(asked[2].headers.contains("bearer the-right-key"));
        assert_eq!(asked[2].body["model"], "small");
    }
    ai.read_with(cx, |ai, _| {
        let model = ai.settings.active();
        assert_eq!((&*model.name, &*model.model), ("127.0.0.1", "small"));
        assert_eq!(ai.keys.get(&model.id).unwrap(), "the-right-key");
    });
    assert!(!test.welcomed(cx));

    test.click_row(STARTERS[0].title, cx);
    assert!(!shows("welcome", cx));
    assert!(test.welcomed(cx));
    let timeline = test.timeline(cx);
    assert_eq!((timeline.width, timeline.height), (1080, 1920));
    test.answered(cx);
    let asked = server.body(3).to_string();
    assert!(
        asked.contains("add captions that follow my words"),
        "{asked}"
    );
    assert!(asked.contains("check_setup"));

    // Later it goes on from there, with the key that was saved.
    cx.dispatch_action(crate::ShowWelcome);
    assert!(test.has_row(STARTERS[1].title, cx));
    test.click("other-service", cx);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(!shows("welcome", cx));
}

#[gpui_kit::test]
fn an_address_in_the_place_of_the_model_is_moved(cx: &mut TestAppContext) {
    let (test, cx) = &mut open(false, false, cx);
    let name = "maker/Model-35B-GGUF:Q8_0";
    let list = json!({"data": [{"id": name, "created": 0}]});
    let server = Server::new(vec![Reply::json(&list), Reply::chat("yes", &[])]);
    let address = server.model(Protocol::Chat).address;
    test.click_row(crate::services::SERVICES[ANOTHER].name, cx);

    // There is no address at all, so nobody is asked.
    test.fill("welcome-address", name, cx);
    test.click("show-models", cx);
    assert!(!shows("offered-models", cx));
    assert_eq!(server.count(), 0);

    test.fill("welcome-model", &address, cx);
    test.click("show-models", cx);
    test.wait_for(name, cx);
    test.click("connect-service", cx);
    test.wait_for(STARTERS[0].title, cx);
    let ai = test.window.read_with(cx, |w, _| w.ai.clone());
    ai.read_with(cx, |ai, _| {
        let model = ai.settings.active();
        assert_eq!((&*model.address, &*model.model), (&*address, name));
    });
}

#[gpui_kit::test]
fn the_welcome_can_be_left_without_an_ai(cx: &mut TestAppContext) {
    let (test, cx) = &mut open(false, false, cx);
    test.click("leave-welcome", cx);
    assert!(!shows("welcome", cx));
    assert!(test.welcomed(cx));
    let names = |s: &Session, _: &_| s.projects.iter().map(|p| p.name.clone()).collect();
    let before: Vec<String> = test.session.read_with(cx, names);
    assert_eq!(before, ["My first project"]);
    cx.dispatch_action(crate::ShowWelcome);
    cx.run_until_parked();
    test.click("leave-welcome", cx);
    assert_eq!(test.session.read_with(cx, names), before, "once is enough");
}

#[gpui_kit::test]
fn the_setup_is_checked_and_leads_to_the_settings(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let list = json!({"data": [{"id": "hears"}]});
    let server = Server::new(vec![Reply::json(&list)]);
    let nowhere = "http://127.0.0.1:1".to_string();
    test.session.update(cx, |s, _| {
        let listening = Listening {
            address: server.model(Protocol::Chat).address,
            model: "hears".into(),
            ..Listening::default()
        };
        s.set_setting(LISTENING, &listening);
        let meaning = Meaning {
            address: nowhere.clone(),
            ..Meaning::default()
        };
        s.set_setting(MEANING, &meaning);
        s.set_setting(COMFY, &ComfySettings { address: nowhere });
    });
    cx.dispatch_action(crate::CheckSetup);
    cx.run_until_parked();
    let found = |cx: &mut VisualTestContext| {
        for _ in 0..500 {
            cx.run_until_parked();
            let form = test.window.read_with(cx, |w, _| w.setup_form().unwrap());
            if let Some(found) = form.read_with(cx, |f, _| f.found()) {
                return found;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the check never ended");
    };
    use ave_tools::Health::{Broken, Missing, Ready};
    // Whether videos can be downloaded depends on this computer.
    assert_eq!(found(cx)[..4], [Missing, Ready, Broken, Broken]);
    test.click_row("Set up Transcription", cx);
    assert!(shows("service-address", cx));
}

#[gpui_kit::test]
fn people_get_what_the_web_needs(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let site = ave_connect::pretend::Site::default();
    let settings = Web {
        address: Some(site.address.clone()),
        downloader: Some("/nowhere/yt-dlp".into()),
        ..Web::default()
    };
    test.session
        .update(cx, |s, _| s.set_setting(WEB, &settings));
    cx.dispatch_action(crate::ShowWebSettings);
    test.wait_for("Get yt-dlp", cx);
    test.click_row("Get yt-dlp", cx);
    // There is nothing there yet, which is told, and people can try again.
    test.wait_for("Get yt-dlp", cx);

    let program = "#!/bin/sh\necho 2099.02.03\n";
    let sum: String = Sha256::digest(program)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let names = ["yt-dlp_macos", "yt-dlp_linux", "yt-dlp_linux_aarch64"];
    for name in names {
        site.put(&format!("/latest/download/{name}"), 200, "", program);
    }
    let sums = names.map(|name| format!("{sum}  {name}\n")).concat();
    site.put("/latest/download/SHA2-256SUMS", 200, "text/plain", sums);
    test.click_row("Get yt-dlp", cx);
    let version = |cx: &mut VisualTestContext| {
        let form = test.window.read_with(cx, |w, _| w.web_form().unwrap());
        form.read_with(cx, |f, _| f.version().map(String::from))
    };
    for _ in 0..500 {
        cx.run_until_parked();
        if version(cx).is_some() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(version(cx).as_deref(), Some("2099.02.03"));

    test.fill("web-key", "secret", cx);
    test.click("save-web", cx);
    assert!(!shows("save-web", cx));
    let keys = test
        .window
        .read_with(cx, |w, cx| w.ai.read(cx).keys.clone());
    assert_eq!(keys.get(WEB).unwrap(), "secret");
    let saved = |cx: &mut VisualTestContext| test.session.update(cx, |s, _| s.setting::<Web>(WEB));
    assert!(saved(cx).unwrap().has_key);

    cx.dispatch_action(crate::ShowWebSettings);
    cx.run_until_parked();
    test.click("remove-web-key", cx);
    test.click("save-web", cx);
    assert!(!saved(cx).unwrap().has_key);
    assert_eq!(keys.get(WEB).unwrap(), "");
}

#[gpui_kit::test]
fn people_enter_a_key_for_pictures(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let keys = test
        .window
        .read_with(cx, |w, cx| w.ai.read(cx).keys.clone());
    let saved = |cx: &mut VisualTestContext| {
        let saved: Option<Painting> = test.session.update(cx, |s, _| s.setting(PAINTING));
        saved.unwrap_or_default()
    };
    cx.dispatch_action(crate::ShowPaintingSettings);
    cx.run_until_parked();
    test.fill("painting-key", "secret", cx);
    test.fill("painting-model", " gemini-3-pro-image ", cx);
    test.click("save-painting", cx);
    assert!(!shows("save-painting", cx));
    assert_eq!(keys.get(PAINTING).unwrap(), "secret");
    let expected = Painting {
        has_key: true,
        model: "gemini-3-pro-image".into(),
        address: None,
    };
    assert_eq!(saved(cx), expected);

    // The key stays if only something else changes.
    cx.dispatch_action(crate::ShowPaintingSettings);
    cx.run_until_parked();
    test.click("save-painting", cx);
    assert_eq!(saved(cx), expected);
    cx.dispatch_action(crate::ShowPaintingSettings);
    cx.run_until_parked();
    test.click("remove-painting-key", cx);
    test.click("save-painting", cx);
    assert!(!saved(cx).has_key);
    assert_eq!(keys.get(PAINTING).unwrap(), "");
}

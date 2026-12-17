//! Style guides: written, filled, followed and used.

use ave_tools::Style;
use gpui_kit::{App, Window};
use serde_json::json;

use super::fake_ai::{Reply, Server};
use super::*;
use crate::maker::Study;

impl Test {
    /// The only style guide.
    fn style(&self, cx: &mut VisualTestContext) -> Style {
        self.session.read_with(cx, |s, _| {
            assert_eq!(s.guides.len(), 1);
            s.style(&s.guides[0].id).unwrap()
        })
    }

    fn show_guides(&self, cx: &mut VisualTestContext) {
        cx.dispatch_action(crate::ShowStyleGuides);
        cx.run_until_parked();
    }

    fn new_guide(&self, name: &str, cx: &mut VisualTestContext) {
        self.show_guides(cx);
        self.click("new-style-guide", cx);
        // The name is selected, ready to be typed over.
        cx.simulate_input(name);
        cx.run_until_parked();
    }

    fn follows(&self, cx: &mut VisualTestContext) -> usize {
        let count = |s: &Session, _: &_| s.open.as_ref().unwrap().follows.len();
        self.session.read_with(cx, count)
    }

    /// Waits until the pictures in the window are drawn.
    fn drawn(&self, wanted: usize, cx: &mut VisualTestContext) {
        let form = self.window.read_with(cx, |w, _| w.guide_form().unwrap());
        for _ in 0..500 {
            cx.run_until_parked();
            if form.read_with(cx, |f, cx| f.thumbnails(cx)) == wanted {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{wanted} pictures were never drawn");
    }
}

#[gpui_kit::test]
fn guides_are_written_and_the_ai_reads_them(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    test.new_guide("Acme", cx);
    test.enter("guide-about", "Shop videos", "tab", cx);
    test.click("rules-text", cx);
    cx.simulate_input("Only use #ff6600");
    cx.run_until_parked();
    let guide = test.style(cx).guide;
    assert_eq!(guide.name, "Acme");
    assert_eq!(guide.description, "Shop videos");
    assert_eq!(guide.text, "Only use #ff6600");
    assert_eq!(test.follows(cx), 1, "a new one is for this project");

    // While the name is empty it stays what it was.
    test.click("guide-name", cx);
    cx.simulate_keystrokes("cmd-a backspace");
    cx.run_until_parked();
    assert_eq!(test.style(cx).guide.name, "Acme");
    cx.simulate_input("Beta");
    cx.run_until_parked();
    assert_eq!(test.style(cx).guide.name, "Beta");
    assert_eq!(test.problem(cx), None);

    // What others change shows up, and is not written over.
    test.session.update(cx, |s, cx| {
        let id = s.guides[0].id.clone();
        s.organize(|l| l.change_guide(&id, "Gamma", "", "Never use red"), cx);
    });
    cx.run_until_parked();
    test.enter("guide-about", "Ads", "tab", cx);
    let guide = test.style(cx).guide;
    assert_eq!(
        (&*guide.name, &*guide.text, &*guide.description),
        ("Gamma", "Never use red", "Ads")
    );
    test.click("read-rules", cx);
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert!(test.window.read_with(cx, |w, _| w.guide_form().is_none()));

    let server = Server::new(vec![Reply::chat("Yes.", &[]), Reply::chat("No.", &[])]);
    test.use_ai(&server, cx);
    test.ask("Do you know the rules?", cx);
    test.answered(cx);
    assert!(server.body(0).to_string().contains("Never use red"));

    // The chat chooses which ones are followed.
    test.click("chat-guides", cx);
    test.click_row("Gamma", cx);
    assert_eq!(test.follows(cx), 0);
    test.ask("And now?", cx);
    test.answered(cx);
    assert!(!server.body(1).to_string().contains("Never use red"));
    test.click("chat-guides", cx);
    test.click_row("Style guides...", cx);
    assert!(test.window.read_with(cx, |w, _| w.guide_form().is_some()));
    test.click("follow-style-guide", cx);
    assert_eq!(test.follows(cx), 1);
}

#[gpui_kit::test]
fn guides_keep_pictures(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    test.new_guide("Acme", cx);
    let logo = test.folder.path().join("logo.svg");
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#f60"/></svg>"##;
    std::fs::write(&logo, svg).unwrap();
    let notes = test.folder.path().join("notes.txt");
    std::fs::write(&notes, "Hello").unwrap();

    test.click("guide-pictures", cx);
    test.click("new-brand-role", cx);
    test.click_row("Icon", cx);
    test.drop_files(&[&logo, &notes], cx);
    let files = test.style(cx).files;
    assert_eq!(files.len(), 1);
    assert_eq!((&*files[0].role, &*files[0].name), ("icon", "logo"));
    let problem = test.problem(cx).unwrap();
    assert!(problem.starts_with("notes: "), "{problem}");
    assert!(test.media(cx).is_empty(), "not in the project");
    test.drawn(1, cx);

    let id = files[0].id.clone();
    let label: &'static str = format!("brand-first-{id}").leak();
    test.enter(label, "For dark backgrounds", "tab", cx);
    let role: &'static str = format!("brand-role-{id}").leak();
    test.click(role, cx);
    test.click_row("Wordmark", cx);
    let file = test.style(cx).files.remove(0);
    assert_eq!(
        (&*file.role, &*file.label),
        ("wordmark", "For dark backgrounds")
    );

    // Deleting asks first.
    let delete: &'static str = format!("remove-brand-{id}").leak();
    test.click(delete, cx);
    cx.simulate_prompt_answer("Cancel");
    cx.run_until_parked();
    assert_eq!(test.style(cx).files.len(), 1);
    test.click(delete, cx);
    cx.simulate_prompt_answer("Delete");
    cx.run_until_parked();
    assert!(test.style(cx).files.is_empty());
    test.click("delete-style-guide", cx);
    cx.simulate_prompt_answer("Delete");
    cx.run_until_parked();
    assert_eq!(test.session.read_with(cx, |s, _| s.guides.len()), 0);
    assert_eq!(test.follows(cx), 0);
    assert!(cx.update(|window, _| window.try_find("guide-name").is_none()));
}

#[gpui_kit::test]
fn graphics_are_kept_and_used_again(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.add_graphic("text.basic", cx);
    assert!(cx.update(|window, _| window.try_find("save-to-guide").is_none()));
    test.new_guide("Acme", cx);
    test.click("close-style-guides", cx);
    let overlay = test.graphic(cx);
    for _ in 0..2 {
        test.click("save-to-guide", cx);
        test.click_row("Acme", cx);
        assert_eq!(test.problem(cx), None);
    }
    let kept = test.style(cx).graphics;
    assert_eq!(kept.len(), 2, "each has a name of its own");
    assert_eq!(kept[1].name, format!("{} 2", kept[0].name));
    assert_eq!(kept[0].graphic.properties, overlay.properties);

    // Names have to differ within a guide.
    test.show_guides(cx);
    test.click("guide-graphics", cx);
    test.drawn(2, cx);
    let name: &'static str = format!("brand-first-{}", kept[1].id).leak();
    test.click(name, cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Title");
    cx.run_until_parked();
    assert_eq!(test.style(cx).graphics[1].name, "Title");

    // Into another project, from the guide and from the list of graphics.
    test.click("close-style-guides", cx);
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    cx.run_until_parked();
    test.show_guides(cx);
    test.click("guide-graphics", cx);
    let add: &'static str = format!("use-{}", kept[1].id).leak();
    test.click(add, cx);
    assert_eq!(test.graphic(cx).properties, overlay.properties);
    assert_eq!(test.undo(cx).as_deref(), Some("Add Title"));
    let show = |window: &mut Window, cx: &mut App| {
        test.window.update(cx, |w, cx| w.show_graphics(window, cx));
    };
    cx.update(show);
    cx.run_until_parked();
    let card: &'static str = format!("graphic-{}", kept[0].id).leak();
    assert!(cx.update(|window, _| window.try_find(card).is_none()));
    test.click("close-graphics", cx);
    test.session.update(cx, |s, cx| {
        let project = s.open.as_ref().unwrap().id.clone();
        let guide = s.guides[0].id.clone();
        s.organize(|l| l.follow_guide(&project, &guide, true), cx);
    });
    cx.update(show);
    cx.run_until_parked();
    test.click(card, cx);
    assert_eq!(
        test.timeline(cx)
            .tracks
            .iter()
            .map(|t| t.overlays.len())
            .sum::<usize>(),
        2
    );
}

#[gpui_kit::test]
fn guides_come_from_websites(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let site = ave_connect::pretend::Site::default();
    let words = "We lend boats to people who have never been at sea. ".repeat(6);
    let page = format!(
        r#"<html><head><title>Harbor</title><style>h1 {{ color: #0a2540 }}</style></head><body>
        <header><a href="/"><svg class="logo" viewBox="0 0 9 9"><rect width="5" height="9"/></svg></a>
        </header><h1>Boats</h1><p>{words}</p></body></html>"#
    );
    site.put("/", 200, "text/html", page);

    test.show_guides(cx);
    test.click("guide-from-site", cx);
    test.enter("brand-address", &site.address, "enter", cx);
    let brander = test.window.read_with(cx, |w, _| w.brander.clone());
    brander.read_with(cx, |b, _| {
        let Some(Study::Failed(problem)) = &b.study else {
            panic!("it needs a model");
        };
        assert!(problem.starts_with("No AI model was chosen yet"));
    });

    // The first try only tells what the picture is called.
    let hangs = Server::new(vec![Reply {
        hangs: true,
        ..Reply::chat("", &[])
    }]);
    test.use_ai(&hangs, cx);
    test.click("write-brand", cx);
    test.wait_for("Stop writing the style guide", cx);
    while hangs.count() == 0 {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let asked = hangs.body(0).to_string();
    let (before, _) = asked.split_once(": Probably the logo").unwrap();
    let logo = &before[before.len() - 6..];
    test.click("stop-brand", cx);
    until_shows("write-brand", cx);
    assert!(test.session.read_with(cx, |s, _| s.guides.is_empty()));

    let wish = json!({"name": "Harbor", "description": "Boats", "pictures": [
        {"id": logo, "role": "primary-logo", "label": "for light backgrounds"}],
        "rules": "Headings are #0a2540. Everything is calm. ".repeat(10)});
    let server = Server::new(vec![Reply::chat("", &[("save_style_guide", wish)])]);
    test.use_ai(&server, cx);
    test.click("write-brand", cx);
    until_shows("guide-name", cx);
    let style = test.style(cx);
    assert_eq!(style.guide.name, "Harbor");
    assert!(style.guide.text.contains("#0a2540"));
    assert_eq!(style.files[0].role, "primary-logo");
    assert_eq!(test.follows(cx), 1, "it is for this project");
    test.click("guide-pictures", cx);
    test.drawn(1, cx);
    assert_eq!(test.problem(cx), None);
}

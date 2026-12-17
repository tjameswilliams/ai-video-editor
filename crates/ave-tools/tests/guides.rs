//! Style guides, as models use and change them.

mod common;

use ave_tools::{Style, instructions, rules_in_words, styles_in_words};
use common::{Setup, has, setup};
use serde_json::json;

fn styles(s: &Setup) -> Vec<Style> {
    let library = s.here.library.lock().unwrap();
    Style::of_project(&library, &s.here.project).unwrap()
}

/// The short id in front of a name in quotes.
fn id_of(text: &str, name: &str) -> String {
    let line = text.lines().find(|l| l.contains(&format!("{name:?}")));
    let line = line.unwrap_or_else(|| panic!("no {name} in:\n{text}"));
    line.trim_start_matches("- ")
        .split(' ')
        .next()
        .unwrap()
        .into()
}

#[test]
fn guides_are_written_and_followed() {
    let mut s = setup();
    has(
        &s.run("read_style_guide", json!({})),
        "There are no style guides yet",
    );
    let made = s.run(
        "write_style_guide",
        json!({"name": "Acme", "description": "Shoes", "rules": "# Colors\nUse #ff6600. Use calm words."}),
    );
    has(&made, "use follow_style_guide");
    let twice = s.fails("write_style_guide", json!({"name": "acme"}));
    has(&twice, "already");
    has(&s.fails("write_style_guide", json!({})), "Enter a name");
    assert_eq!(styles_in_words(&styles(&s)), "", "nobody follows it yet");

    let followed = s.run(
        "follow_style_guide",
        json!({"guide": "acme", "follow": true}),
    );
    has(&followed, "#ff6600");
    has(
        &s.run("read_style_guide", json!({})),
        "\"Acme\": Shoes (this project follows it)",
    );
    let twice = json!({"guide": "Acme", "search": "Use", "replace": "Take"});
    has(&s.fails("patch_style_guide", twice), "there 2 times");
    let patch = json!({"guide": "Acme", "search": "#ff6600", "replace": "#00ff00"});
    s.run("patch_style_guide", patch);

    let text = instructions("Be nice", &styles_in_words(&styles(&s)));
    has(&text, "Be nice\n\n# The style guides of this project");
    has(&text, "name=\"Acme\">\nShoes\n\n# Colors\nUse #00ff00.");
    has(&rules_in_words(&styles(&s)), "#00ff00");
    assert!(
        s.fails("read_style_guide", json!({"guide": "Other"}))
            .contains("Use read_style_guide")
    );
    s.run(
        "follow_style_guide",
        json!({"guide": "Acme", "follow": false}),
    );
    assert!(styles(&s).is_empty());
}

#[test]
fn files_go_in_and_out_of_guides() {
    let mut s = setup();
    s.run("write_style_guide", json!({"name": "Acme"}));
    let video = json!({"guide": "Acme", "media": "talk.mp4", "role": "reference"});
    has(&s.fails("add_brand_file", video), "Only pictures");
    let logo = json!({"guide": "Acme", "media": "logo.png", "role": "primary-logo"});
    has(&s.run("add_brand_file", logo), "primary-logo, 40 x 20");
    let label = json!({"file": "logo.png", "label": "for dark backgrounds"});
    has(
        &s.run("change_brand_file", label),
        "primary-logo, for dark backgrounds",
    );

    // Another project gets it from there.
    let other = {
        let mut library = s.here.library.lock().unwrap();
        let timeline = s.tools.project.clone();
        let timeline = library.open_project(&timeline).unwrap().timeline;
        library.create_project("Other", None, &timeline).unwrap()
    };
    s.tools.project = other;
    let look = s.try_to("look_at_media", json!({"media": "logo.png"}));
    let look = look.unwrap();
    assert_eq!(look.pictures.len(), 1, "before it is in the media");
    let nothing = s.run("list_media", json!({}));
    has(&nothing, "There are no files yet");
    has(
        &s.run("use_brand_file", json!({"file": "logo.png"})),
        "\"logo.png\"",
    );
    let shown = json!({"graphic": "image.basic", "start": 0, "settings": {"src": "logo.png"}});
    s.run("add_graphic", shown);
}

#[test]
fn graphics_are_kept_and_used_again() {
    let mut s = setup();
    s.run("write_style_guide", json!({"name": "Acme"}));
    let title = json!({"graphic": "text.basic", "start": 2, "end": 6, "x": 20, "enter": "left",
        "settings": {"text": "Hello"}});
    s.run("add_graphic", title);
    let id = s.timeline().tracks[0].overlays[0].id.clone();
    let save = json!({"guide": "Acme", "id": id, "name": "Title", "description": "For names"});
    let saved = s.run("save_brand_graphic", save);
    let saved = id_of(&saved, "Title");
    assert!(saved.starts_with("style."), "{saved}");

    // Only guides that the project follows are in the list.
    assert!(!s.run("list_graphics", json!({})).contains("Acme"));
    let follow = json!({"guide": "Acme", "follow": true});
    has(&s.run("follow_style_guide", follow), "\"Title\": For names");
    has(
        &s.run("list_graphics", json!({})),
        "From the style guide \"Acme\":",
    );
    let about = s.run("list_graphics", json!({"graphic": saved}));
    has(&about, "It stays 4 seconds");
    has(&about, "Starts as \"Hello\"");

    let wrong = json!({"graphic": saved, "start": 10, "settings": {"nope": 1}});
    has(&s.fails("add_graphic", wrong), "There is no setting nope");
    let again = json!({"graphic": saved, "start": 10, "settings": {"text": "Bye"}});
    s.run("add_graphic", again);
    let timeline = s.timeline();
    let overlays = &timeline.tracks[0].overlays;
    let (first, second) = (&overlays[0], &overlays[1]);
    assert_eq!((second.start, second.end), (10.0, 14.0));
    assert_eq!(second.properties["text"], "Bye");
    assert_eq!(second.placement, first.placement);
    assert_eq!(second.enter, first.enter);
    assert_ne!(second.id, first.id);

    s.run("remove_brand_graphic", json!({"graphic": saved}));
    has(
        &s.fails("add_graphic", json!({"graphic": saved, "start": 0})),
        "Use list_graphics",
    );
}

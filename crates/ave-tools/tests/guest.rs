//! Agents outside of the app choose the project they work on.

mod common;

use ave_ai::Cancel;
use ave_tools::{guest_instructions, guest_tools, run_for_guest};
use common::{Setup, has, setup};
use serde_json::{Value, json};

/// Runs a tool like the app does: the choice is remembered, nothing else is.
fn run(s: &mut Setup, chosen: &mut String, tool: &str, input: Value) -> Result<String, String> {
    s.tools.project = chosen.clone();
    let (done, now) = run_for_guest(&mut s.tools, tool, input, &Cancel::default());
    *chosen = now;
    done.map(|output| output.text)
}

#[test]
fn guests_choose_a_project() {
    let mut s = setup();
    let chosen = &mut String::new();
    let error = run(&mut s, chosen, "get_timeline", json!({})).unwrap_err();
    has(&error, "No project is chosen");
    has(
        &run(&mut s, chosen, "list_projects", json!({})).unwrap(),
        "\"Test\"",
    );
    assert!(run(&mut s, chosen, "list_workflows", json!({})).is_ok());
    let error = run(&mut s, chosen, "change_project", json!({"name": "X"}));
    has(&error.unwrap_err(), "Say which");
    let error = run(&mut s, chosen, "use_project", json!({"project": "Nope"}));
    has(&error.unwrap_err(), "Nope");

    let text = run(&mut s, chosen, "use_project", json!({"project": "test"})).unwrap();
    has(
        &text,
        "\"Test\": 640 x 360, 10 frames per second, 0 seconds long",
    );
    run(&mut s, chosen, "add_clip", json!({"media": "talk.mp4"})).unwrap();

    // Copies have the files too, and the original stays as it is.
    let text = run(&mut s, chosen, "copy_project", json!({"name": "Try"})).unwrap();
    let copy: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(copy["name"], "Try");
    let note = copy["note"].as_str().unwrap();
    has(note, "640 x 360, 10 frames per second, 6 seconds long");
    run(&mut s, chosen, "add_clip", json!({"media": "talk.mp4"})).unwrap();
    assert_eq!(s.timeline().tracks[0].clips.len(), 1);

    // Another project just once.
    let there = json!({"media": "talk.mp4", "project": "Test"});
    run(&mut s, chosen, "add_clip", there).unwrap();
    assert_eq!(s.timeline().tracks[0].clips.len(), 2);
    let text = run(&mut s, chosen, "list_projects", json!({})).unwrap();
    has(&text, "\"Try\", the one you work on");

    let text = run(
        &mut s,
        chosen,
        "create_project",
        json!({"name": "New", "description": "A trip", "height": 720, "width": 1280}),
    );
    let new: Value = serde_json::from_str(&text.unwrap()).unwrap();
    has(new["note"].as_str().unwrap(), "1280 x 720, 30 frames");
    // Programs look for the id in the list, and choose the project by it.
    let id = new["id"].as_str().unwrap();
    let text = run(&mut s, chosen, "list_projects", json!({})).unwrap();
    has(&text, id);
    has(&text, "A trip");
    run(&mut s, chosen, "use_project", json!({"project": id})).unwrap();
    let odd = json!({"name": "Odd", "width": 99});
    has(
        &run(&mut s, chosen, "create_project", odd).unwrap_err(),
        "even",
    );

    let gone = chosen.clone();
    s.here
        .library
        .lock()
        .unwrap()
        .delete_project(&gone)
        .unwrap();
    let error = run(&mut s, chosen, "get_timeline", json!({})).unwrap_err();
    has(&error, "no longer there");
}

#[test]
fn guests_hear_about_style_guides() {
    let mut s = setup();
    let chosen = &mut String::new();
    let guide = json!({"name": "Acme", "rules": "Use orange"});
    run(&mut s, chosen, "write_style_guide", guide).unwrap();
    let follow = json!({"guide": "Acme", "follow": true, "project": "Test"});
    run(&mut s, chosen, "follow_style_guide", follow).unwrap();
    let text = run(&mut s, chosen, "use_project", json!({"project": "Test"})).unwrap();
    has(&text, "It follows the style guide \"Acme\": read it");
    *chosen = String::new();
    let read = json!({"guide": "Acme"});
    has(
        &run(&mut s, chosen, "read_style_guide", read).unwrap(),
        "Use orange",
    );
}

#[test]
fn guests_have_their_own_list() {
    let tools = guest_tools();
    let find = |name: &str| tools.iter().find(|t| t.name == name);
    for name in ["update_plan", "use_outside_tool"] {
        assert!(find(name).is_none(), "{name}");
    }
    let takes = |name: &str| {
        find(name).unwrap().input["properties"]
            .get("project")
            .is_some()
    };
    assert!(takes("split_clip") && takes("generate") && !takes("list_projects"));
    let names: std::collections::HashSet<_> = tools.iter().map(|t| t.name).collect();
    assert_eq!(names.len(), tools.len());

    let text = guest_instructions();
    has(&text, "# Style guides\n\n- A style guide");
    has(&text, "# New media\n\n- `generate`");
    has(&text, "# What makes a good edit\n\n- Tracks");
    assert!(!text.contains("Larger work") && !text.contains("How to talk"));
    // Tools are called by their real names.
    for word in text.split('`').skip(1).step_by(2) {
        assert!(names.contains(word) || word == "project", "{word}");
    }
}

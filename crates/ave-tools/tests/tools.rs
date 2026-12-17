//! Uses the tools on real projects with real files, as a model would.

mod common;

use ave_ai::Tools;
use ave_core::model::{Placement, Timeline, TransitionKind};
use ave_tools::{Group, View, view};
use common::{Setup, has, setup};
use serde_json::json;

#[test]
fn clips_are_added_cut_and_moved() {
    let (mut s, clip) = Setup::with_clip();
    let text = s.run("get_timeline", json!({}));
    has(
        &text,
        "640 x 360 pixels, 10 frames a second, 6 seconds long",
    );
    has(
        &text,
        &format!("Clip {clip} \"talk.mp4\": 0 to 6, plays 0 to 6 of 6"),
    );

    let text = s.run("split_clip", json!({"clip": clip, "at": 2}));
    has(&text, &format!("Now: Clip {clip} \"talk.mp4\": 0 to 2"));
    has(&text, "New: Clip");
    let error = s.fails("split_clip", json!({"clip": clip, "at": 5}));
    has(&error, "from 0 to 2");

    let second = s.clips(0).remove(1);
    s.run("split_clip", json!({"clip": second, "at": "4"}));
    let text = s.run("delete_items", json!({"ids": [second], "close_gaps": true}));
    has(&text, &format!("Gone: Clip {second}"));
    assert_eq!(s.timeline().duration(), 4.0);

    s.run("delete_items", json!({"ids": [clip], "close_gaps": true}));
    let left = &s.timeline().tracks[0].clips[0];
    assert_eq!((left.start, left.trim_start), (0.0, 4.0));

    let last = s.clips(0).remove(0);
    s.run("move_item", json!({"id": last, "to": 3}));
    s.run("duplicate_items", json!({"ids": [last]}));
    s.run("move_item", json!({"id": last, "to": 10}));
    s.run("close_gaps", json!({"track": "talk.mp4", "start": 0}));
    let mut starts: Vec<f64> = s.timeline().tracks[0]
        .clips
        .iter()
        .map(|c| c.start)
        .collect();
    starts.sort_by(f64::total_cmp);
    assert_eq!(starts, [0.0, 2.0]);

    // All of it is one step to undo.
    let mut library = s.here.library.lock().unwrap();
    let undone = library.undo(&s.here.project).unwrap().unwrap();
    assert!(undone.timeline.tracks.is_empty() && undone.undo.is_none());
}

#[test]
fn moments_are_marked() {
    let (mut s, clip) = Setup::with_clip();
    let wish = json!({"time": 4, "name": "The joke", "color": "#22C55E"});
    let text = s.run("add_marker", wish);
    let id = s.timeline().markers[0].id[..8].to_string();
    let line = format!("Marker {id} \"The joke\": 4, color #22c55e");
    assert_eq!(text, format!("New: {line}"));
    has(&s.run("get_timeline", json!({})), &line);
    let elsewhere = s.run("get_timeline", json!({"to": 3}));
    assert!(!elsewhere.contains("Marker"));

    let text = s.run("change_marker", json!({"marker": id, "time": 5}));
    has(&text, "\"The joke\": 5, color #22c55e");
    has(
        &s.fails("change_marker", json!({"marker": id, "color": "green"})),
        "green is not a color",
    );
    let error = s.fails("delete_marker", json!({"marker": clip}));
    has(&error, "There is no marker");
    let text = s.run("delete_marker", json!({"marker": id}));
    assert_eq!(text, format!("Gone: Marker {id} \"The joke\""));
}

#[test]
fn clips_are_trimmed_and_changed() {
    let (mut s, clip) = Setup::with_clip();
    s.run("trim_item", json!({"id": clip, "start": 1, "end": 3}));
    let now = &s.timeline().tracks[0].clips[0];
    assert_eq!((now.start, now.end()), (1.0, 3.0));
    // Past the old end, so the end has to go first.
    s.run("trim_item", json!({"id": clip, "start": 4, "end": 5}));
    let now = &s.timeline().tracks[0].clips[0];
    assert_eq!((now.start, now.end()), (4.0, 5.0));
    has(&s.fails("trim_item", json!({"id": clip})), "Give a new");

    s.run(
        "change_clip",
        json!({"clip": clip, "volume": 0.5, "fade_in": 0.2, "flip_h": true, "rotation": 90, "x": 25, "size": 50}),
    );
    let text = s.run("get_details", json!({"id": clip}));
    for words in [
        "volume 0.5",
        "fades in 0.2",
        "left to right",
        "rotated 90",
        "at 25, 50 with size 50",
    ] {
        has(&text, words);
    }
    has(
        &s.fails("change_clip", json!({"clip": clip, "rotation": 45})),
        "0, 90, 180 or 270",
    );
    s.run(
        "change_clip",
        json!({"clip": clip, "rotation": 0, "fill": true, "x": 50}),
    );
    let place = s.timeline().tracks[0].clips[0].placement;
    assert!(place != Placement::FULL && place.width > 100.0, "{place:?}");

    s.run("set_speed", json!({"clip": clip, "speed": 2}));
    assert_eq!(s.timeline().tracks[0].clips[0].duration(), 0.5);
    s.run(
        "freeze_frame",
        json!({"clip": clip, "at": 4.2, "seconds": 1}),
    );
    assert_eq!(s.clips(0).len(), 3);
}

#[test]
fn tracks_are_managed() {
    let (mut s, _) = Setup::with_clip();
    s.run("add_track", json!({"kind": "audio", "name": "Music"}));
    s.run("add_track", json!({"kind": "graphics", "name": "Titles"}));
    let names =
        |s: &Setup| -> Vec<String> { s.timeline().tracks.iter().map(|t| t.name.clone()).collect() };
    assert_eq!(names(&s)[0], "Titles");
    let text = s.run(
        "change_track",
        json!({"track": "music", "name": "Song", "volume": 0.3, "muted": true, "place": 1}),
    );
    has(
        &text,
        "\"Song\": audio, muted, volume 0.3, number 1 from the front",
    );
    s.run("change_track", json!({"track": "talk.mp4", "locked": true}));
    has(
        &s.fails("close_gaps", json!({"track": "talk.mp4"})),
        "locked",
    );
    s.run("delete_track", json!({"track": "Song"}));
    assert_eq!(names(&s), ["Titles", "talk.mp4"]);
    has(
        &s.fails("delete_track", json!({"track": "Song"})),
        "There is no track Song",
    );
}

#[test]
fn clips_are_blended() {
    let (mut s, clip) = Setup::with_clip();
    s.run("split_clip", json!({"clip": clip, "at": 3}));
    let second = s.clips(0).remove(1);
    let text = s.run(
        "set_transition",
        json!({"from": clip, "to": second, "kind": "wipeLeft", "seconds": 0.5}),
    );
    has(
        &text,
        &format!("New: Transition from {clip} to {second}: wipeLeft, 2.5 to 3"),
    );
    let track = &s.timeline().tracks[0];
    assert_eq!(track.transitions[0].kind, TransitionKind::WipeLeft);
    has(
        &s.fails(
            "set_transition",
            json!({"from": clip, "to": second, "kind": "spin"}),
        ),
        "one of crossfade",
    );
    s.run("remove_transition", json!({"from": clip, "to": second}));
    assert_eq!(s.timeline().duration(), 6.0);
}

#[test]
fn effects_and_zooms_are_set() {
    let (mut s, clip) = Setup::with_clip();
    let text = s.run(
        "set_effect",
        json!({"id": clip, "effect": "duotone", "settings": {"shadow": "#102030"}}),
    );
    has(&text, "effects: duotone");
    let text = s.run("get_details", json!({"id": clip}));
    has(&text, "\"shadow\":[16,32,48]");
    has(
        &s.fails(
            "set_effect",
            json!({"id": clip, "effect": "vhs", "settings": {"fuzz": 1}}),
        ),
        "There are: ",
    );
    let text = s.run(
        "limit_effect",
        json!({"id": clip, "effect": "duotone", "times": [{"start": 1, "end": 2}, {"start": 3, "end": 4}]}),
    );
    assert_eq!(text, "It applies in 2 stretches now.");
    has(
        &s.run("get_details", json!({"id": clip})),
        "only from 3 to 4",
    );
    s.run(
        "limit_effect",
        json!({"id": clip, "effect": "duotone", "times": []}),
    );
    has(
        &s.fails(
            "limit_effect",
            json!({"id": clip, "effect": "crt", "times": []}),
        ),
        "set_effect",
    );
    let text = s.run(
        "set_effect",
        json!({"id": "talk.mp4", "effect": "letterbox"}),
    );
    has(&text, "Now: Track");
    s.run(
        "set_effect",
        json!({"id": clip, "effect": "duotone", "on": false}),
    );

    s.run(
        "set_zoom",
        json!({"clip": clip, "start": 1, "x": 30, "y": 40, "scale": 2}),
    );
    s.run("set_zoom", json!({"clip": clip, "number": 0, "end": 4}));
    has(
        &s.run("get_details", json!({"id": clip})),
        "Zoom 0: 1 to 4, to 30, 40 at 2 times",
    );
    has(
        &s.fails("set_zoom", json!({"clip": clip, "start": 5, "end": 9})),
        "inside the clip",
    );
    s.run("remove_zoom", json!({"clip": clip, "number": 0}));
    assert!(s.timeline().tracks[0].clips[0].zooms.is_empty());
}

#[test]
fn silence_is_found_and_removed() {
    let (mut s, clip) = Setup::with_clip();
    let text = s.run("find_silence", json!({"id": clip, "padding": 0}));
    has(&text, "1 silences, 2");
    let text = s.run("remove_silence", json!({"id": clip, "padding": 0.1}));
    has(&text, "1 silences, the video is 1.");
    let length = s.timeline().duration();
    assert!((length - 4.2).abs() < 0.15, "{length}");
    let text = s.run("remove_silence", json!({"id": "talk.mp4"}));
    has(&text, "nothing changed");
}

#[test]
fn graphics_are_added_and_changed() {
    let mut s = setup();
    let text = s.run("list_graphics", json!({}));
    has(&text, "- text.basic");
    has(
        &s.run("list_graphics", json!({"graphic": "image.basic"})),
        "src (",
    );
    let text = s.run(
        "add_graphic",
        json!({"graphic": "text.basic", "start": 1, "end": 4, "settings": {"text": "Hello"}, "y": 80, "enter": "left"}),
    );
    has(&text, "\"Hello\": text.basic, 1 to 4, at 50, 80");
    let id = s.timeline().tracks[0].overlays[0].id[..8].to_string();
    s.run(
        "change_graphic",
        json!({"id": id, "settings": {"text": "Bye"}, "opacity": 0.5}),
    );
    has(&s.run("get_details", json!({"id": id})), "\"text\":\"Bye\"");
    has(
        &s.fails(
            "change_graphic",
            json!({"id": id, "settings": {"words": "Bye"}}),
        ),
        "There are: text",
    );
    has(&s.fails("read_script", json!({"id": id})), "change_graphic");
    s.run("trim_item", json!({"id": id, "end": 3}));
    s.run("move_item", json!({"id": id, "to": 5}));
    let graphic = s.timeline().tracks[0].overlays[0].clone();
    assert_eq!((graphic.start, graphic.end), (5.0, 7.0));

    s.run("add_clip", json!({"media": "logo.png", "at": 2}));
    let timeline = s.timeline();
    let pictures = timeline.tracks.iter().flat_map(|t| &t.overlays);
    let picture = pictures
        .clone()
        .find(|o| o.component == "image.basic")
        .unwrap();
    // As wide as the file, twice its height.
    let shape = picture.placement.width * 640.0 / (picture.placement.height * 360.0);
    assert!((shape - 2.0).abs() < 0.01, "{shape}");
}

#[test]
fn scripts_are_patched() {
    let mut s = setup();
    let source = "fn render(ctx) { text(\"One\", #{ font_size: 40, color: \"#fff\" }) }";
    let script = json!({"$script": source, "$name": "Number"});
    let overlay = ave_core::model::Overlay {
        component: ave_graphics::script::SCRIPT.into(),
        properties: script.as_object().unwrap().clone(),
        end: 2.0,
        ..Default::default()
    };
    let project = s.here.project.clone();
    let add = |t: &mut Timeline| t.add_overlay(overlay);
    s.here
        .library
        .lock()
        .unwrap()
        .edit(&project, "Add", add)
        .unwrap();
    let id = s.timeline().tracks[0].overlays[0].id[..8].to_string();
    assert_eq!(s.run("read_script", json!({"id": id})), source);
    s.run(
        "patch_script",
        json!({"id": id, "search": "One", "replace": "Two"}),
    );
    has(&s.run("read_script", json!({"id": id})), "Two");
    has(
        &s.fails(
            "patch_script",
            json!({"id": id, "search": "t", "replace": ""}),
        ),
        "times",
    );
    let broken = json!({"id": id, "search": "text(", "replace": "tekst("});
    has(&s.fails("patch_script", broken), "nothing changed");
}

#[test]
fn the_picture_can_be_seen() {
    let (mut s, _) = Setup::with_clip();
    let output = s.try_to("look_at", json!({"times": [0, 3, 6]})).unwrap();
    assert_eq!(output.text, "The video at 0, 3, 6, in this order.");
    let light: Vec<u8> = output
        .pictures
        .iter()
        .map(|p| {
            let picture = image::load_from_memory(&p.jpeg).unwrap().to_rgb8();
            picture.get_pixel(picture.width() / 2, picture.height() / 2)[1]
        })
        .collect();
    assert!(light[0] < light[1] && light[1] < light[2], "{light:?}");
    has(
        &s.try_to("look_at", json!({"times": [9]}))
            .map(|o| o.text)
            .unwrap_err(),
        "ends at 6",
    );

    let output = s
        .try_to("look_at_media", json!({"media": "logo.png"}))
        .unwrap();
    let picture = image::load_from_memory(&output.pictures[0].jpeg)
        .unwrap()
        .to_rgb8();
    let middle = picture.get_pixel(picture.width() / 2, picture.height() / 2);
    assert!(middle[0] > 200 && middle[1] < 80, "{middle:?}");
    let output = s
        .try_to("look_at_media", json!({"media": "talk.mp4"}))
        .unwrap();
    assert_eq!(output.pictures.len(), 3);
}

#[test]
fn media_is_listed_and_described() {
    let mut s = setup();
    let text = s.run("list_media", json!({}));
    has(&text, "\"talk.mp4\": video, 6 seconds, 64 x 32, not used");
    let change = json!({"media": "logo.png", "description": "Our sign", "tags": ["brand"], "favorite": true});
    has(
        &s.run("change_media", change),
        "a favorite, tags: brand, \"Our sign\"",
    );
    let text = s.run("list_media", json!({"search": "brand"}));
    assert!(
        text.contains("logo.png") && !text.contains("talk.mp4"),
        "{text}"
    );
    assert_eq!(
        s.run("list_media", json!({"kind": "sound"})),
        "No file fits."
    );
    has(
        &s.fails("add_clip", json!({"media": "nothing.mp4"})),
        "list_media",
    );
}

#[test]
fn plans_and_exports_reach_the_app() {
    let mut s = setup();
    let plan = |agreed: bool, state: &str| json!({"title": "Trim", "agreed": agreed, "steps": [{"text": "Cut", "state": state}]});
    has(&s.run("update_plan", plan(false, "waiting")), "Stop now");
    assert_eq!(s.tools.unfinished(), None);
    s.run("update_plan", plan(true, "working"));
    has(&s.tools.unfinished().unwrap(), "Cut");
    s.run("update_plan", plan(true, "done"));
    assert_eq!(s.tools.unfinished(), None);
    assert_eq!(s.here.plans.lock().unwrap().len(), 3);
    has(
        &s.run("export_video", json!({"height": 720})),
        "/videos/Test.mp4",
    );
    let wish = s.here.exports.lock().unwrap()[0].clone();
    assert_eq!((wish.name, wish.height), (None, Some(720)));
}

#[test]
fn projects_are_put_in_folders() {
    let mut s = setup();
    let made = s.run("create_folder", json!({"name": "Work"}));
    has(&made, "\"Work\"\nIt is in: top level");
    s.run("create_folder", json!({"name": "Client", "inside": "work"}));
    has(
        &s.run(
            "change_project",
            json!({"name": "Trailer", "description": "For the fair", "folder": "client"}),
        ),
        "\"Client\"",
    );
    {
        let mut library = s.here.library.lock().unwrap();
        let empty = Timeline::default();
        for name in ["Other", "Twin", "Twin"] {
            library.create_project(name, None, &empty).unwrap();
        }
    }
    let listed = s.run("list_projects", json!({}));
    let lines: Vec<&str> = listed.lines().collect();
    assert!(lines[0].starts_with("Folder ") && lines[0].ends_with("\"Work\""));
    assert!(lines[1].starts_with("  Folder "));
    assert!(lines[2].starts_with("    Project "));
    has(lines[2], "\"Trailer\", the one you work on: For the fair");
    assert_eq!(lines.len(), 6);
    let found = s.run("list_projects", json!({"search": "FAIR"}));
    assert_eq!(found.lines().count(), 3);
    s.run("list_projects", json!({"search": "nothing like it"}));

    // Another project, taken by its name, goes in and out.
    let other = json!({"project": "other", "folder": "Work"});
    has(&s.run("change_project", other), "\"Work\"");
    let other = json!({"project": "other", "folder": "Top level"});
    has(&s.run("change_project", other), "It is in: top level");

    for (tool, input, why) in [
        (
            "change_project",
            json!({"project": "twin", "name": "x"}),
            "More than one project",
        ),
        (
            "change_project",
            json!({"folder": "nope"}),
            "There is no folder nope. Use list_projects",
        ),
        ("change_project", json!({"name": " "}), "Enter a name"),
        (
            "change_folder",
            json!({"folder": "Work", "inside": "Client", "name": "x"}),
            "into itself",
        ),
        (
            "delete_folder",
            json!({"folder": "top level"}),
            "has to be a folder",
        ),
    ] {
        has(&s.fails(tool, input), why);
    }
    let moved = json!({"folder": "Client", "inside": "top level", "name": "Fair"});
    has(
        &s.run("change_folder", moved),
        "\"Fair\"\nIt is in: top level",
    );
    s.run("delete_folder", json!({"folder": "Fair"}));
    has(
        &s.run("list_projects", json!({"search": "trailer"})),
        "Project ",
    );
}

#[test]
fn tools_can_be_switched_off() {
    let mut s = setup();
    let count = s.tools.list().len();
    s.tools.off = Group::OPTIONAL.into_iter().collect();
    assert!(s.tools.list().len() < count);
    has(
        &s.fails("look_at", json!({"times": [0]})),
        "no tool look_at",
    );
    s.run("get_timeline", json!({}));
}

#[test]
fn models_see_what_people_see() {
    let (s, clip) = Setup::with_clip();
    let timeline = s.timeline();
    let library = s.here.library.lock().unwrap();
    let media = library.media(&s.here.project).unwrap();
    let selected = [timeline.tracks[0].clips[0].id.clone()];
    let text = view(&View {
        project: "Test",
        timeline: &timeline,
        media: &media,
        selected: &selected,
        playhead: 1.25,
    });
    for words in [
        "called \"Test\"",
        "File ",
        "playhead is at 1.25",
        "Selected:\nClip",
    ] {
        has(&text, words);
    }
    assert_eq!(text.matches(&clip).count(), 2);
    // Where files are is nobody's business.
    assert!(!text.contains(s.folder.path().to_str().unwrap()));
}

#[test]
fn graphics_move_between_keyframes() {
    let (mut s, clip) = Setup::with_clip();
    let added = s.run(
        "add_graphic",
        json!({"graphic": "shape.rect", "start": 1, "end": 5, "x": 20}),
    );
    has(&added, "New: Graphic");
    let graphic = |s: &Setup| {
        let tracks = s.timeline().tracks;
        let all: Vec<_> = tracks.into_iter().flat_map(|t| t.overlays).collect();
        all[0].clone()
    };
    let id = graphic(&s).id;
    let path = json!([
        {"time": 4, "x": 80, "easing": "linear"},
        {"time": 2, "opacity": 0.5},
    ]);
    let text = s.run("set_keyframes", json!({"id": id, "keyframes": path}));
    has(&text, "keyframes: 2");
    let at = |s: &Setup, time| {
        let spot = graphic(s).spot_at(time);
        (spot.placement.x, spot.opacity)
    };
    assert_eq!(
        [1.0, 3.0, 5.0].map(|t| at(&s, t)),
        [(20.0, 0.5), (50.0, 0.5), (80.0, 0.5)]
    );
    let text = s.run("get_details", json!({"id": id}));
    has(&text, "Keyframe at 2: ");
    has(&text, "Keyframe at 4: ");

    let error = s.fails("change_graphic", json!({"id": id, "x": 50}));
    has(&error, "set_keyframes");
    s.run("change_graphic", json!({"id": id, "enter": "fade"}));
    let error = s.fails(
        "set_keyframes",
        json!({"id": id, "keyframes": [{"time": 9}]}),
    );
    has(&error, "from 1 to 5");
    let twice = json!([{"time": 2}, {"time": 2}]);
    let error = s.fails("set_keyframes", json!({"id": id, "keyframes": twice}));
    has(&error, "Two keyframes");
    assert_eq!(graphic(&s).keyframes.len(), 2);

    // Cut in two it goes on as before.
    s.run("split_clip", json!({"clip": id, "at": 3}));
    assert_eq!((at(&s, 2.5).0 * 10.0).round(), 350.0);
    s.run("set_keyframes", json!({"id": id, "keyframes": []}));
    assert_eq!((graphic(&s).keyframes.len(), at(&s, 2.5).0), (0, 20.0));
    has(
        &s.fails("set_keyframes", json!({"id": clip, "keyframes": []})),
        "no graphic",
    );
}

#[test]
fn the_picture_is_made_calm_behind_graphics() {
    let (mut s, clip) = Setup::with_clip();
    s.run(
        "set_effect",
        json!({"id": clip, "effect": "backdrop", "settings": {"mode": "blur", "amount": 0.8}}),
    );
    let effects = s.timeline().tracks[0].clips[0].effects.clone();
    assert!(effects.backdrop.enabled);
    assert_eq!(effects.backdrop.params.amount, 0.8);
}

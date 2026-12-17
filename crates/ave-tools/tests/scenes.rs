//! Finds the scenes of a video, and has a pretend model look at them.

mod common;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

use ave_ai::{Cancel, Protocol, Tools};
use ave_core::model::Overlay;
use ave_media::{MediaWriter, OutputSettings, Quality, nv12_frame};
use ave_tools::{MEANING, MODELS, Meaning};
use common::{Setup, has, setup};
use fake_ai::{Reply, Server};
use serde_json::{Value, json};

/// Six seconds of gray, then black, then white, for two seconds each.
fn with_film() -> Setup {
    let mut s = setup();
    let path = s.folder.path().join("film.mp4");
    let settings = OutputSettings {
        width: 64,
        height: 32,
        frame_rate: (10, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(&path, &settings).unwrap();
    for i in 0..60 {
        let mut frame = nv12_frame(64, 32);
        frame.data_mut(0).fill([65, 16, 235][i / 20]);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    s.run("import_file", json!({"path": path, "name": "Film"}));
    s
}

/// Has the model that looks answer with these.
fn with_model(s: &Setup, replies: Vec<Reply>) -> Server {
    let server = Server::new(replies);
    let mut models = ave_ai::Settings::default();
    let model = ave_ai::Model {
        id: models.active().id.clone(),
        name: "Eyes".into(),
        ..server.model(Protocol::Chat)
    };
    models.update(model).unwrap();
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(MODELS, &models).unwrap();
    drop(library);
    server
}

fn says(text: &str) -> Reply {
    Reply::chat(text, &[])
}

#[test]
fn scenes_are_found_described_and_follow_the_cuts() {
    let mut s = with_film();
    let server = with_model(
        &s,
        vec![
            says("Fog over a lake.\nTags: fog, lake"),
            says("A dark room.\nTags: night"),
            says("Snow.\nTags: winter, snow"),
        ],
    );
    let nothing = s.fails("read_scenes", json!({"id": "Film"}));
    has(&nothing, "find_scenes first");
    let done = s.run("find_scenes", json!({"id": "Film"}));
    has(&done, "\"Film\": 3 scenes, 3 described now.");
    let asked = server.body(0).to_string();
    has(&asked, "data:image/jpeg");
    has(&asked, "Tags:");
    let again = s.run("find_scenes", json!({"id": "Film"}));
    has(&again, "described before");
    assert_eq!(server.count(), 3);

    let file = s.run("read_scenes", json!({"id": "Film"}));
    has(&file, "in the file");
    has(&file, "2 to 4: A dark room. (night)");

    s.run("add_clip", json!({"media": "Film"}));
    let clip = s.clips(0).remove(0);
    s.run("trim_item", json!({"id": clip, "start": 3}));
    let start = s.timeline().tracks[0].clips[0].start;
    let text = s.run("read_scenes", json!({}));
    has(&text, "on the timeline");
    assert!(!text.contains("Fog"), "{text}");
    has(&text, &format!("{start} to {}: A dark room", start + 1.0));

    let found = s.run("search_scenes", json!({"search": "SNOW winter"}));
    has(&found, "Snow. (winter, snow)");
    assert_eq!(found.lines().count(), 1, "{found}");
    let nothing = s.run("search_scenes", json!({"search": "fog"}));
    has(&nothing, "No scene fits");
    let late = s.run("read_scenes", json!({"id": "Film", "start": 4.5}));
    assert!(late.contains("Snow") && !late.contains("dark"), "{late}");
}

#[test]
fn scenes_are_found_without_a_model() {
    let mut s = with_film();
    let done = s.run("find_scenes", json!({"id": "Film"}));
    has(&done, "3 scenes.");
    has(&done, "No AI model was chosen yet");
    has(
        &s.run("read_scenes", json!({"id": "Film"})),
        "0 to 2: not described",
    );
    has(
        &s.fails("search_scenes", json!({"search": "fog", "id": "Film"})),
        "not described yet",
    );

    let refusal = "This model does not support image input";
    let _server = with_model(&s, vec![Reply::error(400, refusal)]);
    let done = s.run("find_scenes", json!({"id": "Film"}));
    has(&done, "Eyes cannot look at pictures");
    let only = json!({"id": "Film", "describe": false, "threshold": 0.6});
    let done = s.run("find_scenes", only);
    assert!(
        done.contains("2 scenes.") && !done.contains("Eyes"),
        "{done}"
    );

    has(
        &s.fails("find_scenes", json!({"id": "Film", "threshold": 3})),
        "from 0.05 to 0.9",
    );
    has(
        &s.fails("find_scenes", json!({"id": "logo.png"})),
        "not with pictures",
    );
}

#[test]
fn what_was_described_is_kept_when_a_later_scene_fails() {
    let mut s = with_film();
    let server = with_model(
        &s,
        vec![
            says("Fog.\nTags: fog"),
            Reply::error(400, "too many"),
            says("Dark."),
            says("Snow."),
        ],
    );
    let done = s.run("find_scenes", json!({"id": "Film"}));
    has(&done, "too many");
    let text = s.run("read_scenes", json!({"id": "Film"}));
    assert!(
        text.contains("Fog. (fog)") && text.contains("4 to 6: not described"),
        "{text}"
    );
    let done = s.run("find_scenes", json!({"id": "Film"}));
    has(&done, "2 described now");
    assert_eq!(server.count(), 4);
}

#[test]
fn scenes_and_files_are_found_by_what_can_be_seen() {
    let mut s = with_film();
    let _eyes = with_model(&s, vec![says("Fog."), says("Dark."), says("Snow.")]);
    s.run("find_scenes", json!({"id": "Film"}));
    let meanings = |all: &[[f64; 2]]| {
        let data: Vec<Value> = all.iter().map(|m| json!({"embedding": m})).collect();
        Reply::json(&json!({"data": data}))
    };
    let server = Server::new(vec![
        meanings(&[[1.0, 0.0], [0.5, 0.5], [0.0, 1.0], [1.0, 0.0]]),
        // The other file, then the name of the film.
        meanings(&[[0.6, 0.4], [0.0, 1.0]]),
    ]);
    let settings = Meaning {
        address: server.model(Protocol::Auto).address,
        ..Meaning::default()
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(MEANING, &settings).unwrap();
    drop(library);
    let found = s.run("search_scenes", json!({"about": "winter", "id": "Film"}));
    let lines: Vec<&str> = found.lines().skip(1).collect();
    assert!(
        lines[0].starts_with("4 to 6 in file \"Film\": Snow."),
        "{found}"
    );
    assert!(
        lines[1].contains("Fog") && lines[2].contains("Dark"),
        "{found}"
    );

    let files = s.run("list_media", json!({"about": "winter", "kind": "video"}));
    assert!(files.lines().next().unwrap().contains("Film"), "{files}");
}

#[test]
fn things_in_the_picture_are_found_and_pointed_out() {
    let mut s = with_film();
    s.run("add_clip", json!({"media": "Film"}));
    let wish = json!({"what": "the lake", "time": 1});
    let problem = s.fails("point_out", wish.clone());
    has(&problem, "AI settings");
    let place = r#"{"visible": true, "left": 60, "top": 40, "right": 80, "bottom": 60, "sure": true, "why": "The lake."}"#;
    let server = with_model(
        &s,
        vec![
            says(place),
            says(place),
            says(place),
            says(r#"{"visible": false, "why": "Only snow."}"#),
        ],
    );
    let found = s.run("find_in_picture", wish.clone());
    has(&found, "x 70, y 50, and it is 20 wide and 20 high");
    has(&server.body(0).to_string(), "the lake");

    let done = s.tools.run("point_out", wish, &Cancel::default()).unwrap();
    has(&done.text, "The lake.");
    assert_eq!(done.pictures.len(), 1, "it shows how it looks");
    let graphics = |s: &Setup| -> Vec<Overlay> {
        let tracks = s.timeline().tracks;
        tracks.into_iter().flat_map(|t| t.overlays).collect()
    };
    let circle = graphics(&s).remove(0);
    assert_eq!(circle.component, "callout.circle");
    assert_eq!((circle.start, circle.end), (1.0, 4.0));
    assert_eq!((circle.placement.x, circle.placement.y), (70.0, 50.0));
    assert!((circle.placement.width - 28.0).abs() < 1e-9);

    let arrow = json!({"what": "the lake", "time": 5, "callout": "arrow", "settings": {"color": "#00ff00"}});
    s.run("point_out", arrow);
    let arrow = graphics(&s).into_iter().find(|o| o.start == 5.0).unwrap();
    assert_eq!(arrow.properties["direction"], "right");
    assert_eq!(arrow.properties["color"], "#00ff00");
    assert_eq!(arrow.end, 6.0, "the video does not get longer");
    assert!(arrow.placement.x < 60.0);

    let problem = s.fails("point_out", json!({"what": "a boat", "time": 5}));
    has(&problem, "Only snow.");
    assert_eq!(graphics(&s).len(), 2);
}

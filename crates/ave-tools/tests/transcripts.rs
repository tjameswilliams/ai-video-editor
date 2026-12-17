//! Has a pretend service write down what is said, and makes captions of it.

mod common;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

use ave_ai::Protocol;
use ave_core::model::Overlay;
use ave_tools::{LISTENING, Listening, MEANING, MODELS, Meaning, is_stale};
use common::{Setup, setup};
use fake_ai::{Reply, Server};
use serde_json::{Value, json};

/// Two sentences, around the silence in the video.
fn said() -> Value {
    json!({
        "language": "english",
        "segments": [
            {"start": 0.0, "end": 2.0, "text": "Ask Klaude, who knows.", "speaker": "A"},
            {"start": 4.0, "end": 6.0, "text": "It costs nothing.", "speaker": "B"},
        ],
        "words": [
            {"word": "Ask", "start": 0.0, "end": 0.5},
            {"word": "Klaude", "start": 0.5, "end": 1.0},
            {"word": "who", "start": 1.0, "end": 1.5},
            {"word": "knows", "start": 1.5, "end": 2.0},
            {"word": "It", "start": 4.0, "end": 4.5},
            {"word": "costs", "start": 4.5, "end": 5.0},
            {"word": "nothing", "start": 5.0, "end": 6.0},
        ],
    })
}

/// A project with the video on the timeline, and a service.
fn with_service(replies: Vec<Reply>) -> (Setup, Server) {
    let mut s = setup();
    let server = Server::new(replies);
    let settings = Listening {
        address: server.model(Protocol::Auto).address,
        ..Listening::default()
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(LISTENING, &settings).unwrap();
    drop(library);
    s.run("add_clip", json!({"media": "talk.mp4"}));
    (s, server)
}

impl Setup {
    fn are_captions_stale(&self) -> bool {
        let timeline = self.timeline();
        let files = timeline.tracks.iter().flat_map(|t| t.spoken_files());
        let captions = self.captions();
        let library = self.here.library.lock().unwrap();
        is_stale(&timeline, &captions, &library.transcripts(files).unwrap())
    }

    fn captions(&self) -> ave_core::model::Overlay {
        let timeline = self.timeline();
        let mut all = timeline.tracks.iter().flat_map(|t| &t.overlays);
        all.next().expect("there are captions").clone()
    }
}

#[test]
fn transcripts_are_made_once_and_follow_the_cuts() {
    let (mut s, server) = with_service(vec![Reply::json(&said())]);
    let nothing = s.fails("read_transcript", json!({}));
    assert!(nothing.contains("not transcribed"), "{nothing}");

    let clip = s.clips(0).remove(0);
    let done = s.run("transcribe", json!({"id": clip}));
    assert!(
        done.contains("2 lines, language english, speakers: Speaker A, Speaker B"),
        "{done}"
    );
    let done = s.run("transcribe", json!({"id": "talk.mp4"}));
    assert!(done.contains("before"), "{done}");
    assert_eq!(server.count(), 1);
    assert_eq!(server.body(0)["model"], json!(["whisper-1"]));

    s.run("remove_silence", json!({"id": clip}));
    let text = s.run("read_transcript", json!({}));
    assert!(
        text.contains("0 to 2 Speaker A: Ask Klaude, who knows."),
        "{text}"
    );
    // 1.8 of the 2 seconds between them are gone.
    assert!(
        text.contains("2.2 to 4.2 Speaker B: It costs nothing."),
        "{text}"
    );
    let file = s.run("read_transcript", json!({"id": "talk.mp4", "start": 3}));
    assert!(
        file.contains("in the file") && file.contains("4 to 6 "),
        "{file}"
    );
    assert!(!file.contains("Ask"), "{file}");
    let words = s.run("read_transcript", json!({"words": true, "end": 1}));
    assert!(words.contains("Klaude, (0.5 to 1)"));
}

#[test]
fn transcripts_are_searched_and_corrected() {
    let (mut s, _server) = with_service(vec![Reply::json(&said())]);
    s.run("transcribe", json!({"id": "talk.mp4"}));
    let found = s.run("search_transcript", json!({"search": "klaude who"}));
    assert!(found.starts_with("0.5 to 1.5 in track"));
    let found = s.run(
        "search_transcript",
        json!({"search": "cost.*ing", "pattern": true}),
    );
    assert!(found.contains("It costs nothing."));
    let nothing = s.run("search_transcript", json!({"search": "money"}));
    assert!(nothing.contains("is not said"));

    let correct = json!({"search": "Klaude", "replace": "Claude"});
    s.run("correct_transcript", correct);
    let rename = json!({"speaker": "speaker a", "name": "Mia"});
    s.run("rename_speaker", rename);
    let text = s.run("read_transcript", json!({}));
    assert!(text.contains("Mia: Ask Claude, who knows."), "{text}");
    let nobody = json!({"speaker": "Tom", "name": "Mia"});
    let nobody = s.fails("rename_speaker", nobody);
    assert!(nobody.contains("There are: Mia, Speaker B"), "{nobody}");
}

#[test]
fn captions_say_what_is_said() {
    let (mut s, _server) = with_service(vec![Reply::json(&said())]);
    let clip = s.clips(0).remove(0);
    s.run("transcribe", json!({"id": clip}));
    let track = s.timeline().tracks[0].id.clone();
    let wish = json!({"id": track, "style": "karaoke", "settings": {"color": "#ff0000"}});
    s.run("add_captions", wish);
    let captions = s.captions();
    assert_eq!((captions.start, captions.end), (0.0, 6.3));
    assert_eq!(captions.properties["color"], "#ff0000");
    let spans = captions.properties["spans"].as_array().unwrap().clone();
    assert_eq!(spans.len(), 2);
    assert_eq!(spans[0]["text"], "Ask Klaude, who knows.");
    assert_eq!(spans[1]["words"][1]["start"], 4.5);

    // Cutting leaves them where they were, until they are updated.
    assert!(!s.are_captions_stale());
    s.run("remove_silence", json!({"id": clip}));
    assert!(s.are_captions_stale());
    s.run("add_captions", json!({"update": captions.id}));
    let captions = s.captions();
    assert!(!s.are_captions_stale());
    assert!((captions.end - 4.5).abs() < 0.01, "{}", captions.end);
    assert_eq!(captions.properties["color"], "#ff0000");
    let details = s.run("get_details", json!({"id": captions.id}));
    assert!(
        details.contains("2 phrases") && !details.contains("Klaude\""),
        "{details}"
    );

    // Both halves of captions that are cut stay right, and keep their times.
    let halves = |s: &Setup| {
        let timeline = s.timeline();
        let mut all = timeline.tracks.iter().flat_map(|t| &t.overlays);
        let mut halves = all.by_ref().cloned().collect::<Vec<_>>();
        halves.sort_by(|a, b| a.start.total_cmp(&b.start));
        halves
    };
    s.run("split_clip", json!({"clip": captions.id, "at": 3}));
    assert!(!s.are_captions_stale());
    let before = halves(&s);
    assert_eq!(before.len(), 2);
    for half in &before {
        s.run("add_captions", json!({"update": half.id}));
    }
    let after = halves(&s);
    for (a, b) in before.iter().zip(&after) {
        assert_eq!((a.start, a.end), (b.start, b.end));
        // What was cut off may go, and what can be seen stays in its place.
        let seen = |half: &Overlay| {
            let spans = half.properties["spans"].as_array().unwrap().clone();
            let words = spans
                .into_iter()
                .flat_map(|s| s["words"].as_array().unwrap().clone());
            let words = words.map(|w| {
                let at = half.origin() + w["start"].as_f64().unwrap();
                (w["text"].as_str().unwrap().to_string(), at)
            });
            let words = words.filter(|(_, at)| half.start <= *at && *at < half.end);
            words.collect::<Vec<_>>()
        };
        let (a, b) = (seen(a), seen(b));
        assert!(!a.is_empty() && a.len() == b.len(), "{a:?} {b:?}");
        for ((word, at), (same, time)) in a.iter().zip(&b) {
            assert!(word == same && (at - time).abs() < 0.01);
        }
    }

    let ids = json!([after[0].id, after[1].id]);
    s.run("delete_items", json!({"ids": ids}));
    s.run("add_captions", json!({"id": track, "start": 2.1}));
    let part = s.captions();
    assert!((part.start - 2.2).abs() < 0.01);
    assert_eq!(part.properties["spans"][0]["start"], 0.0);
    for _ in 0..2 {
        s.run("add_captions", json!({"update": part.id}));
        assert_eq!(s.captions(), part);
    }
}

#[test]
fn the_key_of_the_same_service_is_used() {
    let (mut s, server) = with_service(vec![Reply::error(401, "wrong key")]);
    let model = ave_ai::Model {
        has_key: true,
        ..server.model(Protocol::Auto)
    };
    let mut models = ave_ai::Settings::default();
    let id = models.active().id.clone();
    models
        .update(ave_ai::Model {
            id: id.clone(),
            ..model
        })
        .unwrap();
    s.tools.keys.set(&id, "shared").unwrap();
    s.here
        .library
        .lock()
        .unwrap()
        .set_setting(MODELS, &models)
        .unwrap();
    let failed = s.fails("transcribe", json!({"id": "talk.mp4"}));
    assert!(failed.contains("transcription settings"), "{failed}");
    let headers = server.asked.lock().unwrap()[0].headers.clone();
    assert!(headers.contains("bearer shared"), "{headers}");

    // Without any key there is nothing to ask OpenAI with.
    let mut library = s.here.library.lock().unwrap();
    library
        .set_setting(LISTENING, &Listening::default())
        .unwrap();
    drop(library);
    let failed = s.fails("transcribe", json!({"id": "talk.mp4"}));
    assert!(failed.contains("needs an API key of OpenAI"), "{failed}");
}

/// What each text means, as if there were only two topics.
fn meanings(all: &[[f64; 2]]) -> Reply {
    let data = all.iter().map(|m| json!({"embedding": m}));
    Reply::json(&json!({"data": data.collect::<Vec<_>>()}))
}

#[test]
fn speech_and_files_are_found_by_meaning() {
    let (mut s, server) = with_service(vec![
        Reply::json(&said()),
        // The question, then both passages.
        meanings(&[[0.1, 1.0], [1.0, 0.0], [0.0, 1.0]]),
        // Only another question.
        meanings(&[[1.0, 0.1]]),
    ]);
    s.run("transcribe", json!({"id": "talk.mp4"}));
    let settings = Meaning {
        address: server.model(Protocol::Auto).address,
        ..Meaning::default()
    };
    // Sentences on their own, so that there is more than one passage.
    {
        let mut library = s.here.library.lock().unwrap();
        library.set_setting(MEANING, &settings).unwrap();
        let mut media = library.media(&s.here.project).unwrap();
        media.retain(|m| m.details.name == "talk.mp4");
        let file = media.remove(0).file;
        let mut said = library.transcript(&file).unwrap().unwrap();
        let mut long = said.segments[0].clone();
        long.text = "Ask Klaude, who knows. ".repeat(30);
        said.segments[0] = long;
        library.save_transcript(&file, &said).unwrap();
    }
    let found = s.run("search_transcript", json!({"about": "the price"}));
    let (first, second) = found
        .trim()
        .split_once("\n")
        .unwrap()
        .1
        .split_once('\n')
        .unwrap();
    assert!(first.starts_with("4 to 6 in track"), "{found}");
    assert!(
        first.ends_with("It costs nothing.") && second.contains("knows"),
        "{found}"
    );
    let asked = &server.body(1)["input"];
    assert_eq!(
        (asked[0].as_str(), asked[2].as_str()),
        (Some("the price"), Some("It costs nothing."))
    );

    // What was asked before is not asked again, not even the same question.
    let again = s.run("search_transcript", json!({"about": "the price"}));
    assert_eq!((again, server.count()), (found, 2));
    let other = s.run("search_transcript", json!({"about": "people"}));
    assert!(other.find("knows") < other.find("costs"), "{other}");
    assert_eq!(server.body(2)["input"], json!(["people"]));
    let late = s.run("search_transcript", json!({"about": "people", "start": 3}));
    assert!(!late.contains("knows") && late.contains("costs"), "{late}");

    let both = s.fails(
        "search_transcript",
        json!({"about": "people", "search": "people"}),
    );
    assert!(both.contains("either"), "{both}");
}

#[test]
fn files_are_found_by_meaning() {
    let mut s = setup();
    let server = Server::new(vec![meanings(&[[1.0, 0.0], [0.5, 0.5]])]);
    let no_key = s.fails("list_media", json!({"about": "someone speaking"}));
    assert!(no_key.contains("API key of OpenAI"), "{no_key}");
    let settings = Meaning {
        address: server.model(Protocol::Auto).address,
        ..Meaning::default()
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(MEANING, &settings).unwrap();
    drop(library);
    let change = json!({"media": "talk.mp4", "description": "A talk", "tags": ["stage"]});
    s.run("change_media", change);
    let found = s.run(
        "list_media",
        json!({"about": "someone speaking", "kind": "video"}),
    );
    assert!(found.contains("talk.mp4"), "{found}");
    assert_eq!(
        server.body(0)["input"],
        json!(["someone speaking", "talk.mp4\nA talk\nstage"])
    );
}

//! Tasks are handed over to a pretend model.

mod common;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

use std::sync::{Arc, Mutex};

use ave_ai::{Access, Cancel, Protocol, Tools};
use ave_core::model::TrackKind;
use ave_tools::{Change, Crew, ExportWish, HelperStep, Host, Plan};
use common::{Here, Setup, has, setup};
use fake_ai::{Reply, Server};
use serde_json::{Value, json};

fn with_crew(replies: Vec<Reply>) -> (Setup, Server) {
    let server = Server::new(replies);
    let mut s = setup();
    s.tools.crew = Some(Crew {
        model: Access {
            model: server.model(Protocol::Chat),
            key: String::new(),
        },
        eyes: None,
        is_blind: false,
        lessons: Arc::default(),
    });
    (s, server)
}

fn uses(tool: &str, input: Value) -> Reply {
    Reply::chat("", &[(tool, input)])
}

fn says(text: &str) -> Reply {
    Reply::chat(text, &[])
}

/// Notes what people would see, and can stop the work at the first step.
struct Watching {
    here: Here,
    seen: Arc<Mutex<Vec<HelperStep>>>,
    stops: Option<Cancel>,
}

impl Host for Watching {
    fn library(&self, work: Box<dyn FnOnce(&mut ave_store::Library) + Send>) {
        self.here.library(work);
    }

    fn edit(&self, project: &str, change: Change) -> Result<(), String> {
        self.here.edit(project, change)
    }

    fn show_plan(&self, _: &Plan) {}

    fn show_help(&self, step: HelperStep) {
        self.seen.lock().unwrap().push(step);
        if let Some(cancel) = &self.stops {
            cancel.cancel();
        }
    }

    fn export(&self, _: &str, _: ExportWish) -> Result<std::path::PathBuf, String> {
        Err("not here".into())
    }
}

#[test]
fn helpers_do_a_task_with_few_tools() {
    let (mut s, server) = with_crew(vec![
        uses("save_frame", json!({"of": "talk.mp4@1", "name": "First"})),
        uses("delete_items", json!({"ids": ["a"]})),
        says("I saved the frame."),
    ]);
    let seen = Arc::default();
    s.tools.host = Box::new(Watching {
        here: s.here.clone(),
        seen: Arc::clone(&seen),
        stops: None,
    });
    let told = s.run("delegate_making", json!({"task": "A still of the talk"}));
    has(&told, "I saved the frame.");
    has(&told, "(It used save_frame.)");
    has(&told, "New files:\n");
    has(&told, "\"First\"");
    let asked = server.body(0);
    let tools = asked["tools"].to_string();
    has(&tools, "\"generate\"");
    for other in ["delete_items", "delegate_making", "update_plan"] {
        assert!(!tools.contains(&format!("\"{other}\"")), "{other}");
    }
    let asked = asked["messages"].to_string();
    for part in [
        "A still of the talk",
        "talk.mp4",
        "The workflows:",
        "making new media",
    ] {
        has(&asked, part);
    }
    has(&server.body(2).to_string(), "There is no tool delete_items");
    let seen = seen.lock().unwrap();
    assert!(matches!(&seen[0], HelperStep::Started { tool, .. } if tool == "save_frame"));
    assert_eq!(seen[1..], [HelperStep::Ended { failed: false }]);
}

#[test]
fn the_next_helper_knows_what_went_wrong() {
    let (mut s, server) = with_crew(vec![
        uses("read_workflow", json!({"workflow": "Wan"})),
        says("There is no such workflow."),
        says("I did not try again."),
    ]);
    let told = s.run("delegate_making", json!({"task": "A fox"}));
    has(&told, "did not work until the end");
    has(&told, "read_workflow: There is no workflow Wan");
    s.run("delegate_making", json!({"task": "A hare"}));
    let asked = server.body(2).to_string();
    has(&asked, "What went wrong for helpers before you");
    has(&asked, "It never worked");
    // Others do not use that tool.
    s.run("delegate_looking", json!({"task": "Find a hare"}));
    assert!(!server.body(3).to_string().contains("What went wrong"));
}

#[test]
fn a_helper_can_be_stopped_by_itself() {
    let (mut s, _server) = with_crew(vec![uses("get_timeline", json!({}))]);
    let cancel = Cancel::default().part();
    s.tools.host = Box::new(Watching {
        here: s.here.clone(),
        seen: Arc::default(),
        stops: Some(cancel.clone()),
    });
    let told = s
        .tools
        .run("delegate_looking", json!({"task": "Look"}), &cancel);
    has(&told.unwrap_err(), "People stopped the helper.");

    s.tools.crew = None;
    let told = s.fails("delegate_looking", json!({"task": "Look"}));
    has(&told, "Do it yourself");
}

#[test]
fn clips_to_review_get_a_track_of_their_own() {
    let (mut s, server) = with_crew(vec![
        uses(
            "add_clip",
            json!({"media": "talk.mp4", "track": "Clips to review"}),
        ),
        uses(
            "add_marker",
            json!({"time": 0, "name": "Ann: \"Hello\" (example.com)"}),
        ),
        says("One clip."),
        says("Nothing was found."),
    ]);
    let wish = json!({"who": "Ann", "moment": "She says hello", "most": 9, "notes": "In 2019"});
    let told = s.run("delegate_clip_search", wish.clone());
    has(&told, "One clip.");
    has(&told, "On the timeline:\n");
    let asked = server.body(0).to_string();
    for part in ["She says hello", "At most 5", "In 2019", "Clips to review"] {
        has(&asked, part);
    }
    let timeline = s.timeline();
    let track = &timeline.tracks[0];
    assert_eq!(
        (track.name.as_str(), track.kind),
        ("Clips to review", TrackKind::Video)
    );
    assert_eq!((track.clips.len(), timeline.markers.len()), (1, 1));

    // Without a clip, no track is left.
    let id = track.id.clone();
    s.run("delete_track", json!({"track": id}));
    let told = s.run("delegate_clip_search", wish);
    has(&told, "Nothing was found.");
    assert!(s.timeline().tracks.is_empty());
}

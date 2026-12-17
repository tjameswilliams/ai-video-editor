//! Has a prepared service write graphics.

mod common;

use ave_ai::{Access, Cancel, Doing, Error, Job, Protocol, WriteError, write_graphic};
use ave_graphics::Properties;
use common::{Reply, Server};
use serde_json::{Value, json};

const GOOD: &str = r##"const SETTINGS = [
    #{ key: "title", label: "Title", type: "text", value: "Hello" },
    #{ key: "color", label: "Color", type: "color", value: "#ff0000" },
];
fn render(ctx) {
    text(ctx.settings.title, #{ color: ctx.settings.color, font_size: 80 })
}"##;

fn job(request: &str) -> Job {
    Job {
        request: request.into(),
        current: None,
        seconds: 4.0,
        size: (1920.0, 1080.0),
        style: String::new(),
    }
}

fn submit(source: &str) -> Reply {
    Reply::chat(
        "",
        &[(
            "submit_graphic",
            json!({"name": "Big hello", "source": source}),
        )],
    )
}

fn patch(search: &str, replace: &str) -> (&'static str, Value) {
    (
        "patch_graphic",
        json!({"search": search, "replace": replace}),
    )
}

struct Run {
    result: Result<Properties, WriteError>,
    stages: Vec<(u32, Doing)>,
    /// What the model was told, each time.
    told: Vec<String>,
}

fn run(job: &Job, replies: Vec<Reply>, reviews: Vec<Reply>) -> Run {
    let access = |server: &Server| Access {
        model: server.model(Protocol::Chat),
        key: "".into(),
    };
    let server = Server::new(replies);
    let reviewer = (!reviews.is_empty()).then(|| Server::new(reviews));
    let reviewer = reviewer.as_ref().map(access);
    let mut stages = Vec::new();
    let result = write_graphic(
        job,
        &access(&server),
        reviewer.as_ref(),
        &Cancel::default(),
        &mut |s| stages.push((s.attempt, s.doing)),
    );
    let told = |i| {
        server.body(i)["messages"][1]["content"]
            .as_str()
            .unwrap()
            .to_string()
    };
    Run {
        result,
        stages,
        told: (0..server.count()).map(told).collect(),
    }
}

#[test]
fn a_new_graphic() {
    let run = run(&job("A big hello"), vec![submit(GOOD)], vec![]);
    let properties = run.result.unwrap();
    assert_eq!(properties["$script"], GOOD);
    assert_eq!(properties["$name"], "Big hello");
    assert_eq!(properties["$request"], "A big hello");
    assert_eq!(properties["title"], "Hello");
    assert!(run.told[0].contains("A big hello"));
    assert!(run.told[0].contains("4.0 seconds, 1920 by 1080"));
    assert!(matches!(
        run.stages[..],
        [
            (1, Doing::Thinking),
            (1, Doing::Writing(_)),
            (1, Doing::Trying)
        ]
    ));
}

#[test]
fn style_guides_are_followed() {
    let job = Job {
        style: "Use #ff6600".into(),
        ..job("A big hello")
    };
    let run = run(&job, vec![submit(GOOD)], vec![]);
    let told = &run.told[0];
    assert!(told.contains("# Style guides to follow\n\nUse #ff6600\n\n# What to make"));
}

#[test]
fn mistakes_are_repaired() {
    let bad = GOOD.replace("font_size", "font_siz");
    let replies = vec![
        submit(&bad),
        // Not exact, so nothing changes.
        Reply::chat("", &[patch("80", "90"), patch("nothing like it", "")]),
        Reply::chat("", &[patch("font_siz", "font_size"), patch(": 80", ": 90")]),
    ];
    let run = run(&job("Hello"), replies, vec![]);
    let source = run.result.unwrap()["$script"].as_str().unwrap().to_string();
    assert_eq!(source, GOOD.replace("80", "90"));
    assert!(
        run.told[1].contains("Line 6") && run.told[1].contains("font_size"),
        "{}",
        run.told[1]
    );
    assert!(run.told[1].contains(&bad));
    assert!(run.told[2].contains("is there 0 times") && run.told[2].contains(&bad));
    assert_eq!(run.stages.last(), Some(&(3, Doing::Trying)));
}

#[test]
fn it_gives_up_in_the_end() {
    let run = run(
        &job("Hello"),
        vec![Reply::chat("I would rather not", &[])],
        vec![],
    );
    let error = run.result.unwrap_err();
    assert!(
        matches!(&error, WriteError::GaveUp(p) if p.contains("no script")),
        "{error}"
    );
    assert_eq!(run.told.len(), 4);
}

#[test]
fn failing_services_are_not_asked_again() {
    let run = run(
        &job("Hello"),
        vec![Reply::error(404, "no such model")],
        vec![],
    );
    let error = Error::Failed {
        status: 404,
        message: "no such model".into(),
    };
    assert_eq!(run.result, Err(WriteError::Ask(error)));
    assert_eq!(run.told.len(), 1);
}

#[test]
fn a_reviewer_can_ask_for_one_change() {
    let critique = || Reply::chat(r#"{"looks_good": false, "critique": "Too small"}"#, &[]);
    let larger = || Reply::chat("", &[patch(": 80", ": 120")]);
    let changed = run(
        &job("Hello"),
        vec![submit(GOOD), larger()],
        vec![critique()],
    );
    assert!(changed.told[1].contains("Too small"));
    assert!(changed.stages.contains(&(1, Doing::Looking)));
    assert!(!changed.stages.contains(&(2, Doing::Looking)));
    assert!(
        changed.result.unwrap()["$script"]
            .as_str()
            .unwrap()
            .contains("120")
    );

    // What works is kept if it cannot be made better.
    let worse = || Reply::chat("", &[patch("fn render", "fn rendr")]);
    let replies = vec![submit(GOOD), worse(), worse(), worse()];
    let kept = run(&job("Hello"), replies, vec![critique()]);
    assert_eq!(kept.result.unwrap()["$script"], GOOD);
    let broken = vec![submit(GOOD), Reply::error(400, "no")];
    let kept = run(&job("Hello"), broken, vec![critique()]);
    assert_eq!(kept.result.unwrap()["$script"], GOOD);

    let blind = Reply::error(400, "this model does not support images");
    let fine = run(&job("Hello"), vec![submit(GOOD)], vec![blind]);
    assert_eq!(fine.told.len(), 1);
    assert!(fine.result.is_ok());
}

#[test]
fn the_reviewer_sees_the_result() {
    let writer = Server::new(vec![submit(GOOD)]);
    let reviewer = Server::new(vec![Reply::chat(r#"{"looks_good": true}"#, &[])]);
    let access = |server: &Server| Access {
        model: server.model(Protocol::Chat),
        key: "".into(),
    };
    let done = write_graphic(
        &job("A big hello"),
        &access(&writer),
        Some(&access(&reviewer)),
        &Cancel::default(),
        &mut |_| {},
    );
    assert!(done.is_ok());
    let body = reviewer.body(0);
    let parts = body["messages"][1]["content"].as_array().unwrap().clone();
    assert!(parts[0]["text"].as_str().unwrap().contains("A big hello"));
    assert_eq!(parts.len(), 4);
    for part in &parts[1..] {
        let url = part["image_url"]["url"].as_str().unwrap();
        assert!(url.starts_with("data:image/jpeg;base64,/9j/"));
    }
}

#[test]
fn changes_keep_what_people_chose() {
    let current = json!({
        "$script": GOOD, "$name": "Big hello", "$request": "A big hello",
        "title": "Welcome", "color": "#00ff00",
    });
    let mut job = job("Make it blue");
    job.current = current.as_object().cloned();
    let blue = Reply::chat("", &[patch("#ff0000", "#0000ff")]);
    let run = run(&job, vec![blue], vec![]);
    let told = &run.told[0];
    assert!(told.contains("A big hello") && told.contains("Make it blue"));
    assert!(told.contains(GOOD) && told.contains(r##""title":"Welcome""##));
    let properties = run.result.unwrap();
    assert_eq!(properties["title"], "Welcome");
    assert_eq!(properties["color"], "#0000ff");
    assert_eq!(properties["$name"], "Big hello");
    assert_eq!(properties["$request"], "A big hello\nMake it blue");
}

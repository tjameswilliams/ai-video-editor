//! Workflows are set up and used, with a server that acts like ComfyUI.

use ave_connect::pretend::Server;
use ave_connect::{Kind, Workflow};
use serde_json::json;

use super::*;
use crate::maker::{Maker, State as JobState, Study};

fn graph() -> String {
    json!({
        "1": {"class_type": "LoadImage", "_meta": {"title": "Start image"}, "inputs": {"image": "example.png"}},
        "2": {"class_type": "CLIPTextEncode", "_meta": {"title": "Prompt"}, "inputs": {"text": "a dog", "clip": ["7", 0]}},
        "3": {"class_type": "WanImageToVideo", "inputs": {"positive": ["2", 0], "negative": ["2", 0], "start_image": ["1", 0], "width": 32, "height": 16, "length": 21}},
        "4": {"class_type": "KSampler", "inputs": {"seed": 5, "model": ["7", 0], "latent_image": ["3", 0]}},
        "5": {"class_type": "CreateVideo", "inputs": {"images": ["4", 0], "fps": 10}},
        "7": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "a.safetensors"}},
        "9": {"class_type": "SaveVideo", "inputs": {"video": ["5", 0]}},
    })
    .to_string()
}

impl Test {
    fn maker(&self, cx: &mut VisualTestContext) -> Entity<Maker> {
        self.window.read_with(cx, |w, _| w.maker.clone())
    }

    /// Waits until nothing is being made. Returns what is left to read.
    fn made(&self, cx: &mut VisualTestContext) -> Vec<JobState> {
        let maker = self.maker(cx);
        for _ in 0..1000 {
            cx.run_until_parked();
            if !maker.read_with(cx, |m, _| m.is_working()) {
                return maker
                    .read_with(cx, |m, _| m.jobs.iter().map(|j| j.state.clone()).collect());
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("it was never made");
    }

    /// Adds a workflow in the settings.
    fn set_up(&self, server: &Server, cx: &mut VisualTestContext) -> Workflow {
        let file = self.folder.path().join("Animate.json");
        std::fs::write(&file, graph()).unwrap();
        cx.dispatch_action(crate::ShowComfySettings);
        cx.run_until_parked();
        self.enter("comfy-address", &server.address, "tab", cx);
        let form = self.window.read_with(cx, |w, _| w.comfy_form().unwrap());
        cx.update(|window, cx| form.update(cx, |f, cx| f.add(vec![file], window, cx)));
        cx.run_until_parked();
        self.click("save-comfy", cx);
        let maker = self.maker(cx);
        maker.read_with(cx, |m, _| m.workflows[0].clone())
    }
}

#[gpui_kit::test]
fn things_are_made_and_made_again(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let other = std::fs::read(video(test.folder.path(), "new.mp4", 45)).unwrap();
    let server = Server::new(&[("made.mp4", &other)]);
    let workflow = test.set_up(&server, cx);
    assert_eq!(workflow.name, "Animate");
    assert_eq!(workflow.kind, Kind::PictureToVideo);

    // It says what is missing, and goes on once that is there.
    cx.simulate_keystrokes("cmd-g");
    cx.run_until_parked();
    cx.simulate_input("A fox in snow");
    test.click("start-make", cx);
    assert!(server.state().runs.is_empty());
    let clip = test.media(cx)[0].details.name.clone();
    test.enter("make-picture", &clip, "tab", cx);
    test.click("start-make", cx);
    assert_eq!(test.made(cx), []);
    let media = test.media(cx);
    assert_eq!(
        (media.len(), media[0].details.name.as_str()),
        (2, "A fox in snow")
    );
    let ran = server.state().runs[0].clone();
    assert_eq!(ran["2"]["inputs"]["text"], "A fox in snow");

    // Once more, in place of the one on the timeline.
    let made = media[0].clone();
    test.session.update(cx, |s, cx| s.place(&made.id, cx));
    cx.run_until_parked();
    let before = test.timeline(cx);
    let longer = video(test.folder.path(), "longer.mp4", 60);
    server.state().makes[0].1 = std::fs::read(longer).unwrap();
    let again: &'static str = format!("again-{}", made.id).leak();
    test.click(again, cx);
    cx.simulate_input(" at night");
    test.click("start-make", cx);
    assert_eq!(test.made(cx), []);
    let ran = server.state().runs[1].clone();
    let prompt = ran["2"]["inputs"]["text"].as_str().unwrap().to_string();
    assert!(
        prompt.contains("A fox in snow") && prompt.contains("at night"),
        "{prompt}"
    );
    let after = test.timeline(cx);
    let last = |t: &Timeline| t.tracks[0].clips.last().unwrap().clone();
    assert_ne!(last(&before).file, last(&after).file);
    assert_eq!(last(&after).file, test.media(cx)[0].file);
    assert!((last(&after).duration() - 2.0).abs() < 0.1);
    assert_eq!(test.undo(cx).unwrap(), "Replace A fox in snow");
}

#[gpui_kit::test]
fn what_goes_wrong_stays_to_read(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let server = Server::new(&[]);
    server.state().fails = Some("Out of memory".into());
    test.set_up(&server, cx);
    cx.simulate_keystrokes("cmd-g");
    cx.run_until_parked();
    cx.simulate_input("A fox");
    let clip = test.media(cx)[0].details.name.clone();
    test.enter("make-picture", &clip, "tab", cx);
    test.click("start-make", cx);
    let left = test.made(cx);
    assert!(
        matches!(&left[..], [JobState::Failed(why)] if why.contains("Out of memory")),
        "{left:?}"
    );
    test.click("stop-job-1", cx);
    assert_eq!(test.made(cx), []);

    // Stopping leaves nothing behind.
    server.state().fails = None;
    server.state().takes = std::time::Duration::from_secs(60);
    cx.simulate_keystrokes("cmd-g");
    cx.run_until_parked();
    cx.simulate_input("A fox");
    test.enter("make-picture", &clip, "tab", cx);
    test.click("start-make", cx);
    for _ in 0..500 {
        cx.run_until_parked();
        if server.state().runs.len() == 2 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    test.click("stop-job-2", cx);
    assert_eq!(test.made(cx), []);
    assert_eq!(test.media(cx).len(), 1);
}

#[gpui_kit::test]
fn the_ai_helps_to_set_up_a_workflow(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let comfy = Server::new(&[]);
    let ai = fake_ai::Server::new(vec![
        fake_ai::Reply::chat(
            "",
            &[(
                "set_input",
                json!({"key": "motion", "label": "Motion", "role": "other", "takes": "number", "sets": ["3.strength"]}),
            )],
        ),
        fake_ai::Reply::chat("Is the picture always needed?", &[]),
        fake_ai::Reply::chat("", &[("remove_input", json!({"key": "motion"}))]),
        fake_ai::Reply::chat("It is gone.", &[]),
    ]);
    test.use_ai(&ai, cx);
    test.set_up(&comfy, cx);
    cx.dispatch_action(crate::ShowComfySettings);
    cx.run_until_parked();
    let form = test.window.read_with(cx, |w, _| w.comfy_form().unwrap());
    let helped = |cx: &mut VisualTestContext| {
        for _ in 0..500 {
            cx.run_until_parked();
            let (is_busy, said) = form.read_with(cx, |f, _| f.help_now());
            if !is_busy {
                return said;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the AI never ended");
    };
    let keys = |cx: &mut VisualTestContext| -> Vec<String> {
        test.click("save-comfy", cx);
        let saved = test.maker(cx).read_with(cx, |m, _| m.workflows[0].clone());
        saved.fields.into_iter().map(|f| f.key).collect()
    };
    test.click("ask-help", cx);
    assert_eq!(helped(cx).unwrap(), "Is the picture always needed?");
    let asked = ai.body(0).to_string();
    assert!(asked.contains("Set up this workflow") && asked.contains("WanImageToVideo"));
    test.click("ask-help", cx);
    assert_eq!(helped(cx).unwrap(), "It is gone.");
    // The whole talk goes on.
    assert!(
        ai.body(2)
            .to_string()
            .contains("Is the picture always needed?")
    );
    let left = keys(cx);
    assert!(
        !left.is_empty() && !left.contains(&"motion".into()),
        "{left:?}"
    );
}

#[gpui_kit::test]
fn the_ai_finds_out_how_to_write_prompts(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let comfy = Server::new(&[]);
    let guide = "## What this is\nA model for short videos of foxes. ".repeat(6);
    let save = json!({"when": "For foxes.", "guide": guide, "sources": ["https://www.example.com/fox/guide"]});
    let ai = fake_ai::Server::new(vec![
        fake_ai::Reply::chat("", &[("save_guide", save)]),
        fake_ai::Reply::chat("I know nothing.", &[]),
    ]);
    test.use_ai(&ai, cx);
    test.set_up(&comfy, cx);
    let maker = test.maker(cx);
    let studied = |cx: &mut VisualTestContext| {
        let id = maker.read_with(cx, |m, _| m.workflows[0].id.clone());
        for _ in 0..500 {
            cx.run_until_parked();
            let now = maker.read_with(cx, |m, _| match m.study_of(&id) {
                Some(Study::Working { .. }) => None,
                Some(Study::Failed(problem)) => Some(Err(problem.clone())),
                None => Some(Ok(m.workflows[0].clone())),
            });
            if let Some(now) = now {
                return now;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the AI never ended");
    };
    let open = |cx: &mut VisualTestContext| {
        cx.dispatch_action(crate::ShowComfySettings);
        cx.run_until_parked();
    };
    // It goes on when the form is closed, and is saved.
    open(cx);
    test.click("study-workflow", cx);
    test.click("cancel-comfy", cx);
    let workflow = studied(cx).unwrap();
    assert_eq!(workflow.about, "For foxes.");
    assert_eq!(workflow.guide, guide.trim());
    assert_eq!(workflow.sources.len(), 1);
    open(cx);
    assert!(
        test.has_row("example.com", cx),
        "it tells where that is from"
    );

    // What went wrong is told, and nothing changes.
    test.click("study-workflow", cx);
    assert!(studied(cx).unwrap_err().contains("wrote no guide"));
    test.click("save-comfy", cx);
    let saved = maker.read_with(cx, |m, _| m.workflows[0].clone());
    assert_eq!(saved, workflow);
}

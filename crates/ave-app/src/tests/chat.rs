//! The chat: a prepared AI service edits the project with tools.

use ave_ai::Entry;
use serde_json::{Value, json};

use super::fake_ai::{Reply, Server};
use super::*;
use crate::chats::{Chat, Chats};

impl Test {
    fn chats(&self, cx: &mut VisualTestContext) -> Entity<Chats> {
        self.window
            .read_with(cx, |w, cx| w.projects.read(cx).chats.clone())
    }

    fn chat<T>(&self, read: impl FnOnce(&Chat) -> T, cx: &mut VisualTestContext) -> T {
        let chats = self.chats(cx);
        chats.read_with(cx, |c, cx| read(c.current(cx).unwrap()))
    }

    /// Opens the chat and asks something.
    pub fn ask(&self, text: &str, cx: &mut VisualTestContext) {
        if cx.update(|window, _| window.try_find("chat-input").is_none()) {
            cx.simulate_keystrokes("cmd-l");
            cx.run_until_parked();
        }
        self.enter("chat-input", text, "enter", cx);
    }

    fn until(&self, what: &str, is_so: impl Fn(&Chat) -> bool, cx: &mut VisualTestContext) {
        for _ in 0..1000 {
            cx.run_until_parked();
            if self.chat(&is_so, cx) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("never {what}: {:?}", self.chat(|c| c.problem.clone(), cx));
    }

    pub fn answered(&self, cx: &mut VisualTestContext) {
        self.until("done", |c| c.run.is_none(), cx);
    }

    fn clip_id(&self, index: usize, cx: &mut VisualTestContext) -> String {
        self.timeline(cx).tracks[0].clips[index].id[..8].to_string()
    }

    /// What the AI said last.
    fn said(&self, cx: &mut VisualTestContext) -> String {
        let last = |c: &Chat| match c.log.last() {
            Some(Entry::Answered(answer)) => answer.text.clone(),
            other => panic!("{other:?}"),
        };
        self.chat(last, cx)
    }
}

fn silent() -> Reply {
    Reply {
        hangs: true,
        ..Reply::events(&[json!({"choices": [{"delta": {"content": "Well"}}]})])
    }
}

#[gpui_kit::test]
fn the_ai_edits_in_one_step_to_undo(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let clip = test.clip_id(0, cx);
    let server = Server::new(vec![
        Reply::chat(
            "I cut it.",
            &[
                ("split_clip", json!({"clip": clip, "at": 1})),
                ("change_clip", json!({"clip": clip, "volume": 0.5})),
            ],
        ),
        Reply::chat("Done: the first second is **quieter**.", &[]),
    ]);
    test.use_ai(&server, cx);
    let before = test.timeline(cx);
    test.ask("Cut this at 1 second and make the start quieter", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "Done: the first second is **quieter**.");
    let clips = test.timeline(cx).tracks[0].clips.clone();
    assert_eq!((clips.len(), clips[0].volume), (2, 0.5));
    assert_eq!(test.undo(cx).as_deref(), Some("AI changes"));
    assert_eq!(test.problem(cx), None);

    // It knew the project, and what its tools did.
    let asked = server.body(0).to_string();
    for words in ["Film", "Selected:", "Cut this at 1 second", &clip] {
        assert!(asked.contains(words), "{words}: {asked}");
    }
    let told = server.body(1)["messages"].to_string();
    assert!(told.contains("New: Clip"), "{told}");

    test.session.update(cx, |s, cx| s.undo(cx));
    assert_eq!(test.timeline(cx), before);

    // It is all still there the next time.
    let log = test.chat(|c| c.log.clone(), cx);
    let saved: Vec<Entry> = test.session.update(cx, |s, _| {
        let id = s.open.as_ref().unwrap().id.clone();
        s.library().chat(&id).unwrap()
    });
    assert_eq!(saved, log);
}

#[gpui_kit::test]
fn the_ai_works_on_while_another_project_is_open(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let clip = test.clip_id(0, cx);
    let slow = json!({"clip": clip, "at": 1});
    let server = Server::new(vec![
        Reply::chat("", &[("split_clip", slow)]),
        Reply::chat("Cut.", &[]),
    ]);
    test.use_ai(&server, cx);
    let film = test.chats(cx).read_with(cx, |c, cx| c.open_id(cx)).unwrap();
    test.ask("Cut", cx);
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    let chats = test.chats(cx);
    for _ in 0..1000 {
        cx.run_until_parked();
        if !chats.read_with(cx, |c, _| c.is_working(&film)) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(test.timeline(cx).tracks.is_empty());
    assert!(test.chat(|c| c.log.is_empty(), cx), "a chat of its own");
    test.session.update(cx, |s, cx| s.open_project(&film, cx));
    cx.run_until_parked();
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 2);
    assert_eq!(test.said(cx), "Cut.");
}

#[gpui_kit::test]
fn questions_wait_their_turn_and_work_can_be_stopped(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![
        silent(),
        Reply::chat("One.", &[]),
        Reply::chat("Two.", &[]),
    ]);
    test.use_ai(&server, cx);
    test.ask("First", cx);
    test.ask("Second", cx);
    test.ask("Third", cx);
    let queue = |cx: &mut _| -> Vec<String> {
        test.chat(|c| c.queue.iter().map(|p| p.text.clone()).collect(), cx)
    };
    assert_eq!(queue(cx), ["Second", "Third"]);
    while server.count() == 0 {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    test.until(
        "writing",
        |c| matches!(&c.run, Some(r) if matches!(&r.doing, crate::chats::Doing::Writing { .. })),
        cx,
    );
    test.click("stop-chat", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "Well", "what was written stays");
    assert_eq!(test.chat(|c| c.problem.clone(), cx), None);
    assert_eq!(queue(cx), ["Second", "Third"], "they wait");

    // The second is taken away. The third starts by hand.
    test.click("unqueue-0", cx);
    test.click("send-queued-0", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "One.");
    let asked = server.body(1)["messages"].to_string();
    assert!(asked.contains("Third") && !asked.contains("Second"));
    assert!(queue(cx).is_empty());
}

#[gpui_kit::test]
fn failures_are_explained_and_can_be_tried_again(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![
        Reply::error(404, "No such model"),
        Reply::chat("Hello!", &[]),
    ]);
    test.use_ai(&server, cx);
    test.ask("Hi", cx);
    test.answered(cx);
    let problem = test.chat(|c| c.problem.clone(), cx).unwrap();
    assert!(problem.contains("No such model"), "{problem}");
    test.click("chat-go-on", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "Hello!");
    assert_eq!(test.chat(|c| c.problem.clone(), cx), None);
    let questions = server.body(1)["messages"].to_string();
    assert_eq!(questions.matches("Hi\"").count(), 1, "{questions}");
}

#[gpui_kit::test]
fn plans_wait_until_people_agree(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let clip = test.clip_id(0, cx);
    let plan = |agreed: bool, first: &str, second: &str| -> (&'static str, Value) {
        let steps = json!([{"text": "Cut", "state": first}, {"text": "Mute", "state": second}]);
        (
            "update_plan",
            json!({"title": "Shorten", "agreed": agreed, "steps": steps}),
        )
    };
    let server = Server::new(vec![
        Reply::chat("", &[plan(false, "waiting", "waiting")]),
        Reply::chat("Is this right?", &[]),
        Reply::chat(
            "",
            &[
                ("split_clip", json!({"clip": clip, "at": 1})),
                plan(true, "done", "waiting"),
            ],
        ),
        // It stops too early, so it is told to go on.
        Reply::chat("The first step is done.", &[]),
        Reply::chat("", &[plan(true, "done", "done")]),
        Reply::chat("All done.", &[]),
    ]);
    test.use_ai(&server, cx);
    test.ask("Shorten it", cx);
    test.answered(cx);
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 1);
    assert!(test.chat(|c| c.saved.plan.as_ref().is_some_and(|p| !p.is_agreed), cx));
    test.click("agree-plan", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "All done.");
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 2);
    assert_eq!(
        test.chat(|c| c.saved.plan.clone(), cx),
        None,
        "nothing left to show"
    );
    let reminded = server.body(4)["messages"].to_string();
    assert!(reminded.contains("The plan is not finished"), "{reminded}");
}

#[gpui_kit::test]
fn pictures_and_files_go_along(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![Reply::chat("Nice.", &[])]);
    test.use_ai(&server, cx);
    let folder = test.folder.path();
    image::RgbImage::from_pixel(8, 8, image::Rgb([9, 9, 9]))
        .save(folder.join("look.png"))
        .unwrap();
    std::fs::write(folder.join("script.txt"), "Welcome to the show").unwrap();
    let video = video(folder, "film.mp4", 10);
    cx.simulate_keystrokes("cmd-l");
    cx.run_until_parked();

    // Dropped on the chat, not on the timeline.
    let size = cx.update(|window, _| window.viewport_size());
    let position = point(size.width - px(100.0), px(300.0));
    let files = [folder.join("look.png"), folder.join("script.txt"), video];
    let paths = ExternalPaths(files.into_iter().collect());
    cx.simulate_event(FileDropEvent::Entered { position, paths });
    cx.simulate_event(FileDropEvent::Submit { position });
    cx.run_until_parked();
    assert!(test.timeline(cx).tracks.is_empty());
    test.ask("Use these", cx);
    test.answered(cx);
    let asked = server.body(0)["messages"].to_string();
    assert!(asked.contains("Welcome to the show"), "{asked}");
    assert!(asked.contains("data:image/jpeg;base64,"), "{asked}");
    assert!(!asked.contains("film.mp4"), "videos cannot go along");
}

#[gpui_kit::test]
fn files_dropped_after_a_key_press_arrive(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let video = video(test.folder.path(), "film.mp4", 10);
    cx.simulate_keystrokes("a");
    test.drop_files(&[&video], cx);
    assert_eq!(test.timeline(cx).tracks.len(), 1);
}

#[gpui_kit::test]
fn tools_are_switched_off_for_one_project(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![Reply::chat("Hello.", &[])]);
    test.use_ai(&server, cx);
    let chats = test.chats(cx);
    chats.update(cx, |c, cx| {
        c.change_saved(|s| _ = s.off.insert(ave_tools::Group::Effects), cx);
    });
    test.ask("Hi", cx);
    test.answered(cx);
    let tools = server.body(0)["tools"].to_string();
    assert!(tools.contains("split_clip") && !tools.contains("set_effect"));
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    cx.run_until_parked();
    assert!(test.chat(|c| c.saved.off.is_empty(), cx));
}

#[gpui_kit::test]
fn a_closed_app_leaves_a_chat_that_can_go_on(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let film = test.chats(cx).read_with(cx, |c, cx| c.open_id(cx)).unwrap();
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    let mut answer = ave_ai::Answer::default();
    answer.calls.push(ave_ai::ToolCall {
        id: "a".into(),
        name: "get_timeline".into(),
        input: Ok(json!({})),
    });
    let copy = test.session.update(cx, |s, _| {
        let library = s.library();
        let copy = library.clone_project(&film, None).unwrap();
        library
            .save_chat_entry(&copy, 0, &Entry::Answered(answer))
            .unwrap();
        copy
    });
    test.session.update(cx, |s, cx| s.open_project(&copy, cx));
    cx.run_until_parked();
    assert!(test.chat(Chat::can_go_on, cx));
    let server = Server::new(vec![Reply::chat("Here I am.", &[])]);
    test.use_ai(&server, cx);
    cx.simulate_keystrokes("cmd-l");
    cx.run_until_parked();
    test.click("chat-go-on", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "Here I am.");
    assert!(server.body(0).to_string().contains("The app was closed"));
}

#[gpui_kit::test]
fn people_see_what_a_helper_does(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let task = json!({"task": "Where is it quiet?"});
    let server = Server::new(vec![
        Reply::chat("", &[("delegate_looking", task)]),
        Reply::chat("", &[("get_timeline", json!({}))]),
        Reply::chat("", &[("get_details", json!({"ids": ["nothing"]}))]),
        silent(),
        Reply::chat("The helper was stopped.", &[]),
    ]);
    test.use_ai(&server, cx);
    test.ask("Find a quiet place", cx);
    let steps = |c: &Chat| c.run.as_ref().map_or(0, |r| r.steps.len());
    test.until("at work", |c| steps(c) == 2, cx);
    test.until(
        "failed",
        |c| {
            let run = c.run.as_ref();
            run.is_some_and(|r| r.steps[1].failed == Some(true))
        },
        cx,
    );
    let done = test.chat(|c| c.run.as_ref().unwrap().steps.clone(), cx);
    assert_eq!(done[0].call.name, "get_timeline");
    assert_eq!(done[0].failed, Some(false));

    // Only the helper is stopped, and the AI goes on without it.
    while server.count() < 4 {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(test.chat(|c| c.log.len(), cx), 2);
    test.click("stop-tool-1-0", cx);
    test.answered(cx);
    assert_eq!(test.said(cx), "The helper was stopped.");
    let told = server.body(4)["messages"].to_string();
    assert!(told.contains("People stopped this."), "{told}");
}

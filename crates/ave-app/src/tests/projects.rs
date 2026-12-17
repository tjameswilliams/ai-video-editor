//! The list of projects and folders.

use super::fake_ai::{Reply, Server};
use super::*;
use crate::project_list::ROW;
use gpui_kit::test::TestQueryExt;
use serde_json::json;

impl Test {
    /// The middle of a row in the list, by its name.
    pub fn row(&self, name: &str, cx: &mut VisualTestContext) -> Point<Pixels> {
        cx.run_until_parked();
        cx.update(|window, _| window.find_by_label(name).bounds().center())
    }

    pub fn has_row(&self, name: &str, cx: &mut VisualTestContext) -> bool {
        cx.run_until_parked();
        cx.update(|window, _| window.try_find_by_label(name).is_some())
    }

    pub fn click_row(&self, name: &str, cx: &mut VisualTestContext) {
        let at = self.row(name, cx);
        cx.simulate_click(at, Modifiers::default());
        cx.run_until_parked();
    }

    /// Chooses something from the menu of a row.
    fn choose(&self, name: &str, entry: &str, cx: &mut VisualTestContext) {
        let at = self.row(name, cx);
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::default());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::default());
        self.click_row(entry, cx);
    }

    fn new_project(&self, name: &str, folder: Option<&str>, cx: &mut VisualTestContext) {
        self.session.update(cx, |s, cx| {
            assert!(s.create_project(name, folder, (64, 64), 30.0, cx));
        });
        cx.run_until_parked();
    }

    fn new_folder(&self, name: &str, cx: &mut VisualTestContext) -> String {
        self.click("new-folder", cx);
        cx.simulate_input(name);
        cx.simulate_keystrokes("enter");
        cx.run_until_parked();
        let find = |s: &Session, _: &_| s.folders.iter().find(|f| f.name == name).cloned();
        self.session.read_with(cx, find).unwrap().id
    }

    /// The name of the folder that something is in.
    fn place_of(&self, name: &str, cx: &mut VisualTestContext) -> Option<String> {
        self.session.read_with(cx, |s, _| {
            let project = s.projects.iter().find(|p| p.name == name);
            let folder = s.folders.iter().find(|f| f.name == name);
            let place = project
                .map(|p| &p.folder)
                .or(folder.map(|f| &f.parent))
                .unwrap();
            let place = s.folders.iter().find(|f| Some(&f.id) == place.as_ref());
            place.map(|f| f.name.clone())
        })
    }

    fn names(&self, cx: &mut VisualTestContext) -> Vec<String> {
        let names = |s: &Session, _: &_| s.projects.iter().map(|p| p.name.clone()).collect();
        self.session.read_with(cx, names)
    }

    fn open_name(&self, cx: &mut VisualTestContext) -> Option<String> {
        self.session
            .read_with(cx, |s, _| s.open.as_ref().map(|o| o.name.clone()))
    }

    fn files(&self) -> usize {
        let media = self.folder.path().join("library/media");
        std::fs::read_dir(media).unwrap().count()
    }
}

#[gpui_kit::test]
fn projects_are_dragged_into_folders_and_out(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    test.new_folder("Work", cx);
    test.new_folder("Client", cx);
    assert_eq!(test.problem(cx), None);

    let drag = |from: &str, to: &str, cx: &mut VisualTestContext| {
        let (from, to) = (test.row(from, cx), test.row(to, cx));
        test.drag(from, to, cx);
    };
    drag("Film", "Work", cx);
    assert_eq!(test.place_of("Film", cx).as_deref(), Some("Work"));
    // The folder opened to show it. Dropping something next to it does the same.
    test.new_project("Talk", None, cx);
    drag("Talk", "Film", cx);
    assert_eq!(test.place_of("Talk", cx).as_deref(), Some("Work"));
    // Dragging is not a click.
    assert_eq!(test.open_name(cx).as_deref(), Some("Talk"));

    drag("Work", "Client", cx);
    assert_eq!(test.place_of("Work", cx).as_deref(), Some("Client"));
    assert!(test.has_row("Film", cx));
    // A folder cannot go into itself. Trying does nothing at all.
    drag("Client", "Film", cx);
    assert_eq!(test.place_of("Client", cx), None);
    assert_eq!(test.problem(cx), None);

    // Below the last row is the top level.
    let last = test.row("Talk", cx).max(&test.row("Film", cx));
    let film = test.row("Film", cx);
    test.drag(film, last + point(px(0.0), ROW * 2.0), cx);
    assert_eq!(test.place_of("Film", cx), None);
}

#[gpui_kit::test]
fn folders_open_and_close(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let work = test.new_folder("Work", cx);
    test.new_project("Talk", Some(&work), cx);
    // The folder around the open project is open, until people close it.
    assert!(test.has_row("Talk", cx));
    test.click_row("Work", cx);
    assert!(!test.has_row("Talk", cx));
    test.click_row("Film", cx);
    test.click_row("Work", cx);
    assert!(test.has_row("Talk", cx));
    assert_eq!(test.open_name(cx).as_deref(), Some("Film"));
}

#[gpui_kit::test]
fn names_are_changed_in_the_list(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    test.new_folder("Work", cx);
    test.choose("Film", "Rename", cx);
    cx.simulate_input("My s film");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(test.names(cx), ["My s film"]);
    assert_eq!(test.open_name(cx).as_deref(), Some("My s film"));

    // Escape leaves the name as it was.
    test.choose("My s film", "Rename", cx);
    cx.simulate_input("Nothing");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(test.names(cx), ["My s film"]);
    // A name cannot be empty.
    test.choose("My s film", "Rename", cx);
    cx.simulate_keystrokes("backspace enter");
    cx.run_until_parked();
    assert_eq!(test.names(cx), ["My s film"]);
    assert_eq!(test.problem(cx), None);

    // Clicking elsewhere keeps what was typed.
    test.choose("Work", "Rename", cx);
    cx.simulate_input("Home");
    test.click("search-projects", cx);
    assert!(test.has_row("Home", cx) && !test.has_row("Work", cx));
}

#[gpui_kit::test]
fn projects_are_found_by_name(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let work = test.new_folder("Work", cx);
    test.new_project("Interview with Ann", Some(&work), cx);
    test.click_row("Film", cx);
    test.click_row("Work", cx);
    cx.simulate_keystrokes("cmd-k");
    cx.simulate_input("ann inter");
    assert!(test.has_row("Interview with Ann", cx));
    assert!(test.has_row("Work", cx) && !test.has_row("Film", cx));
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(test.open_name(cx).as_deref(), Some("Interview with Ann"));
    cx.simulate_keystrokes("cmd-k escape");
    assert!(test.has_row("Film", cx));
}

#[gpui_kit::test]
fn a_deleted_project_takes_its_files_along(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.choose("Film", "Duplicate", cx);
    assert_eq!(test.names(cx), ["Film (Copy)", "Film"]);
    assert_eq!(test.open_name(cx).as_deref(), Some("Film (Copy)"));
    let mine = test.folder.path().join("own.mp4");
    std::fs::copy(video(test.folder.path(), "c.mp4", 12), &mine).unwrap();
    test.drop_files(&[&mine], cx);
    assert_eq!(test.files(), 2);

    test.choose("Film (Copy)", "Delete...", cx);
    cx.simulate_prompt_answer("Cancel");
    cx.run_until_parked();
    assert_eq!(test.names(cx).len(), 2);
    test.choose("Film (Copy)", "Delete...", cx);
    cx.simulate_prompt_answer("Delete");
    cx.run_until_parked();
    assert_eq!(test.names(cx), ["Film"]);
    assert_eq!(test.open_name(cx), None);
    assert_eq!(test.problem(cx), None);
    // The other project still uses one of the two files.
    assert_eq!(test.files(), 1);
    assert!(mine.exists());
    test.click_row("Film", cx);
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 1);
}

#[gpui_kit::test]
fn files_that_arrive_for_a_deleted_project_are_let_go(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 12);
    test.session.update(cx, |s, cx| {
        s.import(vec![file], crate::session::Place::NewTracks, cx);
        let id = s.projects[0].id.clone();
        assert!(s.delete_project(&id, cx));
    });
    cx.run_until_parked();
    assert_eq!(test.problem(cx), None);
    assert_eq!(test.files(), 0);
}

#[gpui_kit::test]
fn deleting_a_project_stops_its_ai(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![Reply {
        hangs: true,
        ..Reply::chat("Well", &[])
    }]);
    test.use_ai(&server, cx);
    cx.simulate_keystrokes("cmd-l");
    test.enter("chat-input", "Hello", "enter", cx);
    let chats = test
        .window
        .read_with(cx, |w, cx| w.projects.read(cx).chats.clone());
    let id = |s: &Session, _: &_| s.projects[0].id.clone();
    let id = test.session.read_with(cx, id);
    assert!(chats.read_with(cx, |c, _| c.is_working(&id)));
    test.choose("Film", "Delete...", cx);
    cx.simulate_prompt_answer("Delete");
    cx.run_until_parked();
    assert!(!chats.read_with(cx, |c, _| c.is_working(&id)));
    assert!(test.names(cx).is_empty());
    assert_eq!(test.problem(cx), None);
}

#[gpui_kit::test]
fn deleting_a_folder_keeps_what_is_in_it(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let work = test.new_folder("Work", cx);
    test.new_project("Talk", Some(&work), cx);
    test.choose("Work", "Delete...", cx);
    cx.simulate_prompt_answer("Delete");
    assert!(!test.has_row("Work", cx));
    assert_eq!(test.place_of("Talk", cx), None);
    // Nothing is lost with an empty one, so nobody is asked.
    test.new_folder("Empty", cx);
    test.choose("Empty", "Delete...", cx);
    assert!(!cx.has_pending_prompt());
    assert!(!test.has_row("Empty", cx));
}

#[gpui_kit::test]
fn settings_of_a_project_can_be_changed(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.click("project-settings", cx);
    // Its size is none of the usual ones, so it stands there to be changed.
    test.click("project-name", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("Wide film");
    test.click("typed-size", cx);
    cx.simulate_keystrokes("cmd-a");
    cx.simulate_input("128x63");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(test.timeline(cx).width, 64, "odd sizes are refused");
    cx.simulate_keystrokes("backspace 4 enter");
    cx.run_until_parked();
    let timeline = test.timeline(cx);
    assert_eq!((timeline.width, timeline.height), (128, 64));
    assert_eq!(test.open_name(cx).as_deref(), Some("Wide film"));
    assert_eq!(test.undo(cx).as_deref(), Some("Change project settings"));
    cx.simulate_keystrokes("cmd-z");
    cx.run_until_parked();
    assert_eq!(test.timeline(cx).width, 64);
    // Saving without a change adds no step.
    test.click("project-settings", cx);
    test.click("save-project", cx);
    assert_ne!(test.undo(cx).as_deref(), Some("Change project settings"));
}

#[gpui_kit::test]
fn new_projects_can_start_in_a_folder(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(false, cx);
    test.new_folder("Work", cx);
    test.choose("Work", "New project in it...", cx);
    cx.simulate_input("Talk");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    assert_eq!(test.place_of("Talk", cx).as_deref(), Some("Work"));
    assert!(test.has_row("Talk", cx));
    assert_eq!(test.open_name(cx).as_deref(), Some("Talk"));
}

#[gpui_kit::test]
fn the_ai_puts_projects_in_folders(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let server = Server::new(vec![
        Reply::chat(
            "",
            &[
                ("create_folder", json!({"name": "Work"})),
                (
                    "change_project",
                    json!({"folder": "Work", "name": "Trailer"}),
                ),
            ],
        ),
        Reply::chat("It is in Work now.", &[]),
    ]);
    test.use_ai(&server, cx);
    test.ask("Call this Trailer and put it in a folder for work", cx);
    test.answered(cx);
    assert_eq!(test.place_of("Trailer", cx).as_deref(), Some("Work"));
    assert!(test.has_row("Trailer", cx));
    assert_eq!(test.open_name(cx).as_deref(), Some("Trailer"));
}

#[gpui_kit::test]
fn an_export_keeps_the_files_of_a_deleted_project(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.make_it_long(cx);
    test.click("export", cx);
    test.export_as("Film.mp4", cx);
    let exporter = test.exporter(cx);
    test.choose("Film", "Delete...", cx);
    cx.simulate_prompt_answer("Delete");
    cx.run_until_parked();
    assert!(exporter.read_with(cx, |e, _| e.running().is_some()));
    assert!(test.names(cx).is_empty());
    assert_eq!(test.files(), 1);
    exporter.update(cx, |e, cx| e.cancel(cx));
    test.exported(cx);
    // The next start of the app takes them away.
    test.session.update(cx, |s, _| s.remove_unused_files());
    assert_eq!(test.files(), 0);
}

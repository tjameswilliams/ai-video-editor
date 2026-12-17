//! Agents outside of the app edit projects, and programs are set up.

use std::sync::Arc;

use ave_ai::{Cancel, Output};
use ave_connect::{Caller, Outside};
use serde_json::{Value, json};

use super::fake_ai::{Reply, Server};
use super::*;
use crate::connections::{Connections, May, token_id};
use crate::mcp_settings::Setup;

/// An agent on this computer.
fn here(who: &str) -> Caller {
    Caller {
        who: who.into(),
        base: "http://127.0.0.1:47811".into(),
        is_away: false,
    }
}

impl Test {
    fn connections(&self, cx: &mut VisualTestContext) -> Entity<Connections> {
        self.window.read_with(cx, |w, _| w.connections.clone())
    }

    /// Uses a tool like an agent does: from a thread, while the app goes on.
    fn visit(
        &self,
        door: &Arc<dyn Outside>,
        who: &str,
        tool: &'static str,
        input: Value,
        cx: &mut VisualTestContext,
    ) -> Result<String, String> {
        self.visit_as(door, here(who), tool, input, cx)
    }

    fn visit_as(
        &self,
        door: &Arc<dyn Outside>,
        who: Caller,
        tool: &'static str,
        input: Value,
        cx: &mut VisualTestContext,
    ) -> Result<String, String> {
        let door = door.clone();
        let visit = std::thread::spawn(move || door.run(&who, tool, input, &Cancel::default()));
        for _ in 0..1000 {
            cx.run_until_parked();
            if visit.is_finished() {
                return visit.join().unwrap().map(|output: Output| output.text);
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{tool} never ended");
    }
}

#[gpui_kit::test]
fn agents_edit_once_they_are_let_in(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    cx.dispatch_action(crate::ShowMcpSettings);
    cx.run_until_parked();
    test.enter("mcp-new-name", "Helper", "enter", cx);
    let connections = test.connections(cx);
    let (id, token, door) = connections.read_with(cx, |c, _| {
        let one = c.settings.all[0].clone();
        assert!(c.settings.is_on && one.is_on && one.name == "Helper");
        let token = c.keys.get(&token_id(&one.id)).unwrap();
        // The token itself is nowhere in the library.
        assert!(!serde_json::to_string(&c.settings).unwrap().contains(&token));
        (one.id, token, c.door())
    });
    test.click("close-mcp", cx);
    assert!(cx.update(|window, _| window.try_find("mcp-new-name").is_none()));
    assert_eq!(door.who(&token).as_deref(), Some(id.as_str()));
    assert_eq!(door.who("ave_guess"), None);

    let error = test.visit(&door, &id, "get_timeline", json!({}), cx);
    assert!(error.unwrap_err().contains("No project is chosen"));
    test.visit(&door, &id, "use_project", json!({"project": "Film"}), cx)
        .unwrap();
    let clip = test.timeline(cx).tracks[0].clips[0].id.clone();
    let cut = json!({"clip": clip, "at": 1});
    test.visit(&door, &id, "split_clip", cut, cx).unwrap();
    assert_eq!(test.timeline(cx).tracks[0].clips.len(), 2);
    let undo = test.undo(cx).unwrap();
    assert!(undo.ends_with("(Helper)"), "{undo}");

    // It may only edit, and only while it is switched on.
    let error = test.visit(&door, &id, "ask_agent", json!({"message": "Hi"}), cx);
    assert!(error.unwrap_err().contains("may not ask the AI"));
    connections.update(cx, |c, cx| {
        let mut settings = c.settings.clone();
        settings.all[0].is_on = false;
        c.set_settings(settings, cx);
        assert!(c.settings.all[0].last_used.is_some());
    });
    assert_eq!(door.who(&token), None);
    assert!(
        test.visit(&door, &id, "get_timeline", json!({}), cx)
            .is_err()
    );
}

#[gpui_kit::test]
fn agents_ask_the_ai_in_the_chat(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let server = Server::new(vec![Reply::chat("Which one?", &[])]);
    test.use_ai(&server, cx);
    let connections = test.connections(cx);
    let door = connections.update(cx, |c, cx| {
        let (mut connection, _) = crate::connections::new_connection("Boss");
        connection.may = May::Ask;
        connection.id = "boss".into();
        let mut settings = c.settings.clone();
        settings.all.push(connection);
        c.set_settings(settings, cx);
        assert!(!c.is_serving(), "only people switch it on");
        c.door()
    });
    let names: Vec<_> = door.tools(&here("boss")).iter().map(|t| t.name).collect();
    assert!(names.contains(&"ask_agent") && !names.contains(&"split_clip"));

    // The AI works on a project that is not open.
    let film = json!("Film");
    test.session.update(cx, |s, cx| {
        assert!(s.create_project("Other", None, (64, 64), 30.0, cx));
    });
    let ask = json!({"message": "Cut it", "project": film});
    test.visit(&door, "boss", "ask_agent", ask, cx).unwrap();
    let wait = json!({"project": film, "seconds": 10});
    let said = test
        .visit(&door, "boss", "wait_for_agent", wait, cx)
        .unwrap();
    assert!(said.contains("It is done. It said:\nWhich one?"), "{said}");
    let chat = json!({"project": film});
    let chat = test.visit(&door, "boss", "read_chat", chat, cx).unwrap();
    assert_eq!(chat, "People: Cut it\n\nAI: Which one?");
    assert!(server.body(0).to_string().contains("Cut it"));
}

/// What Asset Studio does, which was written for the app before this one.
#[gpui_kit::test]
fn programs_for_the_former_app_still_work(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let server = Server::new(vec![
        Reply::chat("On it.", &[]),
        Reply::chat("Again.", &[]),
        Reply::chat("Cut.", &[]),
    ]);
    test.use_ai(&server, cx);
    let connections = test.connections(cx);
    let door = connections.update(cx, |c, cx| {
        let mut settings = c.settings.clone();
        for (id, may) in [("studio", May::Ask), ("editor", May::Edit)] {
            let (mut connection, _) = crate::connections::new_connection(id);
            (connection.id, connection.may) = (id.into(), may);
            settings.all.push(connection);
        }
        c.set_settings(settings, cx);
        c.door()
    });
    let read = |text: String| -> Value { serde_json::from_str(&text).unwrap() };

    let new = json!({"name": "Bea and the Moray", "description": "Asset Studio handoff"});
    let made = test.visit(&door, "studio", "create_project", new, cx);
    let id = read(made.unwrap())["id"].as_str().unwrap().to_string();
    let list = test.visit(&door, "studio", "list_projects", json!({}), cx);
    assert!(list.unwrap().contains(&id));
    let choose = json!({"project_id": id});
    test.visit(&door, "studio", "set_active_project", choose, cx)
        .unwrap();
    let plate = test.folder.path().join("plate.png");
    image::RgbImage::new(8, 8).save(&plate).unwrap();
    let notes = test.folder.path().join("notes.txt");
    std::fs::write(&notes, "At dawn").unwrap();
    let files = [&notes, &plate];
    let brief = json!({"message": "Make it", "image_paths": files, "project_id": id});
    let error = test.visit(&door, "editor", "send_message", brief.clone(), cx);
    assert!(error.unwrap_err().contains("may not ask the AI"));
    let media = |test: &mut Test, cx: &mut VisualTestContext| {
        test.session.update(cx, |s, _| {
            let made = s.projects.iter().find(|p| p.id.starts_with(&id));
            let made = made.unwrap().id.clone();
            s.library().media(&made).unwrap()
        })
    };
    // Nothing is kept if one of the files is not there.
    let wrong =
        json!({"message": "Make it", "image_paths": [&plate, "/no/file.png"], "project_id": id});
    assert!(
        test.visit(&door, "studio", "send_message", wrong, cx)
            .is_err()
    );
    assert!(media(test, cx).is_empty());
    let sent = test.visit(&door, "studio", "send_message", brief, cx);
    assert_eq!(read(sent.unwrap())["run_id"], id.as_str());
    let wait = json!({"project": id, "seconds": 10});
    test.visit(&door, "studio", "wait_for_agent", wait, cx)
        .unwrap();
    let asked = server.body(0).to_string();
    assert!(asked.contains("Make it") && asked.contains("image/jpeg"));
    // Workflows only take files from the media, so the AI is told which it is.
    let kept = media(test, cx);
    assert_eq!((kept.len(), kept[0].details.name.as_str()), (1, "plate"));
    let line = format!("Attachment 2: File {} ", &kept[0].id[..8]);
    assert!(asked.contains(&line), "{asked}");

    // The same picture is not added twice.
    let again = json!({"message": "Once more", "image_paths": [plate], "project_id": id});
    test.visit(&door, "studio", "send_message", again, cx)
        .unwrap();
    let wait = json!({"project": id, "seconds": 10});
    test.visit(&door, "studio", "wait_for_agent", wait, cx)
        .unwrap();
    assert_eq!(media(test, cx).len(), 1);

    // The AI in a copy knows what was said before.
    let copy = json!({"project_id": id, "name": "Bea, the trailer"});
    let copy = read(
        test.visit(&door, "studio", "clone_project", copy, cx)
            .unwrap(),
    );
    assert_eq!(copy["name"], "Bea, the trailer");
    let trailer = json!({"message": "Make it short", "project_id": copy["id"]});
    test.visit(&door, "studio", "send_message", trailer, cx)
        .unwrap();
    let wait = json!({"project": copy["id"], "seconds": 10});
    test.visit(&door, "studio", "wait_for_agent", wait, cx)
        .unwrap();
    assert!(server.body(2).to_string().contains("On it."));

    // Finished exports can be found, until somebody deletes them.
    let newest = json!({"type": "export", "limit": 1});
    let outputs = |test: &mut Test, cx: &mut VisualTestContext| {
        let told = test.visit(&door, "studio", "list_outputs", newest.clone(), cx);
        read(told.unwrap())["outputs"].as_array().unwrap().clone()
    };
    assert!(outputs(test, cx).is_empty());
    let file = test.folder.path().join("cut.mp4");
    std::fs::write(&file, "video").unwrap();
    let exporter = test.exporter(cx);
    exporter.update(cx, |e, cx| {
        e.state = State::Done(file.clone());
        cx.notify();
    });
    cx.run_until_parked();
    let found = outputs(test, cx);
    assert_eq!(found[0]["file_path"], file.to_str().unwrap());
    let name = json!({"file_name": "cut.mp4"});
    let one = test.visit(&door, "studio", "get_output", name.clone(), cx);
    assert_eq!(read(one.unwrap()), found[0]);
    std::fs::remove_file(&file).unwrap();
    assert!(outputs(test, cx).is_empty());
    let gone = test.visit(&door, "studio", "get_output", name, cx);
    assert!(gone.unwrap_err().contains("There is no export"));
}

#[gpui_kit::test]
fn agents_on_other_computers_bring_files(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let server = Server::new(vec![Reply::chat("Seen.", &[])]);
    test.use_ai(&server, cx);
    let connections = test.connections(cx);
    let door = connections.update(cx, |c, cx| {
        let (mut connection, _) = crate::connections::new_connection("Laptop");
        (connection.id, connection.may) = ("laptop".into(), May::Both);
        let mut settings = c.settings.clone();
        settings.all.push(connection);
        c.set_settings(settings, cx);
        c.door()
    });
    let far = Caller {
        base: "http://192.168.1.5:47811".into(),
        is_away: true,
        ..here("laptop")
    };
    let has = |caller: &Caller, name: &str| door.tools(caller).iter().any(|t| t.name == name);
    for tool in ["send_file", "list_exports"] {
        assert!(has(&far, tool) && !has(&here("laptop"), tool));
        let text = door.instructions(&far);
        assert!(text.contains(tool) && !door.instructions(&here("laptop")).contains(tool));
    }
    // Whatever takes a path has to be known to `only_sent`.
    for tool in door.tools(&far) {
        let fields = tool.input["properties"].to_string().to_lowercase();
        let is_checked = ["import_file", "ask_agent"].contains(&tool.name);
        assert_eq!(fields.contains("whole path"), is_checked, "{}", tool.name);
    }

    let project = json!({"project": "Film"});
    test.visit_as(&door, far.clone(), "use_project", project, cx)
        .unwrap();
    // Files of this computer are none of its business.
    let diary = test.folder.path().join("diary.txt");
    std::fs::write(&diary, "Dear diary").unwrap();
    let wish = json!({"message": "Read it to me", "files": [diary]});
    let refused = test.visit_as(&door, far.clone(), "ask_agent", wish, cx);
    assert!(refused.unwrap_err().contains("send_file"));
    let old = json!({"message": "Read it to me", "image_paths": [diary]});
    let refused = test.visit_as(&door, far.clone(), "send_message", old, cx);
    assert!(refused.is_err());
    let picture = test.folder.path().join("private.png");
    image::RgbImage::new(8, 8).save(&picture).unwrap();
    let wish = json!({"path": picture});
    let refused = test.visit_as(&door, far.clone(), "import_file", wish.clone(), cx);
    assert!(refused.unwrap_err().contains("send_file"));
    test.visit(
        &door,
        "laptop",
        "use_project",
        json!({"project": "Film"}),
        cx,
    )
    .unwrap();

    // What it sent can be used.
    let name = json!({"name": "Plate 1.png"});
    let told = test
        .visit_as(&door, far.clone(), "send_file", name, cx)
        .unwrap();
    assert!(
        told.contains("http://192.168.1.5:47811/files/") && told.contains("/Plate%201.png"),
        "{told}"
    );
    let place = told.lines().last().unwrap().to_string();
    let wish = json!({"path": place});
    let early = test.visit_as(&door, far.clone(), "import_file", wish.clone(), cx);
    assert!(early.is_err());
    std::fs::copy(&picture, &place).unwrap();
    let done = test.visit_as(&door, far.clone(), "import_file", wish, cx);
    assert!(done.unwrap().contains("Plate 1"));
    use base64::Engine;
    let data = base64::prelude::BASE64_STANDARD.encode(std::fs::read(&picture).unwrap());
    let sent =
        json!({"message": "Look", "images_base64": [{"data": data, "media_type": "image/png"}]});
    test.visit_as(&door, far.clone(), "send_message", sent, cx)
        .unwrap();
    let wait = json!({"seconds": 10});
    test.visit_as(&door, far.clone(), "wait_for_agent", wait, cx)
        .unwrap();
    assert!(server.body(0).to_string().contains("image/jpeg"));
    let wrong = json!({"message": "Look", "images_base64": [{"data": "?"}]});
    let wrong = test.visit_as(&door, far.clone(), "send_message", wrong, cx);
    assert!(wrong.unwrap_err().contains("not valid base64"));

    // It fetches what is finished.
    let exports = |test: &Test, cx: &mut VisualTestContext| {
        test.visit_as(&door, far.clone(), "list_exports", json!({}), cx)
            .unwrap()
    };
    assert_eq!(exports(test, cx), "There are no finished exports.");
    let file = test.folder.path().join("cut.mp4");
    std::fs::write(&file, vec![0; 250_000]).unwrap();
    test.exporter(cx).update(cx, |e, cx| {
        e.state = State::Done(file.clone());
        cx.notify();
    });
    cx.run_until_parked();
    let told = exports(test, cx);
    let link = told.strip_prefix("cut.mp4 (0.2 MB): http://192.168.1.5:47811/files/");
    assert!(link.is_some_and(|l| l.ends_with("/cut.mp4")), "{told}");
    assert_eq!(told, exports(test, cx), "it keeps its link");
    let before = json!({"file_name": "cut.mp4"});
    let before = test.visit_as(&door, far.clone(), "get_output", before, cx);
    let before: Value = serde_json::from_str(&before.unwrap()).unwrap();
    assert!(told.ends_with(before["http_url"].as_str().unwrap()));
}

#[gpui_kit::test]
fn people_open_the_app_to_their_network(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    let connections = test.connections(cx);
    connections.update(cx, |c, _| {
        // Any free port, so that nothing else is in the way.
        let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        c.settings.port = free.local_addr().unwrap().port();
    });
    cx.dispatch_action(crate::ShowMcpSettings);
    cx.run_until_parked();
    assert!(cx.update(|window, _| window.try_find("mcp-network").is_none()));
    test.enter("mcp-new-name", "Laptop", "enter", cx);
    let away = connections.read_with(cx, |c, _| {
        assert!(
            c.is_serving() && !c.settings.in_network,
            "only here at first"
        );
        c.away_addresses()
    });
    assert!(away.is_empty());
    test.click("mcp-network", cx);
    let (id, address) = connections.read_with(cx, |c, _| {
        assert!(c.is_serving() && c.settings.in_network, "{:?}", c.problem);
        (
            c.settings.all[0].id.clone(),
            c.away_addresses().first().cloned(),
        )
    });
    if let Some(address) = address {
        let place = address
            .trim_start_matches("http://")
            .trim_end_matches("/mcp");
        assert!(std::net::TcpStream::connect(place).is_ok());
        let form = test.window.read_with(cx, |w, _| w.mcp_form().unwrap());
        form.update(cx, |f, cx| f.copy(&id, Setup::ClaudeCode, &address, cx));
        let copied = cx.read_from_clipboard().and_then(|c| c.text()).unwrap();
        assert!(copied.contains(&address) && copied.contains("Bearer ave_"));
        test.click("mcp-network", cx);
        assert!(std::net::TcpStream::connect(place).is_err());
    }
    connections.read_with(cx, |c, _| assert!(c.is_serving()));
    test.click("mcp-serve", cx);
    connections.read_with(cx, |c, _| assert!(!c.is_serving()));
}

#[gpui_kit::test]
fn programs_are_set_up(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    cx.dispatch_action(crate::ShowMcpSettings);
    cx.run_until_parked();
    test.click("mcp-programs", cx);
    let form = |w: &MainWindow| w.mcp_form().unwrap();
    let form = test.window.read_with(cx, |w, _| form(w));
    cx.update(|window, cx| form.update(cx, |f, cx| f.add_program(false, window, cx)));
    cx.run_until_parked();
    test.click("save-mcp", cx);
    let maker = test.window.read_with(cx, |w, _| w.maker.clone());
    assert!(
        maker.read_with(cx, |m, _| m.programs.is_empty()),
        "it has no command"
    );
    test.enter("program-name", "Search", "tab", cx);
    test.enter("program-command", "npx -y \"my server\"", "tab", cx);
    cx.simulate_input("KEY=secret");
    test.click("save-mcp", cx);
    maker.read_with(cx, |m, _| {
        let program = &m.programs[0];
        assert_eq!(
            (program.name.as_str(), program.command.as_str()),
            ("Search", "npx")
        );
        assert_eq!(program.arguments, ["-y", "my server"]);
        assert!(m.has_helpers() && program.variables.contains("KEY"));
        let values = crate::maker::variables(&*m.keys, &program.id).unwrap();
        assert_eq!(values["KEY"], "secret");
    });
    let saved: Value = test
        .session
        .update(cx, |s, _| s.setting("programs"))
        .unwrap();
    assert!(!saved.to_string().contains("secret"), "{saved}");

    // Saving it again keeps the value, which is not shown.
    cx.dispatch_action(crate::ShowMcpSettings);
    cx.run_until_parked();
    test.click("mcp-programs", cx);
    test.enter("program-name", "Find", "tab", cx);
    test.click("save-mcp", cx);
    maker.read_with(cx, |m, _| {
        let program = &m.programs[0];
        let values = crate::maker::variables(&*m.keys, &program.id).unwrap();
        assert_eq!(
            (program.name.as_str(), values["KEY"].as_str()),
            ("SearchFind", "secret")
        );
    });
}

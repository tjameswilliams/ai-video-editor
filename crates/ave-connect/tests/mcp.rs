//! An agent that uses the editor, through the program it starts for that.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use ave_ai::{Cancel, Output, Tool};
use ave_connect::{Caller, Links, Outside, Program, Programs, Reach, Server, addresses};
use serde_json::{Value, json};

#[derive(Default)]
struct Editor {
    asked: Mutex<Vec<(String, String, Value)>>,
    was_stopped: Mutex<bool>,
    is_off: Mutex<bool>,
    links: Links,
}

impl Outside for Editor {
    fn who(&self, token: &str) -> Option<String> {
        (token == "secret" && !*self.is_off.lock().unwrap()).then(|| "me".into())
    }

    fn instructions(&self, caller: &Caller) -> String {
        format!("Edit well at {}, away: {}", caller.base, caller.is_away)
    }

    fn links(&self) -> &Links {
        &self.links
    }

    fn tools(&self, _: &Caller) -> Vec<Tool> {
        vec![Tool {
            name: "look",
            description: "Shows something".into(),
            input: json!({"type": "object", "properties": {"at": {"type": "number"}}}),
        }]
    }

    fn run(
        &self,
        caller: &Caller,
        tool: &str,
        input: Value,
        cancel: &Cancel,
    ) -> Result<Output, String> {
        let asked = (caller.who.clone(), tool.into(), input.clone());
        self.asked.lock().unwrap().push(asked);
        if input["at"] == 9 {
            return Err("There is nothing at 9".into());
        }
        if input["at"] == 60 {
            while !cancel.is_cancelled() {
                thread::sleep(Duration::from_millis(10));
            }
            *self.was_stopped.lock().unwrap() = true;
            return Err("Stopped".into());
        }
        Ok(Output {
            text: "Here".into(),
            pictures: vec![vec![0xff, 0xd8, 1, 2].into()],
        })
    }
}

fn agent(address: &str, token: &str) -> Program {
    let variables = [("AVE_ADDRESS", address), ("AVE_TOKEN", token)];
    let variables = variables.map(|(name, value)| (name.to_string(), value.to_string()));
    Program {
        id: "agent".into(),
        name: "Agent".into(),
        command: env!("CARGO_BIN_EXE_pretend-agent").into(),
        arguments: vec![],
        variables: BTreeMap::from(variables),
    }
}

fn input(at: i32) -> serde_json::Map<String, Value> {
    json!({"at": at}).as_object().unwrap().clone()
}

fn wait_for(what: impl Fn() -> bool) {
    let start = Instant::now();
    while !what() {
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "it did not happen"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn agents_use_the_editor() {
    let editor = Arc::new(Editor::default());
    let server = Server::start(0, Reach::Here, editor.clone()).unwrap();
    let programs = Programs::default();
    let agent = agent(&server.address(), "secret");
    let cancel = Cancel::default();

    let tools = programs.tools(&agent, &cancel).unwrap();
    assert_eq!(tools.len(), 1);
    assert_eq!(
        (tools[0].name.as_str(), tools[0].about.as_str()),
        ("look", "Shows something")
    );
    assert_eq!(tools[0].input["properties"]["at"]["type"], "number");

    let output = programs.run(&agent, "look", input(1), &cancel).unwrap();
    assert_eq!(output.text, "Here");
    assert_eq!(output.pictures[0].jpeg, [0xff, 0xd8, 1, 2]);
    let asked = editor.asked.lock().unwrap().clone();
    assert_eq!(asked, [("me".into(), "look".into(), json!({"at": 1}))]);
    let error = programs.run(&agent, "look", input(9), &cancel);
    assert_eq!(error, Err("There is nothing at 9".into()));

    // Stopping goes all the way through.
    let stop = cancel.part();
    let stopping = stop.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(300));
        stopping.cancel();
    });
    let stopped = programs.run(&agent, "look", input(60), &stop);
    assert_eq!(stopped, Err("Stopped".into()));
    wait_for(|| *editor.was_stopped.lock().unwrap());

    // A connection that is switched off is of no use any more.
    *editor.is_off.lock().unwrap() = true;
    assert!(programs.run(&agent, "look", input(1), &cancel).is_err());
    *editor.is_off.lock().unwrap() = false;

    // After the app was closed and opened, the agent goes on.
    let port = server
        .address()
        .split([':', '/'])
        .nth(4)
        .unwrap()
        .parse()
        .unwrap();
    drop(server);
    wait_for(|| TcpStream::connect(("127.0.0.1", port)).is_err());
    let error = programs.run(&agent, "look", input(1), &cancel).unwrap_err();
    assert!(error.contains("has to be open"), "{error}");
    let _server = Server::start(port, Reach::Here, editor).unwrap();
    let output = programs.run(&agent, "look", input(1), &cancel).unwrap();
    assert_eq!(output.text, "Here");
}

#[test]
fn programs_that_do_not_work_are_explained() {
    let programs = Programs::default();
    let cancel = Cancel::default();
    let mut program = agent("", "");
    program.command = "no-such-program".into();
    let error = programs.tools(&program, &cancel).unwrap_err();
    assert_eq!(
        error,
        "Agent could not be started: no-such-program is not on this computer"
    );
    program.command = "/bin/sh".into();
    program.arguments = vec!["-c".into(), "echo It is broken >&2; exit 1".into()];
    let error = programs.tools(&program, &cancel).unwrap_err();
    assert!(error.contains("It said:\nIt is broken"), "{error}");
}

const HELLO: &str = r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}"#;

/// Says hello to the app at `to`, with more headers. Returns the whole answer.
fn hello(to: &str, host: &str, headers: &str) -> String {
    let kind = "content-type: application/json\r\naccept: application/json, text/event-stream\r\n";
    send(to, "POST /mcp", host, &format!("{kind}{headers}"), HELLO)
}

fn send(to: &str, what: &str, host: &str, headers: &str, body: &str) -> String {
    let mut stream = TcpStream::connect(to).unwrap();
    let length = body.len();
    let request = format!(
        "{what} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\ncontent-length: {length}\r\n{headers}\r\n{body}"
    );
    stream.write_all(request.as_bytes()).unwrap();
    let mut answer = vec![];
    _ = stream.read_to_end(&mut answer);
    String::from_utf8_lossy(&answer).into_owned()
}

fn status(answer: &str) -> &str {
    answer.get(9..12).unwrap_or("none")
}

/// The computer and port in the address of a server.
fn place(server: &Server) -> String {
    let address = server.address();
    let place = address.trim_start_matches("http://");
    place.trim_end_matches("/mcp").into()
}

const SECRET: &str = "authorization: Bearer secret\r\n";

#[test]
fn strangers_are_kept_out() {
    let server = Server::start(0, Reach::Here, Arc::new(Editor::default())).unwrap();
    let to = place(&server);
    let with = |headers: &str| status(&hello(&to, &to, headers)).to_string();
    assert_eq!(with(""), "401");
    assert_eq!(with("authorization: Bearer wrong\r\n"), "401");
    let answer = hello(&to, &to, SECRET);
    assert_eq!(status(&answer), "200");
    let told = format!("Edit well at http://{to}, away: false");
    assert!(answer.contains(&told), "{answer}");
    let from_page = |page: &str| with(&format!("{SECRET}origin: {page}\r\n"));
    assert_eq!(from_page("https://example.com"), "403");
    assert_eq!(from_page("http://localhost:3000"), "200");
    // A page can give its own name to this computer.
    assert_eq!(status(&hello(&to, "example.com", SECRET)), "403");
}

#[test]
fn other_computers_get_in_only_if_people_want_that() {
    // The address in the network stands for another computer.
    let Some(ip) = addresses().first().copied() else {
        return;
    };
    let editor = Arc::new(Editor::default());
    let server = Server::start(0, Reach::Here, editor.clone()).unwrap();
    let port = place(&server).split(':').nth(1).unwrap().to_string();
    let away = format!("{ip}:{port}");
    assert!(TcpStream::connect(&away).is_err());
    drop(server);

    let port = port.parse().unwrap();
    let server = Server::start(port, Reach::Network, editor.clone()).unwrap();
    assert_eq!(status(&hello(&away, &away, "")), "401");
    let answer = hello(&away, &away, SECRET);
    let told = format!("Edit well at http://{away}, away: true");
    assert!(answer.contains(&told), "{answer}");
    // Computers have names in their network.
    let named = format!("studio.local:{port}");
    assert_eq!(status(&hello(&away, &named, SECRET)), "200");
    let page = format!("{SECRET}origin: http://studio.local:{port}\r\n");
    assert_eq!(status(&hello(&away, &named, &page)), "403");
    // What an agent says about itself does not matter.
    let claims = format!("{SECRET}x-forwarded-for: 127.0.0.1\r\n");
    assert!(hello(&away, "localhost", &claims).contains("away: true"));
    // Nothing else is there.
    for path in ["GET /", "GET /files", "GET /files/a/b", "PUT /files/a/b"] {
        let answer = send(&away, path, &away, SECRET, "x");
        assert!(
            ["401", "404"].contains(&status(&answer)),
            "{path}: {answer}"
        );
    }
    // Agents that start a program can use it from there too.
    let programs = Programs::default();
    let agent = agent(&format!("http://{away}/mcp"), "secret");
    let output = programs.run(&agent, "look", input(1), &Cancel::default());
    assert_eq!(output.unwrap().text, "Here");
    drop(server);
    assert!(TcpStream::connect(&away).is_err());
}

#[test]
fn files_go_both_ways() {
    let editor = Arc::new(Editor::default());
    let server = Server::start(0, Reach::Here, editor.clone()).unwrap();
    let to = place(&server);
    let folder = tempfile::tempdir().unwrap();
    let cut = folder.path().join("My cut.mp4");
    std::fs::write(&cut, "0123456789").unwrap();

    let link = editor.links.fetch("me", &cut);
    let answer = send(&to, &format!("GET {link}"), &to, "", "");
    assert!(status(&answer) == "200" && answer.ends_with("0123456789"));
    assert!(answer.contains("content-type: video/mp4"), "{answer}");
    assert!(answer.contains("content-disposition: attachment"));
    let part = "range: bytes=2-4\r\n";
    let answer = send(&to, &format!("GET {link}"), &to, part, "");
    assert!(status(&answer) == "206" && answer.ends_with("\r\n\r\n234"));
    assert_eq!(
        status(&send(&to, &format!("PUT {link}"), &to, "", "x")),
        "404"
    );

    let (link, file) = editor.links.send("me", "shot.mov").unwrap();
    let put = format!("PUT {link}");
    assert_eq!(status(&send(&to, &put, &to, "", "")), "400");
    // One that breaks off leaves nothing, and can be sent again.
    let mut broken = TcpStream::connect(&to).unwrap();
    let half = format!("{put} HTTP/1.1\r\nhost: {to}\r\ncontent-length: 100\r\n\r\nhalf");
    broken.write_all(half.as_bytes()).unwrap();
    let part = file.with_extension("part");
    wait_for(|| part.exists());
    drop(broken);
    wait_for(|| !part.exists());
    assert!(!file.exists());
    let answer = send(&to, &put, &to, "", "a whole video");
    assert_eq!(status(&answer), "201");
    assert!(answer.contains(file.to_str().unwrap()), "{answer}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a whole video");
    assert!(editor.links.was_sent(&file) && !editor.links.was_sent(&cut));
    assert_eq!(status(&send(&to, &put, &to, "", "another")), "404");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "a whole video");
}

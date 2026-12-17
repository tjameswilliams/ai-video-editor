//! Running workflows on a server that acts like ComfyUI.

use std::fs;
use std::thread;
use std::time::{Duration, Instant};

use ave_ai::Cancel;
use ave_connect::pretend::Server;
use ave_connect::{Comfy, Error, Graph, Progress};
use serde_json::json;

fn graph() -> Graph {
    let node = json!({"9": {"class_type": "SaveImage", "inputs": {"images": ["8", 0]}}});
    Graph::from_value(node).unwrap()
}

fn run(server: &Server, cancel: &Cancel, seen: &mut Vec<Progress>) -> Result<String, Error> {
    let comfy = Comfy::new(&server.address);
    let mut progress = |p| seen.push(p);
    let made = comfy.run(&graph(), Some("9"), cancel, &mut progress)?;
    Ok(made[0].name.clone())
}

#[test]
fn a_workflow_is_run_and_its_result_saved() {
    let server = Server::new(&[("a.png", b"picture")]);
    let folder = tempfile::tempdir().unwrap();
    let comfy = Comfy::new(&server.address);
    let cancel = Cancel::default();
    assert_eq!(comfy.check(&cancel), Ok("0.9.0".into()));

    let file = folder.path().join("in.png");
    fs::write(&file, b"\r\n--input\r\n").unwrap();
    assert_eq!(comfy.upload(&file, &cancel), Ok("in.png".into()));
    let uploaded = ("in.png".to_string(), b"\r\n--input\r\n".to_vec());
    assert_eq!(server.state().uploads, [uploaded]);

    let made = comfy.run(&graph(), None, &cancel, &mut |_| {}).unwrap();
    assert_eq!(server.state().runs, [graph().to_value()]);
    let saved = folder.path().join("out.png");
    comfy.download(&made[0], &saved, &cancel).unwrap();
    assert_eq!(fs::read(saved).unwrap(), b"picture");
}

#[test]
fn people_see_how_far_it_is() {
    let server = Server::new(&[("a.png", b"")]);
    server.state().takes = Duration::from_millis(600);
    let mut seen = vec![];
    assert_eq!(
        run(&server, &Cancel::default(), &mut seen),
        Ok("a.png".into())
    );
    assert_eq!(seen[0], Progress::Working);

    let server = Server::new(&[]);
    server.state().others = 3;
    let cancel = Cancel::default();
    let stop = cancel.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(500));
        stop.cancel();
    });
    let mut seen = vec![];
    assert_eq!(run(&server, &cancel, &mut seen), Err(Error::Cancelled));
    assert_eq!(seen[0], Progress::Waiting(3));
}

/// Waits for something that happens in the background.
fn wait_for(what: impl Fn() -> bool) {
    let start = Instant::now();
    while !what() {
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "it did not happen"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn stopping_also_stops_comfyui() {
    for (others, path, body) in [
        (0, "/interrupt", json!({"prompt_id": "run0"})),
        (2, "/queue", json!({"delete": ["run0"]})),
    ] {
        let server = Server::new(&[]);
        server.state().takes = Duration::from_secs(60);
        server.state().others = others;
        let cancel = Cancel::default();
        let result = thread::scope(|scope| {
            let running = scope.spawn(|| run(&server, &cancel, &mut vec![]));
            wait_for(|| !server.state().runs.is_empty());
            thread::sleep(Duration::from_millis(50));
            cancel.cancel();
            running.join().unwrap()
        });
        assert_eq!(result, Err(Error::Cancelled));
        wait_for(|| !server.state().stops.is_empty());
        assert_eq!(server.state().stops, [(path.to_string(), body)]);
    }
}

#[test]
fn problems_are_explained() {
    let server = Server::new(&[]);
    let result = || {
        run(&server, &Cancel::default(), &mut vec![])
            .unwrap_err()
            .to_string()
    };
    assert_eq!(
        result(),
        "ComfyUI: the workflow ended, but it did not save anything"
    );
    server.state().fails = Some("Out of memory\n".into());
    assert_eq!(result(), "ComfyUI: KSampler (#3): Out of memory");
    server.state().refuses = Some((400, json!({"error": {"message": "No prompt"}})));
    assert_eq!(result(), "ComfyUI: No prompt");

    let nobody = Comfy::new("http://127.0.0.1:9");
    let error = nobody.check(&Cancel::default()).unwrap_err().to_string();
    assert_eq!(
        error,
        "Nothing answers at http://127.0.0.1:9. Is ComfyUI running there?"
    );
}

#[test]
fn the_lists_of_nodes_and_models_are_read() {
    let server = Server::new(&[]);
    server.state().nodes = json!({"A": {}});
    server.state().models = vec!["one.safetensors".into()];
    let comfy = Comfy::new(&server.address);
    let cancel = Cancel::default();
    assert_eq!(*comfy.nodes(&cancel).unwrap(), json!({"A": {}}));
    // It is remembered for a while.
    server.state().nodes = json!({});
    assert_eq!(*comfy.nodes(&cancel).unwrap(), json!({"A": {}}));
    assert_eq!(comfy.models("", &cancel).unwrap(), ["checkpoints", "loras"]);
    assert_eq!(comfy.models("loras", &cancel).unwrap(), ["one.safetensors"]);
    assert!(comfy.models("../history", &cancel).is_err());
}

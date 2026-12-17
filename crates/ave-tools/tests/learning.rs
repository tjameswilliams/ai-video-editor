//! A pretend model finds out how to write prompts for a workflow.

mod common;
#[path = "../../ave-ai/tests/common/mod.rs"]
mod fake_ai;

use ave_ai::{Access, Cancel, MemoryKeys, Protocol};
use ave_connect::pretend::Site;
use ave_connect::{Graph, Workflow, describe};
use ave_tools::{Learned, WEB, Web, learn};
use common::{Setup, has, setup};
use fake_ai::{Reply, Server};
use serde_json::json;

fn workflow() -> Workflow {
    let graph = json!({
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "ltx-2.3.safetensors"}},
        "2": {"class_type": "CLIPTextEncode", "inputs": {"text": "a dog"}},
        "3": {"class_type": "SaveVideo", "inputs": {"model": ["1", 0], "words": ["2", 0]}},
    });
    Workflow {
        about: "Only for dogs".into(),
        ..describe("Dogs", Graph::from_value(graph).unwrap())
    }
}

fn find_out(s: &Setup, server: &Server) -> (Result<Learned, String>, Vec<String>) {
    let model = Access {
        model: server.model(Protocol::Chat),
        key: String::new(),
    };
    let mut heard = vec![];
    let mut tell = |what| heard.push(what);
    let (keys, cancel) = (MemoryKeys::default(), Cancel::default());
    let learned = learn(&workflow(), &s.here, &keys, &model, &cancel, &mut tell);
    (learned, heard)
}

#[test]
fn a_guide_is_written_from_pages() {
    let s = setup();
    let site = Site::default();
    let web = Web {
        address: Some(site.address.clone()),
        ..Web::default()
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(WEB, &web).unwrap();
    drop(library);
    let page = format!("{}/guide", site.address);
    let found =
        format!(r#"<div class="result"><a class="result__a" href="{page}">LTX guide</a></div>"#);
    site.put("/html/", 200, "text/html", found);
    let text = "Write long sentences in the present tense. ".repeat(10);
    let text = format!("<html><body><article><p>{text}</p></article></body></html>");
    site.put("/guide", 200, "text/html", text);

    let guide = "## What this is\nLTX 2.3, for videos of dogs. ".repeat(8);
    let save = json!({"when": " For dogs. ", "guide": guide, "sources": [page, "my memory"]});
    let replies = vec![
        Reply::chat("", &[("search_web", json!({"words": "ltx 2.3 prompts"}))]),
        Reply::chat("", &[("read_webpage", json!({"address": page}))]),
        // Too short, then forgotten, then right.
        Reply::chat(
            "",
            &[("save_guide", json!({"when": "Dogs", "guide": "Bark"}))],
        ),
        Reply::chat("The guide is done.", &[]),
        Reply::chat("", &[("save_guide", save)]),
        Reply::chat("This is not asked for any more.", &[]),
    ];
    let server = Server::new(replies);
    let (learned, heard) = find_out(&s, &server);
    let learned = learned.unwrap();
    assert_eq!(learned.about, "For dogs.");
    assert_eq!(learned.guide, guide.trim());
    assert_eq!(learned.sources, std::slice::from_ref(&page));
    assert_eq!(server.count(), 5, "it ends when the guide is there");
    let wanted = [
        "Thinking".to_string(),
        "Searching for ltx 2.3 prompts".into(),
        format!("Reading {page}"),
    ];
    assert_eq!(heard, wanted);
    let asked = server.body(0).to_string();
    for part in ["ltx-2.3.safetensors", "Only for dogs", "- prompt: text"] {
        has(&asked, part);
    }
    has(&server.body(2).to_string(), "present tense");
    has(&server.body(4).to_string(), "Use save_guide now");

    let mut workflow = workflow();
    learned.put_in(&mut workflow);
    assert_eq!(workflow.guide(), guide.trim());
}

#[test]
fn models_that_only_talk_write_no_guide() {
    let s = setup();
    let server = Server::new(vec![Reply::chat("Dogs are nice.", &[])]);
    let (learned, _) = find_out(&s, &server);
    has(&learned.unwrap_err(), "wrote no guide");
    assert!(server.count() < 10);
}

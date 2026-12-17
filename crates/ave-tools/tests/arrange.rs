//! Workflows are set up by a model.

use ave_ai::{Cancel, Tools};
use ave_connect::pretend::Server;
use ave_connect::{Comfy, Graph, Kind, Role, Workflow, describe};
use ave_tools::{ARRANGING, Arranger};
use serde_json::{Value, json};

fn workflow() -> Workflow {
    let graph = json!({
        "1": {"class_type": "LoadImage", "inputs": {"image": "a.png"}},
        "2": {"class_type": "LoadImage", "inputs": {"image": "b.png"}},
        "3": {"class_type": "Words", "inputs": {"value": "a dog"}},
        "4": {"class_type": "Animate", "inputs": {"text": ["3", 0], "first": ["1", 0], "second": ["2", 0], "length": 49, "strength": 0.5}},
        "5": {"class_type": "CreateVideo", "inputs": {"images": ["4", 0], "fps": 24}},
        "6": {"class_type": "SaveVideo", "inputs": {"video": ["5", 0]}},
    });
    let mut workflow = describe("Mine", Graph::from_value(graph).unwrap());
    workflow.fields.clear();
    workflow
}

#[test]
fn inputs_are_set_up_and_tried() {
    let server = Server::new(&[]);
    server.state().nodes = json!({"Animate": {"input": {"required": {
        "length": ["INT", {"default": 49, "min": 1, "max": 121, "tooltip": "Frames at 24 per second"}]
    }}}});
    let mut seen = vec![];
    let mut tell = |w: &Workflow| seen.push(w.fields.len());
    let mut tools = Arranger::new(workflow(), Comfy::new(&server.address), &mut tell);
    let mut run = |name: &str, input: Value| {
        let done = tools.run(name, input, &Cancel::default());
        done.map(|o| o.text)
    };
    assert!(
        run("explain_node", json!({"node": "#4"}))
            .unwrap()
            .contains("Frames at 24")
    );
    assert!(
        run("find_nodes", json!({"words": "dog"}))
            .unwrap()
            .contains("#3 Words")
    );

    // Places that read from another node are refused, with a better one.
    let prompt = json!({"key": "prompt", "role": "prompt", "sets": ["4.text"], "needed": true});
    let error = run("set_input", prompt).unwrap_err();
    assert!(error.contains("Perhaps #3.value is meant"), "{error}");
    run(
        "set_input",
        json!({"key": "prompt", "role": "prompt", "sets": ["#3.value"], "needed": true}),
    )
    .unwrap();
    for (key, role, node) in [
        ("picture", "picture", "1.image"),
        ("last_picture", "last picture", "2.image"),
    ] {
        let input = json!({"key": key, "role": role, "sets": [node], "needed": true});
        run("set_input", input).unwrap();
    }
    let length = json!({"key": "length", "role": "length", "sets": ["4.length"], "in_frames": true, "max": "5"});
    let text = run("set_input", length).unwrap();
    assert!(
        text.contains("in frames") && text.contains("usually 2.04"),
        "{text}"
    );
    // What is left out stays.
    run("set_input", json!({"key": "length", "about": "How long"})).unwrap();
    run("set_workflow", json!({"kind": "First and last frame to video", "about": "Goes from one picture to another"})).unwrap();
    assert!(run("set_workflow", json!({"result_node": "77"})).is_err());

    let text = run("try_inputs", json!({})).unwrap();
    assert!(
        text.contains("#4") && !text.contains("change nothing"),
        "{text}"
    );
    assert!(
        run("remove_input", json!({"key": "nothing"}))
            .unwrap_err()
            .contains("prompt")
    );

    let done = tools.workflow.clone();
    assert_eq!(done.kind, Kind::FirstAndLast);
    let length = done.field(Role::Length).unwrap();
    assert!(length.in_frames && length.max == Some(5.0) && length.about == "How long");
    assert!(done.issues().is_empty(), "{:?}", done.issues());
    assert_eq!(seen, [1, 2, 3, 4, 4, 4]);
}

#[test]
fn the_model_is_told_about_the_workflow() {
    let asked = Arranger::asked(&workflow(), "Set it up", true);
    assert_eq!(asked.text, "Set it up");
    assert!(asked.context.contains("#4 Animate") && asked.context.contains("Inputs: none"));
    let again = Arranger::asked(&workflow(), "And now?", false);
    assert!(!again.context.contains("#4 Animate"));
    // Everything that the instructions name exists.
    let comfy = Comfy::new("");
    let mut tell = |_: &Workflow| {};
    let tools = Arranger::new(workflow(), comfy, &mut tell).list();
    for name in ["explain_node", "try_inputs"] {
        assert!(ARRANGING.contains(name) && tools.iter().any(|t| t.name == name));
    }
    let input = tools.iter().find(|t| t.name == "set_input").unwrap();
    for name in ["about", "in_frames", "sets", "most"] {
        assert!(ARRANGING.contains(&format!("`{name}`")), "{name}");
        assert!(input.input["properties"].get(name).is_some(), "{name}");
    }
}

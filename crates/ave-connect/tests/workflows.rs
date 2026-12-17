//! Workflows of the shapes that people use.

use std::path::Path;

use ave_connect::{
    Field, Given, Graph, Kind, Role, Spot, Takes, Workflow, changes, describe, fill, oversized,
    trial,
};
use serde_json::{Value, json};

/// Makes a video from references, which go in numbered inputs.
fn references() -> Value {
    json!({
        "92": {"class_type": "SaveVideo", "inputs": {"video": ["130", 0]}},
        "130": {"class_type": "CreateVideo", "inputs": {"fps": 24, "images": ["122", 0], "audio": ["121", 0]}},
        "121": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["125", 0]}},
        "122": {"class_type": "VAEDecode", "inputs": {"samples": ["125", 0]}},
        "125": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["129", 0], "guider": ["126", 0], "latent_image": ["136", 1]}},
        "126": {"class_type": "BasicGuider", "inputs": {"conditioning": ["136", 0]}},
        "129": {"class_type": "RandomNoise", "inputs": {"noise_seed": 5}},
        "131": {"class_type": "ComfyMathExpression", "inputs": {"expression": "max(5, round(a * 24))", "values.a": ["132", 0]}},
        "132": {"class_type": "PrimitiveFloat", "inputs": {"value": 3}, "_meta": {"title": "Float (Duration)"}},
        "136": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {
            "prompt": ["138", 0], "width": ["144", 0], "height": ["144", 1], "length": ["131", 1],
            "ref_image_size": "match",
            "ref_images.ref_image_0": ["137", 0], "ref_images.ref_image_1": ["139", 0],
            "ref_images.ref_image_2": ["145", 0], "ref_images.ref_image_3": ["146", 0],
            "ref_videos.ref_video_0": ["151", 0], "ref_audios.ref_audio_0": ["147", 0]}},
        "137": {"class_type": "LoadImage", "inputs": {"image": "one.png"}},
        "138": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "OLD"}, "_meta": {"title": "Input Text (Prompt)"}},
        "139": {"class_type": "LoadImage", "inputs": {"image": "two.png"}},
        "143": {"class_type": "ImageScaleToTotalPixels", "inputs": {"megapixels": 0.4, "image": ["137", 0]}},
        "144": {"class_type": "GetImageSize", "inputs": {"image": ["143", 0]}},
        "145": {"class_type": "LoadImage", "inputs": {"image": "two.png"}},
        "146": {"class_type": "LoadImage", "inputs": {"image": "two.png"}},
        "147": {"class_type": "LoadAudio", "inputs": {"audio": "voice.wav"}},
        "151": {"class_type": "GetVideoComponents", "inputs": {"video": ["152", 0]}},
        "152": {"class_type": "LoadVideo", "inputs": {"file": "old.mp4"}}
    })
}

/// The usual shape: a sampler with a positive and a negative prompt.
fn picture() -> Value {
    json!({
        "9": {"class_type": "SaveImage", "inputs": {"images": ["8", 0]}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0]}},
        "3": {"class_type": "KSampler", "inputs": {"seed": 1, "steps": 20, "cfg": 7, "positive": ["6", 0], "negative": ["7", 0], "latent_image": ["5", 0]}},
        "5": {"class_type": "EmptyLatentImage", "inputs": {"width": 1024, "height": 768, "batch_size": 1}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"text": "a cat"}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"text": "ugly"}}
    })
}

fn workflow(graph: Value) -> Workflow {
    describe("Test", Graph::from_value(graph).unwrap())
}

fn keys(workflow: &Workflow) -> Vec<&str> {
    workflow.fields.iter().map(|f| f.key.as_str()).collect()
}

fn spots(workflow: &Workflow, key: &str) -> Vec<String> {
    let field = workflow.field_named(key).unwrap();
    field.spots.iter().map(Spot::to_string).collect()
}

fn given(values: Value) -> Given {
    serde_json::from_value(values).unwrap()
}

/// Uploads by giving files a new name.
fn upload(path: &Path) -> Result<String, String> {
    Ok(format!("up-{}", path.file_name().unwrap().display()))
}

fn filled(workflow: &Workflow, values: Value) -> Value {
    let filled = fill(workflow, &given(values), 42, &mut { upload });
    filled.unwrap().graph.to_value()
}

fn problem(workflow: &Workflow, values: Value) -> String {
    fill(workflow, &given(values), 42, &mut { upload }).unwrap_err()
}

#[test]
fn the_inputs_of_a_usual_workflow_are_found() {
    let workflow = workflow(picture());
    assert_eq!(workflow.kind, Kind::TextToPicture);
    assert_eq!(workflow.output.as_deref(), Some("9"));
    let all = ["prompt", "negative_prompt", "width", "height", "seed"];
    assert_eq!(keys(&workflow), all);
    assert_eq!(spots(&workflow, "prompt"), ["6.text"]);
    assert_eq!(spots(&workflow, "negative_prompt"), ["7.text"]);
    assert!(workflow.issues().is_empty(), "{:?}", workflow.issues());

    let graph = filled(&workflow, json!({"prompt": "a dog", "width": 512}));
    assert_eq!(graph["6"]["inputs"]["text"], "a dog");
    assert_eq!(graph["7"]["inputs"]["text"], "ugly");
    assert_eq!(graph["5"]["inputs"]["width"], 512);
    assert_eq!(graph["5"]["inputs"]["height"], 768);
    assert_eq!(graph["3"]["inputs"]["seed"], 42);
}

#[test]
fn the_same_text_is_not_also_the_negative_prompt() {
    let mut graph = picture();
    graph["7"] = json!({"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["6", 0]}});
    assert!(workflow(graph).field(Role::Negative).is_none());
}

#[test]
fn references_are_lists() {
    let workflow = workflow(references());
    assert_eq!(workflow.kind, Kind::References);
    let all = ["prompt", "pictures", "sounds", "videos", "length", "seed"];
    assert_eq!(keys(&workflow), all);
    assert_eq!(spots(&workflow, "length"), ["132.value"]);
    assert_eq!(workflow.field(Role::Pictures).unwrap().room(), 4);
    assert!(workflow.can_run(), "{:?}", workflow.issues());
}

#[test]
fn unused_references_are_taken_away() {
    let workflow = workflow(references());
    let wish = json!({"prompt": "x", "pictures": ["/a/face.png", "/a/room.png"]});
    let graph = filled(&workflow, wish);
    assert_eq!(graph["137"]["inputs"]["image"], "up-face.png");
    assert_eq!(graph["139"]["inputs"]["image"], "up-room.png");
    let left = graph["136"]["inputs"].as_object().unwrap().keys();
    assert_eq!(
        left.filter(|k| k.starts_with("ref_") && k.contains('.'))
            .count(),
        2
    );
    for gone in ["145", "146", "147", "151", "152"] {
        assert!(graph.get(gone).is_none(), "{gone}");
    }
}

#[test]
fn a_node_that_something_else_reads_stays() {
    let mut workflow = workflow(references());
    workflow.fields.retain(|f| f.role == Role::Pictures);
    workflow.fields[0].is_needed = false;
    let graph = filled(&workflow, json!({}));
    assert!(
        graph["136"]["inputs"]
            .get("ref_images.ref_image_0")
            .is_none()
    );
    // It also says how large the video is.
    assert_eq!(graph["143"]["inputs"]["image"], json!(["137", 0]));
    assert!(graph.get("137").is_some() && graph.get("139").is_none());
}

#[test]
fn lists_grow_where_the_model_takes_more() {
    let mut workflow = workflow(references());
    let wish = json!({"prompt": "x", "pictures": ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png", "/6.png"], "videos": ["/1.mp4", "/2.mp4"]});
    let short = fill(&workflow, &given(wish.clone()), 1, &mut { upload }).unwrap();
    assert_eq!(short.notes.len(), 2);
    assert!(short.notes[0].contains("takes 4 files"));

    for field in &mut workflow.fields {
        field.most = field.role.is_list().then_some(9);
    }
    let graph = filled(&workflow, wish);
    let file = |input: &str| {
        let node = graph["136"]["inputs"][input][0].as_str().unwrap();
        let node = match graph[node]["inputs"]["video"][0].as_str() {
            Some(before) => before,
            None => node,
        };
        let inputs = &graph[node]["inputs"];
        inputs.get("image").or(inputs.get("file")).unwrap().clone()
    };
    assert_eq!(file("ref_images.ref_image_3"), "up-4.png");
    assert_eq!(file("ref_images.ref_image_5"), "up-6.png");
    assert_eq!(file("ref_videos.ref_video_0"), "up-1.mp4");
    assert_eq!(file("ref_videos.ref_video_1"), "up-2.mp4");
}

#[test]
fn inputs_that_share_a_node_get_their_own() {
    let mut graph = references();
    graph["136"]["inputs"]["ref_images.ref_image_1"] = json!(["137", 0]);
    let graph = filled(
        &workflow(graph),
        json!({"prompt": "x", "pictures": ["/1.png", "/2.png"]}),
    );
    let second = graph["136"]["inputs"]["ref_images.ref_image_1"][0]
        .as_str()
        .unwrap();
    assert_eq!(graph["137"]["inputs"]["image"], "up-1.png");
    assert_eq!(graph[second]["inputs"]["image"], "up-2.png");
}

#[test]
fn values_are_checked() {
    let mut workflow = workflow(picture());
    let width = workflow.fields.iter_mut().find(|f| f.role == Role::Width);
    width.unwrap().max = Some(2048.0);
    assert!(problem(&workflow, json!({})).starts_with("It needs `prompt`"));
    assert!(problem(&workflow, json!({"prompt": "  "})).starts_with("It needs `prompt`"));
    let unknown = problem(&workflow, json!({"prompt": "x", "style": 1}));
    assert!(unknown.starts_with("There is no `style`. There are: prompt, "));
    let wrong = problem(&workflow, json!({"prompt": "x", "width": "wide"}));
    assert_eq!(wrong, r#"`width` has to be a number, not "wide""#);
    let large = given(json!({"prompt": "x", "width": "9000", "seed": 7}));
    let large = fill(&workflow, &large, 42, &mut { upload }).unwrap();
    assert_eq!(large.notes, ["width was set to 2048, as 9000 does not fit"]);
    assert_eq!(large.seed, Some(7));
}

#[test]
fn large_seeds_stay_exact() {
    let graph = filled(
        &workflow(picture()),
        json!({"prompt": "x", "seed": 681030907995279123i64}),
    );
    assert_eq!(graph["3"]["inputs"]["seed"], 681030907995279123i64);
}

#[test]
fn prompts_are_made_plain_and_added_to() {
    let mut workflow = workflow(picture());
    workflow.added = "35mm film".into();
    let graph = filled(
        &workflow,
        json!({"prompt": "\u{201c}Hi\u{201d} \u{2014} it\u{2019}s me\u{2026}"}),
    );
    assert_eq!(
        graph["6"]["inputs"]["text"],
        "\"Hi\" - it's me..., 35mm film"
    );
}

#[test]
fn seconds_become_frames() {
    let graph = json!({
        "1": {"class_type": "SaveVideo", "inputs": {"video": ["2", 0]}},
        "2": {"class_type": "CreateVideo", "inputs": {"fps": ["9", 0], "images": ["3", 0]}},
        "9": {"class_type": "PrimitiveFloat", "inputs": {"value": 16}},
        "3": {"class_type": "KSampler", "inputs": {"seed": 1, "positive": ["4", 0], "latent_image": ["4", 1]}},
        "4": {"class_type": "WanImageToVideo", "inputs": {"positive": ["6", 0], "width": 832, "height": 480, "length": 81, "start_image": ["7", 0], "end_image": ["8", 0]}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"text": "x"}},
        "7": {"class_type": "LoadImage", "inputs": {"image": "b.png"}},
        "8": {"class_type": "LoadImage", "inputs": {"image": "a.png"}}
    });
    let workflow = workflow(graph);
    assert_eq!(workflow.kind, Kind::FirstAndLast);
    assert_eq!(spots(&workflow, "picture"), ["7.image"]);
    assert_eq!(spots(&workflow, "last_picture"), ["8.image"]);
    let wish = json!({"prompt": "x", "picture": "/a.png", "last_picture": "/b.png", "length": 2.5});
    assert_eq!(filled(&workflow, wish)["4"]["inputs"]["length"], 40);
}

#[test]
fn speech_and_music_are_told_apart() {
    let speech = workflow(json!({
        "14": {"class_type": "FishS2VoiceCloneTTS", "inputs": {"text": ["45", 0], "seed": 4, "chunk_length": 200, "reference_text": "", "reference_audio": ["15", 0]}},
        "15": {"class_type": "LoadAudio", "inputs": {"audio": "me.mp3"}},
        "16": {"class_type": "PreviewAudio", "inputs": {"audio": ["14", 0]}},
        "45": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "Hi"}}
    }));
    assert_eq!(speech.kind, Kind::Speech);
    assert_eq!(keys(&speech), ["prompt", "voice", "seed", "reference_text"]);
    // Without another voice, that of the workflow stays.
    let graph = filled(&speech, json!({"prompt": "Hello"}));
    assert_eq!(graph["15"]["inputs"]["audio"], "me.mp3");

    let music = workflow(json!({
        "1": {"class_type": "SaveAudioMP3", "inputs": {"audio": ["2", 0]}},
        "2": {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["3", 0]}},
        "3": {"class_type": "KSampler", "inputs": {"seed": 1, "positive": ["4", 0], "negative": ["6", 0], "latent_image": ["5", 0]}},
        "4": {"class_type": "TextEncodeAceStepAudio", "inputs": {"tags": "rock", "lyrics": "la", "duration": 60}},
        "5": {"class_type": "EmptyAceStepLatentAudio", "inputs": {"seconds": 60}},
        "6": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}}
    }));
    assert_eq!(music.kind, Kind::Music);
    assert_eq!(keys(&music), ["prompt", "length", "seed", "lyrics"]);
    assert_eq!(spots(&music, "length"), ["4.duration", "5.seconds"]);
}

#[test]
fn mistakes_in_the_inputs_are_explained() {
    let mut workflow = workflow(references());
    let pictures = workflow
        .fields
        .iter_mut()
        .find(|f| f.role == Role::Pictures);
    pictures.unwrap().spots.swap(0, 2);
    workflow.fields.push(Field {
        key: "Size".into(),
        label: "Size".into(),
        takes: Takes::Whole,
        spots: vec![Spot::new("136", "width"), Spot::new("500", "x")],
        ..Field::default()
    });
    let issues = workflow.issues();
    let has = |text: &str| issues.iter().any(|i| i.is_serious && i.text.contains(text));
    assert!(has("not in their order"), "{issues:?}");
    assert!(has("#136.width is read from #144"), "{issues:?}");
    assert!(has("there is no node #500") && has("may only have a-z"));
    assert!(problem(&workflow, json!({})).contains("have to be set up again"));
}

#[test]
fn a_trial_shows_what_every_input_does() {
    let mut workflow = workflow(references());
    let (changes, idle) = trial(&workflow).unwrap();
    assert!(idle.is_empty(), "{idle:?}");
    assert!(
        changes.iter().any(|c| c == "#132.value: 3 became 4.0"),
        "{changes:?}"
    );
    assert!(changes.iter().any(|c| c == "#146 LoadImage was taken away"));
    // The answer is thrown away before anything reads it.
    workflow.fields.push(Field {
        key: "idle".into(),
        label: "Idle".into(),
        standard: Some("match".into()),
        takes: Takes::Choice,
        options: vec!["match".into()],
        spots: vec![Spot::new("136", "ref_image_size")],
        ..Field::default()
    });
    assert_eq!(trial(&workflow).unwrap().1, ["idle"]);
}

#[test]
fn changes_are_listed() {
    let before = Graph::from_value(picture()).unwrap();
    let mut after = before.clone();
    after.set(&Spot::new("6", "text"), "b".into());
    after.remove("7");
    let all = [
        r#"#6.text: "a cat" became "b""#,
        "#7 CLIPTextEncode was taken away",
    ];
    assert_eq!(changes(&before, &after), all);
}

#[test]
fn much_larger_videos_are_noticed() {
    let workflow = workflow(picture());
    let size = |w, h| oversized(&workflow, &Given::new(), (w, h));
    assert_eq!(size(3840, 2160), Some((1024, 768)));
    assert_eq!(size(2160, 3840), Some((768, 1024)));
    assert_eq!(size(1100, 800), None);
    let wish = given(json!({"width": 3840, "height": 2160}));
    assert_eq!(oversized(&workflow, &wish, (3840, 2160)), None);
}

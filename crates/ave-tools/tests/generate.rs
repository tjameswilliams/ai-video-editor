//! Makes media with a server that acts like ComfyUI.

mod common;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use ave_ai::{Cancel, Tools};
use ave_connect::pretend::Server;
use ave_connect::{Kind, Role, Workflow, describe};
use ave_export::{Part, save_part};
use ave_store::{MediaItem, MediaKind};
use ave_tools::{COMFY, COMFY_HELPER, ComfySettings, Helper, Helpers};
use common::{Setup, has, setup};
use image::{ImageFormat, RgbImage};
use serde_json::{Value, json};

/// A workflow that turns a picture into a video.
fn to_video() -> Value {
    json!({
        "1": {"class_type": "LoadImage", "_meta": {"title": "Start image"}, "inputs": {"image": "example.png"}},
        "2": {"class_type": "CLIPTextEncode", "_meta": {"title": "Prompt"}, "inputs": {"text": "a dog", "clip": ["7", 0]}},
        "3": {"class_type": "WanImageToVideo", "inputs": {"positive": ["2", 0], "negative": ["2", 0], "start_image": ["1", 0], "width": 32, "height": 16, "length": 21}},
        "4": {"class_type": "KSampler", "inputs": {"seed": 5, "model": ["7", 0], "latent_image": ["3", 0]}},
        "5": {"class_type": "CreateVideo", "inputs": {"images": ["4", 0], "fps": 10}},
        "7": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "a.safetensors"}},
        "9": {"class_type": "SaveVideo", "inputs": {"video": ["5", 0]}},
    })
}

/// Changes whole videos.
fn change_video() -> Value {
    json!({
        "1": {"class_type": "LoadVideo", "_meta": {"title": "Source video"}, "inputs": {"file": "example.mp4"}},
        "2": {"class_type": "CLIPTextEncode", "_meta": {"title": "Prompt"}, "inputs": {"text": "a dog", "clip": ["7", 0]}},
        "3": {"class_type": "EditVideo", "inputs": {"positive": ["2", 0], "video": ["1", 0], "width": 16, "height": 8}},
        "4": {"class_type": "KSampler", "inputs": {"seed": 5, "model": ["7", 0], "latent_image": ["3", 0]}},
        "7": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "a.safetensors"}},
        "9": {"class_type": "SaveVideo", "inputs": {"video": ["4", 0]}},
    })
}

fn workflow(id: &str, name: &str, graph: Value) -> Workflow {
    let graph = ave_connect::Graph::from_value(graph).unwrap();
    Workflow {
        id: id.into(),
        ..describe(name, graph)
    }
}

impl Setup {
    fn add_workflow(&self, workflow: &Workflow) {
        let mut library = self.here.library.lock().unwrap();
        library.save_workflow(&workflow.id, workflow).unwrap();
    }

    fn use_server(&self, server: &Server) {
        let settings = ComfySettings {
            address: server.address.clone(),
        };
        let mut library = self.here.library.lock().unwrap();
        library.set_setting(COMFY, &settings).unwrap();
    }

    fn media(&self) -> Vec<MediaItem> {
        let library = self.here.library.lock().unwrap();
        library.media(&self.here.project).unwrap()
    }

    /// With a server that makes a video like that of the project.
    fn generating() -> (Self, Server, String) {
        let (s, clip) = Self::with_clip();
        let (talk, other) = (
            s.folder.path().join("talk.mp4"),
            s.folder.path().join("b.mp4"),
        );
        let all = Part {
            span: 0.0..6.0,
            within: None,
            sound: true,
        };
        save_part(&talk, &all, &other, |_| true).unwrap();
        let video = std::fs::read(other).unwrap();
        let server = Server::new(&[("made.mp4", &video)]);
        s.use_server(&server);
        let mut animate = workflow("11111111-a", "Animate", to_video());
        assert_eq!(animate.kind, Kind::PictureToVideo);
        animate.about = "Brings a picture to life".into();
        s.add_workflow(&animate);
        (s, server, clip)
    }
}

#[test]
fn workflows_are_explained() {
    let mut s = setup();
    has(&s.run("list_workflows", json!({})), "no workflows yet");
    let (mut s, _server, _) = Setup::generating();
    let mut off = workflow("2", "Old one", change_video());
    off.is_off = true;
    s.add_workflow(&off);
    let text = s.run("list_workflows", json!({}));
    has(&text, "Workflow 11111111 \"Animate\": Picture to video");
    has(&text, "Brings a picture to life");
    assert!(!text.contains("Old one"));
    let text = s.run("read_workflow", json!({"workflow": "animate"}));
    has(&text, "- prompt: text");
    has(&text, "- width: whole number");
    let error = s.fails("read_workflow", json!({"workflow": "Old one"}));
    has(&error, "There are: Animate");
}

#[test]
fn media_is_generated_and_added() {
    let (mut s, server, clip) = Setup::generating();
    let inputs = json!({"prompt": "A dog runs, fast!", "picture": clip});
    let text = s.run("generate", json!({"workflow": "Animate", "inputs": inputs}));
    has(
        &text,
        "\"A dog runs, fast\": video, 6 seconds, 64 x 32, not used",
    );
    has(&text, "Its seed is");

    // The last frame of the clip was sent, and the prompt.
    let (name, picture) = server.state().uploads[0].clone();
    let picture = image::load_from_memory(&picture).unwrap().to_rgb8();
    assert!(picture.get_pixel(5, 5)[0] > 190, "{picture:?}");
    let ran = server.state().runs[0].clone();
    assert_eq!(ran["1"]["inputs"]["image"], json!(name));
    assert_eq!(ran["2"]["inputs"]["text"], "A dog runs, fast!");

    let made = s.media().remove(0);
    assert_eq!(made.origin.prompt.as_deref(), Some("A dog runs, fast!"));
    assert_eq!(made.origin.workflow_id.as_deref(), Some("11111111-a"));
    assert_eq!(
        Some(json!(made.origin.seed)),
        Some(ran["4"]["inputs"]["seed"].clone())
    );
    assert_eq!(made.origin.sources.len(), 1);
    assert!(
        made.origin
            .source_clip
            .is_some_and(|c| c.starts_with(&clip))
    );
    let library = s.here.library.lock().unwrap();
    let kept = library.media_workflow(&s.here.project, &made.id).unwrap();
    let kept: Value = serde_json::from_str(&kept.unwrap()).unwrap();
    assert_eq!(kept, ran);
}

#[test]
fn what_was_made_is_made_again_in_its_place() {
    let (mut s, server, clip) = Setup::generating();
    let inputs = json!({"prompt": "A dog", "picture": format!("{clip}@2.05"), "seed": 7});
    s.run(
        "generate",
        json!({"workflow": "Animate", "inputs": inputs, "name": "Dog"}),
    );
    s.run("add_clip", json!({"media": "Dog"}));
    let old = s.media().remove(0);
    // Another clip in its place does not matter: it was the file that counted.
    s.run("trim_item", json!({"id": clip, "start": 3}));
    let frame = server.state().uploads[0].1.clone();

    let length = json!({"of": "talk.mp4", "last_frames": 20});
    s.run("save_part", length);
    let shorter = s.media().remove(0);
    let file = s.here.library.lock().unwrap().file_path(&shorter.file);
    server.state().makes[0].1 = std::fs::read(file).unwrap();
    let again = json!({"of": "Dog", "inputs": {"prompt": "A cat", "seed": null}});
    let text = s.run("generate_again", again);
    has(&text, "Made:\nFile");
    has(&text, "\"Dog 2\": video, 2 seconds");
    has(&text, "It took the place of the old one:\nNow: Clip");

    let new = s.media().remove(0);
    let clips = &s.timeline().tracks[0].clips;
    let swapped = clips.iter().find(|c| c.file == new.file).unwrap();
    assert!((swapped.trim_end - 2.0).abs() < 0.02, "{swapped:?}");
    assert!(clips.iter().all(|c| c.file != old.file));
    assert_eq!(new.origin.prompt.as_deref(), Some("A cat"));
    assert_ne!(new.origin.seed, Some(7));
    let state = server.state();
    assert_eq!(state.uploads[1].1, frame, "another frame was sent");
    drop(state);
    let error = s.fails("generate_again", json!({"of": "talk.mp4"}));
    has(&error, "was not made with a workflow");
}

#[test]
fn large_videos_are_asked_about() {
    let (mut s, server, clip) = Setup::generating();
    let mut change = workflow("22222222", "Change", change_video());
    assert_eq!(change.kind, Kind::VideoToVideo);
    let key = change.field(Role::Video).unwrap().key.clone();
    for field in &mut change.fields {
        if field.role == Role::Video {
            field.max = Some(4.0);
        }
    }
    s.add_workflow(&change);
    let wish = |video: &str, more: Value| {
        let mut wish = json!({"workflow": "Change", "inputs": {"prompt": "blue"}});
        wish["inputs"][&key] = video.into();
        wish["shrink"] = more;
        wish
    };
    let error = s.fails("generate", wish("talk.mp4", json!(null)));
    has(&error, "at most 4 seconds, and \"talk.mp4\" is 6 long");
    let part = format!("{clip}@1-3");
    let error = s.fails("generate", wish(&part, json!(null)));
    has(&error, "is 64 x 32, but this makes 16 x 8");
    assert!(server.state().uploads.is_empty());

    let text = s.run("generate", wish(&part, json!(true)));
    has(&text, "was made smaller first");
    let sent = s.folder.path().join("sent.mp4");
    std::fs::write(&sent, &server.state().uploads[0].1).unwrap();
    let info = ave_media::probe(&sent).unwrap();
    let video = info.video.unwrap();
    assert_eq!((video.width, video.height), (16, 8));
    assert!((info.duration - 2.0).abs() < 0.1 && info.audio.is_some());
}

#[test]
fn wrong_files_are_refused() {
    let (mut s, server, clip) = Setup::generating();
    let mut wish = |picture: &str| {
        let inputs = json!({"prompt": "x", "picture": picture});
        s.fails("generate", json!({"workflow": "Animate", "inputs": inputs}))
    };
    has(
        &wish("nothing"),
        "`picture`: There is no file or clip nothing",
    );
    has(&wish("talk.mp4@9"), "only 6 seconds long");
    has(&wish(&format!("{clip}@9")), "This clip is from 0 to 6");
    let inputs = json!({"prompt": "x", "style": "y"});
    let error = s.fails("generate", json!({"workflow": "Animate", "inputs": inputs}));
    has(&error, "There is no `style`");
    assert!(server.state().runs.is_empty());

    server.state().fails = Some("Out of memory".into());
    let inputs = json!({"prompt": "x", "picture": "logo.png"});
    let error = s.fails("generate", json!({"workflow": "Animate", "inputs": inputs}));
    has(&error, "Out of memory");
    assert_eq!(s.media().len(), 2);
}

#[test]
fn generating_can_be_stopped() {
    let (mut s, server, _) = Setup::generating();
    server.state().takes = Duration::from_secs(60);
    let cancel = Cancel::default();
    let stop = cancel.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(400));
        stop.cancel();
    });
    let inputs = json!({"prompt": "x", "picture": "logo.png"});
    let wish = json!({"workflow": "Animate", "inputs": inputs});
    let error = s.tools.run("generate", wish, &cancel).unwrap_err();
    assert_eq!(error, "Stopped");
}

#[test]
fn last_frames_can_be_cut_off() {
    let (mut s, _server, _) = Setup::generating();
    let mut animate = workflow("3", "Shorter", to_video());
    animate.cut_frames = 5;
    s.add_workflow(&animate);
    let inputs = json!({"prompt": "x", "picture": "logo.png"});
    s.run("generate", json!({"workflow": "Shorter", "inputs": inputs}));
    let seconds = s.media()[0].size.duration.unwrap();
    assert!((seconds - 5.5).abs() < 0.06, "{seconds}");
}

#[test]
fn parts_and_frames_are_saved() {
    let (mut s, clip) = Setup::with_clip();
    let text = s.run("save_part", json!({"of": "talk.mp4", "last_frames": 10}));
    has(&text, "\"End of talk.mp4\": video, 1 seconds");
    let text = s.run(
        "save_part",
        json!({"of": format!("{clip}@1-3"), "name": "Middle"}),
    );
    has(&text, "\"Middle\": video, 2 seconds");
    let text = s.run("save_frame", json!({"of": "talk.mp4@2"}));
    has(&text, "\"talk.mp4 at 2\": picture, 64 x 32");
    let text = s.run("save_frame", json!({"at": 6}));
    has(&text, "\"Frame at 6\": picture, 640 x 360");
    assert_eq!(s.media()[0].kind, MediaKind::Image);
    has(&s.fails("save_frame", json!({})), "either");
    has(&s.fails("save_frame", json!({"of": "logo.png"})), "already");
    has(&s.fails("save_frame", json!({"at": 7})), "ends at 6");
}

#[test]
fn workflows_are_built_and_run() {
    let (mut s, server, _) = Setup::generating();
    let mut png = std::io::Cursor::new(vec![]);
    RgbImage::new(8, 8)
        .write_to(&mut png, ImageFormat::Png)
        .unwrap();
    server.state().makes = vec![("a.png".into(), png.into_inner())];
    server.state().nodes = json!({"LoadImage": {
        "display_name": "Load Image", "category": "image", "output": ["IMAGE"],
        "input": {"required": {"image": [["a.png"]]}}
    }});
    server.state().models = vec!["loras".into()];
    has(
        &s.run("search_nodes", json!({"words": "image load"})),
        "LoadImage",
    );
    has(
        &s.run("explain_node", json!({"node": "LoadImage"})),
        "Outputs: 0: IMAGE",
    );
    has(&s.run("list_models", json!({"kind": "loras"})), "loras");
    has(
        &s.fails("explain_node", json!({"node": "Nope"})),
        "search_nodes",
    );

    let graph = json!({
        "1": {"class_type": "LoadImage", "inputs": {"image": "x.png"}},
        "9": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
    });
    let wish = json!({"graph": graph, "files": {"1.image": "logo.png"}, "name": "Copy", "save_as": "Copier"});
    let text = s.run("run_graph", wish);
    has(&text, "\"Copy\": picture, 8 x 8");
    let name = server.state().uploads[0].0.clone();
    assert_eq!(server.state().runs[0]["1"]["inputs"]["image"], json!(name));
    has(
        &s.run("read_graph", json!({"workflow": "Copier"})),
        "SaveImage",
    );
    let error = s.fails(
        "run_graph",
        json!({"graph": graph, "files": {"9.images": "logo.png"}}),
    );
    has(&error, "#9.images does not load a file");
}

#[test]
fn tools_of_other_programs_are_used() {
    let mut s = setup();
    has(&s.run("list_outside_tools", json!({})), "No programs");
    let helper = Helper {
        id: COMFY_HELPER.into(),
        name: "Fake".into(),
        command: "no-such-program".into(),
        is_on: true,
        ..Helper::default()
    };
    s.tools.helpers = Some(Helpers {
        all: vec![helper.clone()],
        programs: Arc::default(),
        secrets: Arc::new(|_| Ok(Default::default())),
        comfy: "http://here:1".into(),
    });
    has(&s.run("list_outside_tools", json!({})), "There are: Fake");
    let error = s.fails("list_outside_tools", json!({"program": "fake"}));
    has(&error, "is not on this computer");
    let wish = json!({"program": "Fake", "tool": "install_node"});
    has(&s.fails("use_outside_tool", wish), "did not allow");
    let program = helper.program(Default::default(), "http://here:1");
    assert_eq!(program.variables["COMFYUI_URL"], "http://here:1");

    let file = s.run("write_file", json!({"name": "../a b.json", "text": "{}"}));
    assert!(file.ends_with("ai-video-editor/_a b.json"), "{file}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
    std::fs::remove_file(&file).unwrap();
}

#[test]
fn files_are_imported() {
    let mut s = setup();
    let path = s.folder.path().join("talk.mp4");
    let text = s.run("import_file", json!({"path": path, "name": "Copy"}));
    has(&text, "\"Copy\": video, 6 seconds");
    has(
        &s.fails("import_file", json!({"path": "/no/file"})),
        "no file /no/file",
    );
    has(
        &s.fails("import_file", json!({"path": "talk.mp4"})),
        "start with /",
    );
}

#[test]
fn text_is_spoken_with_a_voice_from_the_project() {
    let (mut s, _, _) = Setup::generating();
    // Speech as a service of ComfyUI returns it: only sound.
    let (talk, spoken) = (
        s.folder.path().join("talk.mp4"),
        s.folder.path().join("spoken.wav"),
    );
    ave_media::save_sound(&talk, 0.0..2.0, &spoken).unwrap();
    let server = Server::new(&[("spoken.wav", &std::fs::read(&spoken).unwrap())]);
    s.use_server(&server);
    let speech = workflow(
        "22222222-a",
        "My voice",
        json!({
            "14": {"class_type": "FishS2VoiceCloneTTS", "inputs": {"text": ["45", 0], "seed": 4, "reference_audio": ["15", 0]}},
            "15": {"class_type": "LoadAudio", "inputs": {"audio": "me.mp3"}},
            "16": {"class_type": "PreviewAudio", "inputs": {"audio": ["14", 0]}},
            "45": {"class_type": "PrimitiveStringMultiline", "inputs": {"value": "Hi"}}
        }),
    );
    assert_eq!(speech.kind, Kind::Speech);
    s.add_workflow(&speech);
    has(&s.run("list_workflows", json!({})), "\"My voice\": Speech");

    let words = "Welcome back. Today, we start over.";
    let wish =
        json!({"workflow": "My voice", "inputs": {"prompt": words, "voice": "talk.mp4@1-2"}});
    s.run("generate", wish);
    let ran = server.state().runs[0].clone();
    assert_eq!(ran["45"]["inputs"]["value"], words);
    assert_ne!(ran["15"]["inputs"]["audio"], "me.mp3");
    let made = s.media().remove(0);
    assert_eq!(made.kind, MediaKind::Audio);
    assert_eq!(made.origin.prompt.as_deref(), Some(words));

    s.run("add_clip", json!({"media": made.id}));
    let is_placed = |c: &ave_core::model::Clip| c.file == made.file;
    assert!(
        s.timeline()
            .tracks
            .iter()
            .any(|t| t.clips.iter().any(is_placed))
    );
}

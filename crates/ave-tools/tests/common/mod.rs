//! A project with a video and a picture, and tools to work on it.

#![allow(dead_code)]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ave_ai::{Access, Cancel, Model, Output, Tools};
use ave_core::model::Timeline;
use ave_media::{MediaWriter, OutputSettings, Quality, nv12_frame};
use ave_store::{Edit, Library, MediaDetails, MediaKind, MediaSize, NewMedia};
use ave_tools::{Change, ExportWish, Host, Plan, Toolbox};
use serde_json::{Value, json};
use tempfile::TempDir;

#[derive(Clone)]
pub struct Here {
    pub library: Arc<Mutex<Library>>,
    pub project: String,
    pub plans: Arc<Mutex<Vec<Plan>>>,
    pub exports: Arc<Mutex<Vec<ExportWish>>>,
}

impl Host for Here {
    fn library(&self, work: Box<dyn FnOnce(&mut Library) + Send>) {
        work(&mut self.library.lock().unwrap());
    }

    fn edit(&self, project: &str, change: Change) -> Result<(), String> {
        let label = Edit {
            label: "AI changes",
            group: Some("run"),
        };
        let mut library = self.library.lock().unwrap();
        let edited = library.edit(project, label, change);
        edited.map(|_| ()).map_err(|e| e.to_string())
    }

    fn show_plan(&self, plan: &Plan) {
        self.plans.lock().unwrap().push(plan.clone());
    }

    fn export(&self, _: &str, wish: ExportWish) -> Result<PathBuf, String> {
        self.exports.lock().unwrap().push(wish);
        Ok("/videos/Test.mp4".into())
    }
}

pub struct Setup {
    pub folder: TempDir,
    pub here: Here,
    pub tools: Toolbox,
}

/// Six seconds that get brighter, with a hum that is silent from 2 to 4.
pub fn write_video(path: &Path) {
    let settings = OutputSettings {
        width: 64,
        height: 32,
        frame_rate: (10, 1),
        quality: Quality::High,
        sound: true,
    };
    let mut writer = MediaWriter::create(path, &settings).unwrap();
    for i in 0..60u32 {
        let mut frame = nv12_frame(64, 32);
        frame.data_mut(0).fill(20 + 3 * i as u8);
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
        let loud = if (20..40).contains(&i) { 0.0 } else { 0.4 };
        let sound: Vec<_> = (0..4800)
            .map(|s| [((i * 4800 + s) as f32 * 0.05).sin() * loud; 2])
            .collect();
        writer.write_sound(&sound).unwrap();
    }
    writer.finish().unwrap();
}

pub fn setup() -> Setup {
    let folder = TempDir::new().unwrap();
    let mut library = Library::open(folder.path().join("library")).unwrap();
    let timeline = Timeline {
        width: 640,
        height: 360,
        frame_rate: 10.0,
        ..Timeline::default()
    };
    let project = library.create_project("Test", None, &timeline).unwrap();
    let video = folder.path().join("talk.mp4");
    write_video(&video);
    let picture = folder.path().join("logo.png");
    image::RgbImage::from_pixel(40, 20, image::Rgb([250, 20, 20]))
        .save(&picture)
        .unwrap();
    for (path, kind, size) in [
        (&video, MediaKind::Video, (Some(6.0), 64, 32)),
        (&picture, MediaKind::Image, (None, 40, 20)),
    ] {
        let incoming = library.importer().copy(path).unwrap();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let media = NewMedia {
            kind,
            details: MediaDetails {
                name,
                ..MediaDetails::default()
            },
            size: MediaSize {
                duration: size.0,
                width: Some(size.1),
                height: Some(size.2),
            },
            origin: Default::default(),
            workflow: None,
        };
        library.add_media(&project, incoming, &media).unwrap();
    }
    let here = Here {
        library: Arc::new(Mutex::new(library)),
        project: project.clone(),
        plans: Arc::default(),
        exports: Arc::default(),
    };
    let tools = Toolbox {
        host: Box::new(here.clone()),
        project,
        off: HashSet::new(),
        plan: None,
        follows_plan: false,
        writer: Access {
            model: Model::default(),
            key: String::new(),
        },
        reviewer: None,
        keys: Arc::new(ave_ai::MemoryKeys::default()),
        helpers: None,
        crew: None,
    };
    Setup {
        folder,
        here,
        tools,
    }
}

impl Setup {
    pub fn try_to(&mut self, tool: &str, input: Value) -> Result<Output, String> {
        self.tools.run(tool, input, &Cancel::default())
    }

    pub fn run(&mut self, tool: &str, input: Value) -> String {
        match self.try_to(tool, input) {
            Ok(output) => output.text,
            Err(e) => panic!("{tool}: {e}"),
        }
    }

    pub fn fails(&mut self, tool: &str, input: Value) -> String {
        let before = self.timeline();
        let error = self.try_to(tool, input).map(|o| o.text).unwrap_err();
        assert_eq!(before, self.timeline(), "{tool} changed something");
        error
    }

    pub fn timeline(&self) -> Timeline {
        let library = self.here.library.lock().unwrap();
        library.open_project(&self.here.project).unwrap().timeline
    }

    /// Adds a video without sound to the project.
    pub fn add_file(&self, path: &Path, seconds: f64, (width, height): (u32, u32)) {
        let mut library = self.here.library.lock().unwrap();
        let incoming = library.importer().copy(path).unwrap();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let media = NewMedia {
            kind: MediaKind::Video,
            details: MediaDetails {
                name,
                ..MediaDetails::default()
            },
            size: MediaSize {
                duration: Some(seconds),
                width: Some(width),
                height: Some(height),
            },
            origin: Default::default(),
            workflow: None,
        };
        library
            .add_media(&self.here.project, incoming, &media)
            .unwrap();
    }

    /// The short ids of the clips on a track.
    pub fn clips(&self, track: usize) -> Vec<String> {
        let clips = &self.timeline().tracks[track].clips;
        clips.iter().map(|c| c.id[..8].to_string()).collect()
    }

    pub fn with_clip() -> (Self, String) {
        let mut s = setup();
        s.run("add_clip", json!({"media": "talk.mp4"}));
        let clip = s.clips(0).remove(0);
        (s, clip)
    }
}

#[track_caller]
pub fn has(text: &str, words: &str) {
    assert!(text.contains(words), "no {words:?} in:\n{text}");
}

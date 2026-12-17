//! Makes close zooms sharper with SeedVR2 in ComfyUI.

use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_connect::{Comfy, Graph};
use ave_core::model::{Clip, Id, Timeline, Track};
use ave_core::plan::PreparedTimeline;
use ave_core::sharp::{SharpCopy, SharpFile, ZoomedPart};
use ave_core::time::FrameRate;
use ave_core::zoom::Zoom;
use ave_export::{ExportOptions, export};
use ave_media::{Quality, probe};
use serde::Deserialize;
use serde_json::{Value, json};
use tempfile::TempDir;

use crate::describe::num;
use crate::input::{number, object, parse, switch, text};
use crate::making::{COMFY, ComfySettings, Stage, run};
use crate::{Def, Group, Host, Refused, Toolbox, find_clip, library};

type Done = Result<Output, String>;

/// ComfyUI holds every frame of a run in memory, so long zooms are made in parts
/// of at most this many seconds. This is for a picture of 1080p.
const LONGEST_PART: f64 = 12.0;
const USUAL_PIXELS: f64 = 1920.0 * 1080.0;
const SHORTEST_PART: f64 = 2.0;
const LONGEST: f64 = 120.0;
const SHORTEST: f64 = 0.1;
/// Less than this many times more pixels across is not worth the wait.
const LEAST_GAIN: f64 = 1.1;
/// From this many pixels on, the model works in tiles to save memory.
const MANY_PIXELS: f64 = 3_000_000.0;
/// Gigabytes of memory that the large model needs.
const FOR_LARGE: f64 = 24.0;

/// The best first.
const LARGE_MODELS: [&str; 3] = [
    "seedvr2_ema_7b_fp16.safetensors",
    "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors",
    "seedvr2_ema_7b-Q4_K_M.gguf",
];
const SMALL_MODELS: [&str; 4] = [
    "seedvr2_ema_3b_fp16.safetensors",
    "seedvr2_ema_3b_fp8_e4m3fn.safetensors",
    "seedvr2_ema_3b-Q8_0.gguf",
    "seedvr2_ema_3b-Q4_K_M.gguf",
];

const NODES: [&str; 5] = [
    "SeedVR2VideoUpscaler",
    "SeedVR2LoadDiTModel",
    "SeedVR2LoadVAEModel",
    "VHS_LoadVideo",
    "VHS_VideoCombine",
];
/// The node that saves the result.
const RESULT: &str = "5";

/// How far it is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Sharpening {
    /// The zoom is drawn and handed over.
    Preparing,
    /// One of so many parts is being made.
    Part {
        number: usize,
        of: usize,
        stage: Stage,
    },
}

/// What came of it.
#[derive(Debug, Clone, PartialEq)]
pub struct Sharpened {
    /// The size of the picture before and after.
    pub from: (u32, u32),
    pub to: (u32, u32),
    pub model: String,
}

/// What has to be made for a zoom.
#[derive(Debug, Clone, PartialEq)]
struct Work {
    part: ZoomedPart,
    /// The shape of the picture, and its size in as many pixels as it has and as
    /// it needs.
    shown: (u32, u32),
    from: (u32, u32),
    to: (u32, u32),
    /// Seconds from the start of the zoom to the first frame.
    delay: f64,
    frames: u64,
    rate: FrameRate,
}

/// What the ComfyUI of people can do.
#[derive(Debug, Clone, PartialEq)]
struct Abilities {
    model: String,
    vae: String,
    device: String,
    memory: f64,
}

/// Makes a sharper copy of what a zoom shows and puts it in its place. `zoom` is
/// one of [`Clip::all_zooms`]. This takes long.
pub fn sharpen(
    host: &dyn Host,
    project: &str,
    clip: &str,
    zoom: &Zoom,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Sharpening),
) -> Result<Sharpened, String> {
    progress(Sharpening::Preparing);
    let id = project.to_string();
    let (timeline, folder, settings, importer) = library(host, move |l| {
        let timeline = l.open_project(&id)?.timeline;
        let settings: Option<ComfySettings> = l.setting(COMFY)?;
        Ok((timeline, l.file_path(""), settings, l.importer()))
    })?;
    let work = Work::new(&timeline, clip, zoom, &folder)?;
    let comfy = Comfy::new(&settings.unwrap_or_default().address);
    let can = abilities(&comfy, cancel)?;

    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let source = temporary.path().join(format!("zoom-{}.mp4", Id::new()));
    work.draw(&folder, &source, cancel)?;
    let uploaded = comfy.upload(&source, cancel).map_err(|e| e.to_string())?;

    let pixels = f64::from(work.to.0) * f64::from(work.to.1);
    let longest = LONGEST_PART * (USUAL_PIXELS / pixels).min(1.0);
    let seconds = work.rate.time_of(work.frames);
    let count = (seconds / longest.max(SHORTEST_PART)).ceil().max(1.0) as u64;
    let each = work.frames.div_ceil(count);
    let mut effort = Effort::usual(can.memory, pixels);
    let mut files = vec![];
    for number in 0..count {
        let first = number * each;
        let frames = each.min(work.frames.saturating_sub(first));
        if frames == 0 {
            break;
        }
        let made = temporary.path().join(format!("part-{number}"));
        std::fs::create_dir(&made).map_err(|e| e.to_string())?;
        let mut tell = |stage| {
            progress(Sharpening::Part {
                number: number as usize + 1,
                of: count as usize,
                stage,
            });
        };
        let file = loop {
            let graph = work.graph(&uploaded, &can, effort, first, frames);
            let done = run(&comfy, &graph, Some(RESULT), &made, cancel, &mut tell);
            match done {
                Ok(mut files) => break files.pop().ok_or("ComfyUI made nothing")?,
                Err(e) if is_out_of_memory(&e) => {
                    effort = effort.less().ok_or(
                        "ComfyUI ran out of memory, even with the least effort. Free memory there, as other models that are loaded count too, or make the zoom shorter",
                    )?;
                    comfy.free_memory(cancel);
                }
                Err(e) => return Err(e),
            }
        };
        let duration = work.rate.time_of(frames);
        let info = probe(&file).map_err(|e| format!("The result: {e}"))?;
        if info.video.is_none() || info.duration < duration - work.rate.time_of(3) {
            return Err("ComfyUI made less than the whole zoom. Try again".into());
        }
        let incoming = importer.copy(&file).map_err(|e| e.to_string())?;
        let file = library(host, move |l| l.keep_file(incoming))?;
        files.push(SharpFile { file, duration });
    }

    let copy = SharpCopy {
        files,
        delay: work.delay,
        width: work.shown.0,
        height: work.shown.1,
        of: work.part.key.clone(),
    };
    let clip = clip.to_string();
    host.edit(
        project,
        Box::new(move |t| {
            t.add_sharp_copy(&clip, copy).map_err(|_| {
                Refused("The clip or zoom was changed while it was made sharper. Try again".into())
            })
        }),
    )?;
    Ok(Sharpened {
        from: work.from,
        to: work.to,
        model: can.model,
    })
}

impl Work {
    fn new(timeline: &Timeline, id: &str, zoom: &Zoom, folder: &Path) -> Result<Self, String> {
        let clip = timeline.clip(id).ok_or("The clip is gone")?;
        let part = timeline.zoomed_part(id, zoom).ok_or(
            "Only zooms of videos that play at an even speed can be made sharper, not of held frames or while the speed changes",
        )?;
        let seconds = part.clip.duration();
        if seconds < SHORTEST {
            return Err("The zoom is too short".into());
        }
        if seconds > LONGEST {
            return Err(format!(
                "The zoom lasts {} seconds, and at most {LONGEST} can be made sharper. Make it shorter, or cut the clip in two",
                num(seconds)
            ));
        }
        let rate = FrameRate::new(timeline.frame_rate);
        let start = clip.start + zoom.start.max(0.0);
        let mut first = rate.time_of(rate.frame_at(start));
        if first < start - 1e-6 {
            first = rate.time_of(rate.frame_at(start) + 1);
        }
        let delay = (first - start).max(0.0);

        let info = probe(&folder.join(&clip.file)).map_err(|e| e.to_string())?;
        let shown = info.video.ok_or("The clip has no picture")?.shown_size();
        let shown = match clip.rotation.is_sideways() {
            true => (shown.1, shown.0),
            false => shown,
        };
        let mut work = Self {
            part,
            shown,
            from: shown,
            to: shown,
            delay,
            frames: rate.frames_in(seconds - delay),
            rate,
        };
        if work.frames == 0 {
            return Err("The zoom is too short".into());
        }
        // How large it is in the video.
        let (wide, high) = (f64::from(shown.0), f64::from(shown.1));
        let room = (
            f64::from(timeline.width) * clip.placement.width / 100.0,
            f64::from(timeline.height) * clip.placement.height / 100.0,
        );
        let fit = (room.0 / wide).min(room.1 / high);
        work.to = (even(wide * fit), even(high * fit));
        let scale = work.closest();
        work.from = size_for(shown, wide / scale);
        if f64::from(work.to.0) / f64::from(work.from.0) < LEAST_GAIN {
            return Err(format!(
                "It is sharp already: at {} times the size there are still {} x {} pixels for a picture of {} x {}",
                num(scale),
                work.from.0,
                work.from.1,
                work.to.0,
                work.to.1
            ));
        }
        Ok(work)
    }

    /// A timeline with nothing but the zoom, whose frames are those of the
    /// project.
    fn timeline(&self) -> Timeline {
        let clip = Clip {
            start: -self.delay,
            ..self.part.clip.clone()
        };
        Timeline {
            width: self.shown.0,
            height: self.shown.1,
            frame_rate: self.rate.per_second(),
            tracks: vec![Track {
                clips: vec![clip],
                ..Track::default()
            }],
            ..Timeline::default()
        }
    }

    /// The largest scale that the zoom gets to.
    fn closest(&self) -> f64 {
        let timeline = self.timeline();
        let prepared = PreparedTimeline::new(&timeline);
        let scale = |frame| {
            let plan = prepared.frame_at(self.rate.time_of(frame));
            let pictures = plan.layers.iter().flat_map(|l| l.pictures());
            pictures.map(|p| p.zoom.scale).fold(1.0, f64::max)
        };
        (0..self.frames).map(scale).fold(1.0, f64::max)
    }

    /// Draws the zoom in as many pixels as it has. More would only be blurred,
    /// and leave the model less to add.
    fn draw(&self, folder: &Path, to: &Path, cancel: &Cancel) -> Result<(), String> {
        let options = ExportOptions {
            size: Some(self.from),
            quality: Quality::High,
            ..ExportOptions::default()
        };
        let folder = folder.to_path_buf();
        let go_on = |_, _| !cancel.is_cancelled();
        let locate = move |file: &str| folder.join(file);
        let drawn = export(&self.timeline(), locate, to, &options, go_on);
        match cancel.is_cancelled() {
            true => Err("Stopped".into()),
            false => drawn.map_err(|e| e.to_string()),
        }
    }

    fn graph(
        &self,
        video: &str,
        can: &Abilities,
        effort: Effort,
        first: u64,
        frames: u64,
    ) -> Graph {
        let away = if effort.in_tiles { "cpu" } else { "none" };
        let graph = json!({
            "1": {"class_type": "VHS_LoadVideo", "inputs": {
                "video": video, "force_rate": 0, "custom_width": 0, "custom_height": 0,
                "frame_load_cap": frames, "skip_first_frames": first,
                "select_every_nth": 1, "format": "None",
            }},
            "2": {"class_type": "SeedVR2LoadDiTModel", "inputs": {
                "model": can.model, "device": can.device, "offload_device": away,
            }},
            "3": {"class_type": "SeedVR2LoadVAEModel", "inputs": {
                "model": can.vae, "device": can.device, "offload_device": away,
                "encode_tiled": effort.in_tiles, "encode_tile_size": 1024,
                "encode_tile_overlap": 128, "decode_tiled": effort.in_tiles,
                "decode_tile_size": 1024, "decode_tile_overlap": 128,
            }},
            "4": {"class_type": "SeedVR2VideoUpscaler", "inputs": {
                "image": ["1", 0], "dit": ["2", 0], "vae": ["3", 0], "seed": 42,
                "resolution": self.to.0.min(self.to.1), "max_resolution": 0,
                "batch_size": effort.together, "uniform_batch_size": false,
                "color_correction": "lab",
                "temporal_overlap": if effort.together > 5 { 2 } else { 0 },
            }},
            RESULT: {"class_type": "VHS_VideoCombine", "inputs": {
                "images": ["4", 0], "frame_rate": self.rate.per_second(), "loop_count": 0,
                "filename_prefix": "sharper_zoom", "format": "video/h264-mp4",
                "pix_fmt": "yuv420p", "crf": 12, "save_metadata": false,
                "trim_to_audio": false, "pingpong": false, "save_output": false,
            }},
        });
        Graph::from_value(graph).expect("it has the right form")
    }
}

fn even(side: f64) -> u32 {
    (side / 2.0).round().max(1.0) as u32 * 2
}

/// A size of at least this width, with both sides even, that a picture fills to
/// its edges. A dark line along one of them would be made sharper as well.
fn size_for((wide, high): (u32, u32), width: f64) -> (u32, u32) {
    let shape = f64::from(wide) / f64::from(high);
    let fills = |width: &u32| {
        let height = even(f64::from(*width) / shape);
        even(f64::from(height) * shape) >= *width
    };
    let least = even(width);
    let mut widths = (least..least + 64).step_by(2);
    let width = widths.find(fills).unwrap_or(least);
    (width, even(f64::from(width) / shape))
}

/// How much the model takes on at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Effort {
    /// Frames. With more, the result is steadier. It has to be one more than a
    /// multiple of 4.
    together: u64,
    in_tiles: bool,
}

impl Effort {
    fn usual(memory: f64, pixels: f64) -> Self {
        let frames = memory.max(8.0) * 0.5 / (pixels / 1e6);
        Self {
            together: ((frames.floor() as u64).saturating_sub(1) / 4 * 4 + 1).min(33),
            in_tiles: pixels > MANY_PIXELS,
        }
    }

    /// What to try after running out of memory.
    fn less(self) -> Option<Self> {
        let together = match (self.in_tiles, self.together) {
            (false, now) => now.min(13),
            (true, 6..) => 5,
            (true, 2..) => 1,
            (true, _) => return None,
        };
        Some(Self {
            together,
            in_tiles: true,
        })
    }
}

fn is_out_of_memory(error: &str) -> bool {
    let error = error.to_lowercase();
    error.contains("out of memory") || error.contains("outofmemory")
}

/// Looks whether ComfyUI has all that is needed.
fn abilities(comfy: &Comfy, cancel: &Cancel) -> Result<Abilities, String> {
    let nodes = comfy.nodes(cancel).map_err(|e| e.to_string())?;
    let missing: Vec<&str> = NODES
        .into_iter()
        .filter(|n| nodes.get(*n).is_none())
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "ComfyUI needs the custom nodes ComfyUI-SeedVR2_VideoUpscaler and ComfyUI-VideoHelperSuite for this. Missing: {}",
            missing.join(", ")
        ));
    }
    let options = |node: &str, input: &str| options(&nodes[node]["input"]["required"][input]);
    let models = options("SeedVR2LoadDiTModel", "model");
    let vaes = options("SeedVR2LoadVAEModel", "model");
    let device = options("SeedVR2LoadDiTModel", "device").into_iter().next();
    // Without knowing, it is taken for a small one.
    let memory = match comfy.memory(cancel) {
        Err(ave_connect::Error::Cancelled) => return Err("Stopped".into()),
        memory => memory.unwrap_or(0.0),
    };
    let model = choose(&models, memory);
    let (Some(model), Some(vae)) = (model, vaes.into_iter().next()) else {
        return Err("ComfyUI has the nodes of SeedVR2, but no models for them".into());
    };
    Ok(Abilities {
        model,
        vae,
        device: device.unwrap_or_else(|| "cuda:0".into()),
        memory,
    })
}

fn choose(models: &[String], memory: f64) -> Option<String> {
    let (large, small) = (&LARGE_MODELS[..], &SMALL_MODELS[..]);
    let order = match memory >= FOR_LARGE {
        true => [large, small].concat(),
        false => [small, large].concat(),
    };
    let known = order.iter().find_map(|m| models.iter().find(|o| o == m));
    known.or(models.first()).cloned()
}

/// What can be chosen for an input of a node, which old and new nodes write
/// differently.
fn options(input: &Value) -> Vec<String> {
    let list = input[0]
        .as_array()
        .or_else(|| input[1]["options"].as_array());
    let names = list.into_iter().flatten().filter_map(Value::as_str);
    names.map(String::from).collect()
}

pub const TOOLS: &[Def] = &[Def {
    name: "sharpen_zoom",
    group: Group::Zooms,
    about: "Makes a close zoom sharper with the SeedVR2 model in ComfyUI. A zoom has fewer pixels than the video needs, so it looks soft, above all from 1.5 times the size on. This takes minutes, so do it last, when people like the cut and the zooms, and only if they want it. The sharper picture is used only as long as the clip and the zoom stay as they are, and comes back when a change is undone.",
    input: || {
        object(&[
            ("clip*", text("The id of a video clip")),
            (
                "at*",
                number(
                    "A moment during the zoom, in seconds on the timeline. It can also be a zoom from a hotspot",
                ),
            ),
            (
                "remove",
                switch("Go back to the usual picture instead. Usually false"),
            ),
        ])
    },
    run: sharpen_zoom,
    label: "Make a zoom sharper",
}];

fn sharpen_zoom(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        clip: String,
        at: f64,
        #[serde(default)]
        remove: bool,
    }
    let wish: Wish = parse(input)?;
    let timeline = tools.timeline()?;
    let id = find_clip(&timeline, &wish.clip).map_err(|e| e.0)?;
    let clip = timeline.clip(&id).expect("just found");
    let at = wish.at - clip.start;
    let zooms = clip.all_zooms();
    let zoom = zooms.into_iter().find(|z| (z.start..=z.end).contains(&at));
    let zoom = zoom.ok_or_else(|| {
        format!(
            "There is no zoom at {}. Use get_details to see the zooms",
            num(wish.at)
        )
    })?;
    if wish.remove {
        if timeline.sharp_copy(&id, &zoom).is_none() {
            return Err("This zoom was not made sharper".into());
        }
        tools.edit(move |t| Ok(t.remove_sharp_copy(&id, &zoom)?))?;
        return Ok("The zoom shows the usual picture again.".to_string().into());
    }
    let done = sharpen(
        &*tools.host,
        &tools.project,
        &id,
        &zoom,
        cancel,
        &mut |_| {},
    )?;
    Ok(format!(
        "The zoom is made from {} x {} pixels now instead of {} x {}, with {}.",
        done.to.0, done.to.1, done.from.0, done.from.1, done.model
    )
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_filled_to_the_edges() {
        for shown in [
            (1920, 1080),
            (1080, 1920),
            (1280, 718),
            (640, 480),
            (999, 333),
        ] {
            for width in 40..300 {
                let (w, h) = size_for(shown, f64::from(width));
                assert!(w + 1 >= width && w < width + 40, "{shown:?} {width}: {w}");
                let shape = f64::from(shown.0) / f64::from(shown.1);
                assert!(even(f64::from(h) * shape) >= w && even(f64::from(w) / shape) == h);
            }
        }
    }

    #[test]
    fn less_is_tried_until_nothing_is_left() {
        let mut effort = Effort::usual(96.0, USUAL_PIXELS);
        assert_eq!((effort.together, effort.in_tiles), (21, false));
        let mut tried = vec![];
        while let Some(next) = effort.less() {
            effort = next;
            tried.push(next.together);
        }
        assert_eq!(tried, [13, 5, 1]);
        let huge = Effort::usual(0.0, 3840.0 * 2160.0);
        assert_eq!((huge.together, huge.in_tiles), (1, true));
    }

    #[test]
    fn the_best_model_that_fits_is_chosen() {
        let all = [SMALL_MODELS[2], LARGE_MODELS[1], SMALL_MODELS[0]].map(String::from);
        assert_eq!(choose(&all, 48.0).unwrap(), LARGE_MODELS[1]);
        assert_eq!(choose(&all, 12.0).unwrap(), SMALL_MODELS[0]);
        assert_eq!(choose(&["own".into()], 12.0).unwrap(), "own");
        assert_eq!(choose(&[], 12.0), None);
        let old = json!([["a", "b"], {}]);
        let new = json!(["COMBO", {"options": ["a", "b"]}]);
        assert_eq!(options(&old), options(&new));
    }
}

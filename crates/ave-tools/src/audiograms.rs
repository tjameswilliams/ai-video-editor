//! Audiograms: graphics that move with what is heard on the timeline.

use std::path::Path;
use std::sync::mpsc::channel;

use ave_ai::{Cancel, Output};
use ave_core::model::{Id, Overlay, Placement, Timeline, Track};
use ave_graphics::{Graphic, HEARD, Properties, RATE};
use ave_media::{Mixer, SAMPLE_RATE};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::graphics::{chosen, new_overlay};
use crate::input::{number, object, parse, settings, text};
use crate::joining::Progress;
use crate::transcripts::clip_in;
use crate::{Def, Group, Host, Refused, Toolbox, find_graphic, find_track, library};

type Done = Result<Output, String>;

pub const AUDIOGRAM: &str = "audiogram.bars";
/// Loudness is taken this many times a second, or less often in long ones.
const OFTEN: f64 = 30.0;
const MOST: f64 = 20_000.0;
/// Softer than this is silence, compared to the loudest there can be.
const SILENCE: f64 = 0.001;
/// Single bangs are cut off, as everything else would look small next to them.
const LOUD: f64 = 0.98;

pub const TOOLS: &[Def] = &[Def {
    name: "add_audiogram",
    group: Group::Graphics,
    about: "Puts bars, a wave or a ring on the video that move with the sound. Give a clip or track to show only its sound. An audiogram does not change by itself when the sound is edited later: call this again with `update`. Use change_graphic for its place and look.",
    input: || {
        object(&[
            (
                "id",
                text(
                    "The id of a clip or track to listen to. Without it, everything that is heard. With `update`, a track",
                ),
            ),
            (
                "update",
                text("The id of an audiogram on the timeline, to listen again"),
            ),
            (
                "start",
                number("When it appears. Usually where the clip or the video starts"),
            ),
            (
                "end",
                number("When it is gone. Usually where the clip or the video ends"),
            ),
            (
                "settings",
                settings("Settings of the graphic audiogram.bars, as in list_graphics"),
            ),
        ])
    },
    run: add_audiogram,
    label: "Add an audiogram",
}];

/// How loud a stretch of the timeline is.
pub struct Loudness {
    /// From 0 to 1.
    samples: Vec<f64>,
    /// How many there are for a second.
    rate: f64,
    track: Option<Id>,
    start: f64,
    end: f64,
}

fn graphic() -> &'static Graphic {
    ave_graphics::find(AUDIOGRAM).expect("it is in the library")
}

pub fn is_audiogram(overlay: &Overlay) -> bool {
    overlay.component == AUDIOGRAM
}

/// What an audiogram shows: nothing if it is only an example, and otherwise the
/// track it listens to, if it is only one.
pub fn heard(overlay: &Overlay) -> Option<Option<&str>> {
    let heard = overlay.properties.get(HEARD)?;
    Some(heard["track"].as_str())
}

/// Takes out what belongs to one project.
pub(crate) fn forget(overlay: &mut Overlay) {
    if overlay.properties.remove(HEARD).is_some() {
        overlay.properties.remove("samples");
        (overlay.before, overlay.after) = (0.0, 0.0);
    }
}

/// Listens to a part of a timeline, or to one track even if it is muted.
fn loudness(
    timeline: &Timeline,
    track: Option<&str>,
    (start, end): (f64, f64),
    folder: &Path,
    cancel: &Cancel,
    progress: Progress,
) -> Result<Loudness, String> {
    let mut timeline = timeline.clone();
    if let Some(id) = track {
        timeline.tracks.retain(|t| t.id == id);
        let track = timeline.tracks.first_mut();
        let track = track.ok_or("The track of this audiogram is gone")?;
        *track = Track {
            muted: false,
            solo: false,
            visible: true,
            volume: 1.0,
            ..track.clone()
        };
    }
    let seconds = (end - start).max(0.0);
    let rate = OFTEN.min(MOST / seconds.max(1.0));
    let mut mixer = Mixer::new(&timeline, |file| folder.join(file));
    let at = |i: usize| ((start + i as f64 / rate) * f64::from(SAMPLE_RATE)).round() as i64;
    let count = (seconds * rate).ceil() as usize;
    let mut samples = Vec::with_capacity(count);
    let mut sound = vec![];
    for i in 0..count {
        if cancel.is_cancelled() {
            return Err("Stopped".into());
        }
        sound.resize((at(i + 1) - at(i)) as usize, [0.0; 2]);
        mixer.mix(at(i), &mut sound).map_err(|e| e.to_string())?;
        let power: f64 = sound.iter().flatten().map(|s| f64::from(*s).powi(2)).sum();
        samples.push((power / (2 * sound.len().max(1)) as f64).sqrt());
        progress(i as f64 / count as f64);
    }
    let mut heard: Vec<f64> = samples.iter().copied().filter(|s| *s > SILENCE).collect();
    heard.sort_by(f64::total_cmp);
    let loud = heard.get((heard.len() as f64 * LOUD) as usize).copied();
    let loud = loud.ok_or("Nothing can be heard there")?;
    let small = |s: f64| ((s / loud).min(1.0) * 1000.0).round() / 1000.0;
    Ok(Loudness {
        samples: samples.into_iter().map(small).collect(),
        rate,
        track: track.map(String::from),
        start,
        end,
    })
}

impl Loudness {
    fn put_in(self, overlay: &mut Overlay) {
        overlay.before = overlay.start - self.start;
        overlay.after = self.end - overlay.end;
        let heard = json!({"track": self.track, RATE: self.rate});
        overlay.properties.insert(HEARD.into(), heard);
        overlay
            .properties
            .insert("samples".into(), self.samples.into());
    }
}

fn read(host: &dyn Host, project: &str) -> Result<(Timeline, std::path::PathBuf), String> {
    let project = project.to_string();
    library(host, move |l| {
        Ok((l.open_project(&project)?.timeline, l.file_path("")))
    })
}

/// Adds an audiogram of everything that is heard from one time to another, or of
/// one track. Returns its id.
pub fn add(
    host: &dyn Host,
    project: &str,
    track: Option<&str>,
    (start, end): (f64, f64),
    settings: Properties,
    cancel: &Cancel,
    progress: Progress,
) -> Result<Id, String> {
    if end <= start {
        return Err("Nothing can be heard there".into());
    }
    let (timeline, folder) = read(host, project)?;
    let sound = loudness(&timeline, track, (start, end), &folder, cancel, progress)?;
    let mut overlay = new_overlay(graphic(), start);
    overlay.end = end;
    // Below what there is to see, as people have it most often.
    overlay.placement = Placement {
        x: 50.0,
        y: 85.0,
        width: 70.0,
        height: 20.0,
    };
    overlay.properties.extend(settings);
    sound.put_in(&mut overlay);
    let (send, receive) = channel();
    let add = move |t: &mut Timeline| {
        _ = send.send(t.add_overlay(overlay)?);
        Ok(())
    };
    host.edit(project, Box::new(add))?;
    receive.recv().map_err(|e| e.to_string())
}

/// Has an audiogram show what is heard on the timeline now, where it is.
pub fn listen_again(
    host: &dyn Host,
    project: &str,
    id: &str,
    track: Option<&str>,
    settings: Properties,
    cancel: &Cancel,
    progress: Progress,
) -> Result<(), String> {
    let (timeline, folder) = read(host, project)?;
    let overlay = timeline.overlay(id).filter(|o| is_audiogram(o));
    let overlay = overlay.ok_or("This audiogram is gone")?;
    // Also what was cut off, so that cuts through it cannot be seen.
    let origin = overlay.origin();
    let first = origin.min(overlay.start).max(0.0);
    let last = (origin + overlay.whole()).max(overlay.end);
    let was = (overlay.start, overlay.end);
    let part = match heard(overlay) {
        Some(_) => (first, last),
        None => was,
    };
    let sound = loudness(&timeline, track, part, &folder, cancel, progress)?;
    let id = id.to_string();
    let put = move |t: &mut Timeline| {
        let now = t.overlay(&id).map(|o| (o.start, o.end));
        if now != Some(was) {
            return Err(Refused("The audiogram was moved in the meantime".into()));
        }
        t.change_overlay(&id, |o| {
            o.properties.extend(settings);
            sound.put_in(o);
        })?;
        Ok(())
    };
    host.edit(project, Box::new(put))
}

#[derive(Deserialize)]
struct AddAudiogram {
    id: Option<String>,
    update: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
    #[serde(default)]
    settings: Map<String, Value>,
}

fn add_audiogram(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: AddAudiogram = parse(input)?;
    let settings = chosen(graphic().fields, wish.settings, &tools.media()?)?;
    let timeline = tools.timeline()?;
    let of_track = |id: &str| find_track(&timeline, id).map_err(|e| e.0);
    let (host, project) = (&*tools.host, tools.project.as_str());
    let quiet: Progress = &mut |_| {};
    if let Some(update) = wish.update {
        if wish.start.is_some() || wish.end.is_some() {
            return Err("Use trim_item or move_item for its time, then update it".into());
        }
        let id = find_graphic(&timeline, &update).map_err(|e| e.0)?;
        let overlay = timeline.overlay(&id).expect("just found");
        if !is_audiogram(overlay) {
            return Err("This graphic is not an audiogram".into());
        }
        let track = match wish.id {
            Some(track) => Some(of_track(&track)?),
            None => heard(overlay).flatten().map(String::from),
        };
        listen_again(
            host,
            project,
            &id,
            track.as_deref(),
            settings,
            cancel,
            quiet,
        )?;
        return Ok("It shows what is heard there now.".to_string().into());
    }
    let (track, start, end) = match wish.id {
        None => (None, 0.0, timeline.duration()),
        Some(id) => match clip_in(&timeline, &id) {
            Some((track, clip)) => (Some(track.id.clone()), clip.start, clip.end()),
            None => {
                let id = of_track(&id).map_err(|e| e.replace("track", "clip or track"))?;
                let track = timeline.tracks.iter().find(|t| t.id == id);
                let clips = || track.into_iter().flat_map(|t| &t.clips);
                let start = clips().map(|c| c.start).fold(f64::INFINITY, f64::min);
                let end = clips().map(|c| c.end()).fold(0.0, f64::max);
                (Some(id), start.min(end), end)
            }
        },
    };
    let span = (wish.start.unwrap_or(start), wish.end.unwrap_or(end));
    let id = add(
        host,
        project,
        track.as_deref(),
        span,
        settings,
        cancel,
        quiet,
    )?;
    let now = tools.timeline()?;
    let line = now.overlay(&id).map(crate::describe::graphic_line);
    Ok(format!("Added: {}", line.unwrap_or_default()).into())
}

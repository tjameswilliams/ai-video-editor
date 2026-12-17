//! Finding silence in clips, and taking it out.

use std::collections::HashMap;
use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_core::edit::EditError;
use ave_core::model::{Clip, Id, Timeline, Track};
use ave_core::silence::{Range, SilenceAction, Tighten, Tightened, padded_cuts};
use ave_media::{MediaError, Quiet, silences};
use serde::Deserialize;
use serde_json::Value;

use crate::describe::{num, short};
use crate::input::{number, object, parse, text};
use crate::{Def, Group, Toolbox, find_clip, find_track};

type Done = Result<Output, String>;

pub const TOOLS: &[Def] = &[
    Def {
        name: "find_silence",
        group: Group::Silence,
        about: "Finds where nothing is said or heard in a clip, or in every clip of a track. Changes nothing.",
        input: || {
            object(&[
                ("id*", text("The id of a clip or track")),
                (
                    "below",
                    number(
                        "What counts as silence, in decibels. Usually -30. Use -40 for quiet recordings",
                    ),
                ),
                (
                    "least",
                    number("The shortest silence to find, in seconds. Usually 0.5"),
                ),
                (
                    "padding",
                    number("Seconds of silence to leave on each side of speech. Usually 0.1"),
                ),
            ])
        },
        run: find_silence,
        label: "Find silence",
    },
    Def {
        name: "remove_silence",
        group: Group::Silence,
        about: "Cuts the silence out of a clip and moves up the rest of its track, or out of a whole track and moves every track along so that everything stays in step. With a `speed`, the silence plays faster instead.",
        input: || {
            object(&[
                ("id*", text("The id of a clip or track")),
                (
                    "below",
                    number(
                        "What counts as silence, in decibels. Usually -30. Use -40 for quiet recordings",
                    ),
                ),
                (
                    "least",
                    number("The shortest silence to remove, in seconds. Usually 0.5"),
                ),
                (
                    "padding",
                    number("Seconds of silence to leave on each side of speech. Usually 0.1"),
                ),
                (
                    "speed",
                    number("Plays the silence this many times faster instead of removing it"),
                ),
            ])
        },
        run: remove_silence,
        label: "Remove silence",
    },
];

#[derive(Deserialize)]
struct Wish {
    id: String,
    below: Option<f64>,
    least: Option<f64>,
    padding: Option<f64>,
    speed: Option<f64>,
}

impl Wish {
    fn quiet(&self) -> Result<Quiet, String> {
        let usual = Quiet::default();
        let quiet = Quiet {
            // Some write 30 for what is really -30.
            below: self.below.map_or(usual.below, |below| -below.abs()),
            least: self.least.unwrap_or(usual.least),
        };
        match quiet.least > 0.0 {
            true => Ok(quiet),
            false => Err("`least` has to be more than 0".into()),
        }
    }

    fn padding(&self) -> f64 {
        self.padding.unwrap_or(Tighten::default().padding).max(0.0)
    }
}

/// Where silence is taken out.
#[derive(Debug, Clone, PartialEq)]
pub enum Where {
    Clip(Id),
    Track(Id),
}

impl Where {
    /// Takes out silences that were found by [`silences_in`].
    pub fn tighten(
        &self,
        timeline: &mut Timeline,
        silences: &Silences,
        how: Tighten,
    ) -> Result<Tightened, EditError> {
        match self {
            Self::Clip(id) => {
                let silences = silences.get(id).map_or(&[][..], Vec::as_slice);
                timeline.tighten_clip(id, silences, how)
            }
            Self::Track(id) => timeline.tighten_track(id, silences, how),
        }
    }
}

/// By clip, in seconds of its file.
pub type Silences = HashMap<Id, Vec<Range>>;

/// Listens to a clip, or to every clip on a track.
pub fn silences_in(
    timeline: &Timeline,
    place: &Where,
    folder: &Path,
    quiet: Quiet,
    cancel: &Cancel,
) -> Result<Silences, String> {
    let of_track = |t: &&Track| matches!(place, Where::Track(id) if t.id == *id);
    let clips: Vec<&Clip> = match place {
        Where::Clip(id) => timeline.clip(id).into_iter().collect(),
        Where::Track(_) => {
            let track = timeline.tracks.iter().find(of_track);
            track.into_iter().flat_map(|t| &t.clips).collect()
        }
    };
    listen(&clips, folder, quiet, cancel)
}

/// The clips to listen to.
fn chosen<'a>(timeline: &'a Timeline, given: &str) -> Result<(Where, Vec<&'a Clip>), String> {
    if let Ok(id) = find_clip(timeline, given) {
        let clips = timeline.clip(&id).into_iter().collect();
        return Ok((Where::Clip(id), clips));
    }
    let id = find_track(timeline, given);
    let id = id.map_err(|e| e.0.replace("track", "clip or track"))?;
    let track = timeline.tracks.iter().find(|t| t.id == id);
    let clips = track.into_iter().flat_map(|t| &t.clips).collect();
    Ok((Where::Track(id), clips))
}

fn listen(
    clips: &[&Clip],
    folder: &Path,
    quiet: Quiet,
    cancel: &Cancel,
) -> Result<Silences, String> {
    let mut found = HashMap::new();
    for clip in clips {
        let part = (clip.trim_start, clip.trim_end);
        let go_on = || !cancel.is_cancelled();
        match silences(&folder.join(&clip.file), part, quiet, go_on) {
            Ok(Some(silences)) => _ = found.insert(clip.id.clone(), silences),
            Ok(None) => return Err("Stopped".into()),
            // A video without sound is not one long silence.
            Err(MediaError::NoAudio(_)) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    if found.is_empty() {
        return Err("There is no sound in it".into());
    }
    Ok(found)
}

fn find_silence(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    const MOST: usize = 100;
    let wish: Wish = parse(input)?;
    let timeline = tools.timeline()?;
    let (_, clips) = chosen(&timeline, &wish.id)?;
    let found = listen(&clips, &tools.media_folder()?, wish.quiet()?, cancel)?;
    let mut lines = Vec::new();
    let (mut count, mut total) = (0, 0.0);
    for clip in clips {
        let Some(silences) = found.get(&clip.id) else {
            continue;
        };
        let cuts = padded_cuts(silences, (clip.trim_start, clip.trim_end), wish.padding());
        if cuts.is_empty() {
            continue;
        }
        lines.push(format!("Clip {}:", short(&clip.id)));
        for (from, to) in cuts {
            // Played backwards, the end of a silence comes first.
            let (a, b) = (clip.source_to_local(from), clip.source_to_local(to));
            let (from, to) = (clip.start + a.min(b), clip.start + a.max(b));
            lines.push(format!("  {} to {}", num(from), num(to)));
            count += 1;
            total += to - from;
        }
    }
    if count == 0 {
        return Ok("There is no silence that long.".to_string().into());
    }
    lines.truncate(MOST);
    let total = num(total);
    Ok(format!(
        "{count} silences, {total} seconds in all, in seconds on the timeline:\n{}",
        lines.join("\n")
    )
    .into())
}

fn remove_silence(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: Wish = parse(input)?;
    let timeline = tools.timeline()?;
    let (place, clips) = chosen(&timeline, &wish.id)?;
    let found = listen(&clips, &tools.media_folder()?, wish.quiet()?, cancel)?;
    let how = Tighten {
        padding: wish.padding(),
        action: match wish.speed {
            Some(speed) => SilenceAction::SpeedUp {
                speed,
                preserve_pitch: true,
            },
            None => SilenceAction::Remove,
        },
    };
    let (send, receive) = std::sync::mpsc::channel();
    let output = tools.edit(move |t| {
        _ = send.send(place.tighten(t, &found, how)?);
        Ok(())
    })?;
    let done = receive.recv().map_err(|e| e.to_string())?;
    if done.cuts == 0 {
        return Ok("There was no silence that long, so nothing changed."
            .to_string()
            .into());
    }
    Ok(format!(
        "{} silences, the video is {} seconds shorter.\n{}",
        done.cuts,
        num(done.seconds_saved),
        output.text
    )
    .into())
}

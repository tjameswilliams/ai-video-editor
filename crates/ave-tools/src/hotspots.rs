//! Hotspots: marking what happens in a screen recording, so that it is zoomed in
//! on.

use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_core::easing::Easing;
use ave_core::hotspots::{Change, Hotspot, HotspotKind};
use ave_core::model::{Clip, TrackKind};
use ave_core::zoom::{to_shown, to_source_frame};
use ave_media::differences;
use serde::Deserialize;
use serde_json::Value;

use crate::describe::{num, word};
use crate::effects::EASINGS;
use crate::input::{number, object, one_of, parse, switch, text};
use crate::{Def, Group, Refused, Toolbox, find_clip};

type Done = Result<Output, String>;

const KINDS: &[&str] = &["click", "typing", "scroll", "look"];

/// The fields to describe a hotspot with.
fn fields(first: &[(&str, Value)]) -> Value {
    let mut all = first.to_vec();
    all.extend([
        (
            "scale",
            number(
                "How many times larger, up to 10. Usual for a click 2.3, typing 1.8, scroll 1.4, look 1.5",
            ),
        ),
        (
            "before",
            number("Seconds that the zoom begins before it, usually 0.5"),
        ),
        (
            "after",
            number(
                "Seconds that the zoom stays after it, usually 3. What follows a click often takes longer than the click",
            ),
        ),
        ("ramp_in", number("Seconds to zoom in. Usually 0.3")),
        ("ramp_out", number("Seconds to zoom out. Usually 0.55")),
        ("easing", one_of("How it speeds up and slows down", EASINGS)),
        ("on", switch("Whether it zooms. Usually true")),
        ("name", text("What happens there")),
    ]);
    object(&all)
}

pub const TOOLS: &[Def] = &[
    Def {
        name: "add_hotspot",
        group: Group::Zooms,
        about: "Marks a place where something happens in a screen recording or tutorial. The clip zooms in on it by itself, with the right timing for the kind. Better than set_zoom for recordings: hotspots stay on what they mark when the clip is cut, trimmed or played faster, and those close together share one smooth zoom if they fit in it. Look at the picture first to find the place.",
        input: || {
            fields(&[
                ("clip*", text("The id of a video clip")),
                ("at*", number("When it happens, in seconds on the timeline")),
                (
                    "x*",
                    number("Where, in percent of the clip's picture from the left"),
                ),
                ("y*", number("The same from the top")),
                (
                    "kind",
                    one_of("What happens. `look` is anything worth a look", KINDS),
                ),
            ])
        },
        run: add_hotspot,
        label: "Mark a hotspot",
    },
    Def {
        name: "change_hotspot",
        group: Group::Zooms,
        about: "Changes a hotspot of a clip. Another kind brings its usual closeness and timing along.",
        input: || {
            fields(&[
                ("clip*", text("The id of a clip")),
                ("number*", number("Which hotspot, as in get_details")),
                ("at", number("When it happens, in seconds on the timeline")),
                (
                    "x",
                    number("Where, in percent of the clip's picture from the left"),
                ),
                ("y", number("The same from the top")),
                ("kind", one_of("What happens", KINDS)),
            ])
        },
        run: change_hotspot,
        label: "Change a hotspot",
    },
    Def {
        name: "remove_hotspot",
        group: Group::Zooms,
        about: "Removes a hotspot from a clip, and with it the zoom. The numbers of the hotspots after it go down by one.",
        input: || {
            object(&[
                ("clip*", text("The id of a clip")),
                ("number*", number("Which hotspot, as in get_details")),
            ])
        },
        run: remove_hotspot,
        label: "Remove a hotspot",
    },
    Def {
        name: "find_hotspots",
        group: Group::Zooms,
        about: "Finds clicks, typing and scrolling in a screen recording by how the picture changes, and marks them as hotspots, so that the clip zooms in on them. Only for recordings of a screen. Check with your own eyes what it found, and remove what does not matter: a few good zooms are better than many.",
        input: || {
            object(&[
                ("clip*", text("The id of a video clip")),
                (
                    "only_look",
                    switch("Tell what there is and mark nothing. Usually false"),
                ),
            ])
        },
        run: find_hotspots,
        label: "Find hotspots",
    },
];

/// A hotspot in words, with its place and time as people see them.
pub fn in_words(clip: &Clip, hotspot: &Hotspot) -> String {
    let (x, y) = to_shown((hotspot.x, hotspot.y), clip);
    let mut text = format!(
        "{} at {}, {}, {}",
        word(&hotspot.kind),
        num(clip.start + clip.source_to_local(hotspot.time)),
        num(x),
        num(y),
    );
    if !hotspot.name.is_empty() {
        text += &format!(" {:?}", hotspot.name);
    }
    text += &format!(
        ", {} times the size from {} before to {} after",
        num(hotspot.scale),
        num(hotspot.before),
        num(hotspot.after),
    );
    if hotspot.off {
        text += ", off";
    }
    if !clip.plays_hotspot(hotspot) {
        text += ", in a part that was cut away";
    }
    text
}

/// Finds what happens in a screen recording. Takes a while. Nothing if `go_on`
/// ended it, which is told how far it is, from 0 to 1.
pub fn find_moments(
    clip: &Clip,
    folder: &Path,
    mut go_on: impl FnMut(f64) -> bool,
) -> Result<Option<Vec<Hotspot>>, String> {
    let looks = clip.looks();
    let count = looks.len().max(1) as f64;
    let found = differences(&folder.join(&clip.file), &looks, |i| {
        go_on(i as f64 / count)
    });
    let found = found.map_err(|e| e.to_string())?;
    Ok(found.map(|all| {
        let changes: Vec<Change> = all
            .iter()
            .map(|d| Change {
                x: d.x,
                y: d.y,
                share: d.share,
                rows: d.rows,
                width: d.width,
                height: d.height,
            })
            .collect();
        clip.find_hotspots(&changes)
    }))
}

/// Takes out the hotspots that mark a moment which has one already.
pub fn only_new(clip: &Clip, mut found: Vec<Hotspot>) -> Vec<Hotspot> {
    found.retain(|h| !clip.has_hotspot_near(h));
    found
}

#[derive(Deserialize)]
struct Wish {
    clip: String,
    number: Option<f64>,
    at: Option<f64>,
    x: Option<f64>,
    y: Option<f64>,
    kind: Option<HotspotKind>,
    scale: Option<f64>,
    before: Option<f64>,
    after: Option<f64>,
    ramp_in: Option<f64>,
    ramp_out: Option<f64>,
    easing: Option<Easing>,
    on: Option<bool>,
    name: Option<String>,
}

impl Wish {
    fn time(&self, clip: &Clip) -> Result<Option<f64>, Refused> {
        let Some(at) = self.at else { return Ok(None) };
        if at < clip.start || at > clip.end() {
            return Err(Refused(format!(
                "`at` has to be inside the clip, from {} to {}",
                num(clip.start),
                num(clip.end())
            )));
        }
        Ok(Some(clip.local_to_source(at - clip.start)))
    }

    /// Sets everything that was given, but not the time.
    fn apply(self, hotspot: &mut Hotspot, clip: &Clip) {
        if let Some(kind) = self.kind.filter(|k| *k != hotspot.kind) {
            hotspot.become_kind(kind);
        }
        let (x, y) = to_shown((hotspot.x, hotspot.y), clip);
        let place = (self.x.unwrap_or(x), self.y.unwrap_or(y));
        (hotspot.x, hotspot.y) = to_source_frame(place, clip);
        hotspot.scale = self.scale.unwrap_or(hotspot.scale);
        hotspot.before = self.before.unwrap_or(hotspot.before);
        hotspot.after = self.after.unwrap_or(hotspot.after);
        hotspot.ramp_in = self.ramp_in.unwrap_or(hotspot.ramp_in);
        hotspot.ramp_out = self.ramp_out.unwrap_or(hotspot.ramp_out);
        hotspot.easing = self.easing.unwrap_or(hotspot.easing);
        hotspot.off = self.on.map_or(hotspot.off, |on| !on);
        hotspot.name = self.name.unwrap_or(std::mem::take(&mut hotspot.name));
    }
}

fn add_hotspot(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Wish = parse(input)?;
    tools.edit(move |t| {
        let id = find_clip(t, &wish.clip)?;
        let clip = t.clip(&id).expect("just found");
        let time = wish.time(clip)?.unwrap_or(clip.trim_start);
        let mut hotspot = Hotspot::new(wish.kind.unwrap_or_default(), time, (50.0, 50.0));
        wish.apply(&mut hotspot, clip);
        t.add_hotspot(&id, hotspot)?;
        Ok(())
    })
}

fn change_hotspot(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Wish = parse(input)?;
    tools.edit(move |t| {
        let id = find_clip(t, &wish.clip)?;
        let clip = t.clip(&id).expect("just found");
        let index = wish.number.unwrap_or_default() as usize;
        let hotspot = clip.hotspots.get(index).cloned();
        let mut hotspot =
            hotspot.ok_or_else(|| Refused(format!("There is no hotspot {index} on this clip")))?;
        if let Some(time) = wish.time(clip)? {
            hotspot.time = time;
        }
        wish.apply(&mut hotspot, clip);
        t.set_hotspot(&id, index, hotspot)?;
        Ok(())
    })
}

fn remove_hotspot(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Remove {
        clip: String,
        number: f64,
    }
    let Remove { clip, number } = parse(input)?;
    tools.edit(move |t| {
        let clip = find_clip(t, &clip)?;
        Ok(t.remove_hotspot(&clip, number as usize)?)
    })
}

fn find_hotspots(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Find {
        clip: String,
        #[serde(default)]
        only_look: bool,
    }
    let wish: Find = parse(input)?;
    let timeline = tools.timeline()?;
    let id = find_clip(&timeline, &wish.clip).map_err(|e| e.0)?;
    let track = timeline.tracks.iter().find(|t| t.clip(&id).is_some());
    if track.is_none_or(|t| t.kind != TrackKind::Video) {
        return Err("It has to be a video clip".into());
    }
    let clip = timeline.clip(&id).expect("just found");
    let found = find_moments(clip, &tools.media_folder()?, |_| !cancel.is_cancelled())?;
    let found = found.ok_or("Stopped")?;
    if found.is_empty() {
        return Ok(
            "There is no click, typing or scrolling to be seen. In anything but a recording of a screen, look at the picture and mark hotspots yourself."
                .to_string()
                .into(),
        );
    }
    let lines: Vec<String> = found.iter().map(|h| in_words(clip, h)).collect();
    let lines = lines.join("\n");
    if wish.only_look {
        return Ok(format!("Found, but not marked:\n{lines}").into());
    }
    let found = only_new(clip, found);
    if found.is_empty() {
        return Ok(format!("All of it has hotspots already:\n{lines}").into());
    }
    let count = found.len();
    tools.edit(move |t| {
        for hotspot in found {
            t.add_hotspot(&id, hotspot)?;
        }
        Ok(())
    })?;
    Ok(format!("{count} new hotspots. Found:\n{lines}").into())
}

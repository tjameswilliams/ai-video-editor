//! Clips, tracks and transitions.

use ave_ai::{Cancel, Output};
use ave_core::easing::Easing;
use ave_core::edit::{Edge, SpeedChange};
use ave_core::model::{Placement, Rotation, Timeline, TrackKind, TransitionKind};
use ave_core::settings::ClipSetting;
use ave_core::tracks::{Footage, TrackSetting};
use ave_store::MediaKind;
use serde::Deserialize;
use serde_json::Value;

use crate::describe::{Names, Part, details, num, timeline};
use crate::graphics::{EASINGS, add_picture};
use crate::input::{list, number, object, one_of, parse, switch, text};
use crate::{Def, Group, Refused, Toolbox};
use crate::{find_clip, find_graphic, find_item, find_media, find_track};

type Done = Result<Output, String>;

pub const TOOLS: &[Def] = &[
    Def {
        name: "get_timeline",
        group: Group::Editing,
        about: "Shows the tracks, clips, transitions, graphics and markers as they are now. Give a track or a stretch of time to see only that.",
        input: || {
            object(&[
                ("track", text("The id or name of a track")),
                ("from", number("Seconds on the timeline")),
                ("to", number("Seconds on the timeline")),
            ])
        },
        run: get_timeline,
        label: "Read the timeline",
    },
    Def {
        name: "get_details",
        group: Group::Editing,
        about: "Shows every setting of one clip, graphic or track, with its effects and zooms.",
        input: || object(&[("id*", text("The id of a clip, graphic or track"))]),
        run: get_details,
        label: "Read the settings",
    },
    Def {
        name: "add_clip",
        group: Group::Editing,
        about: "Puts a media file on the timeline. Videos and sounds become clips, pictures become graphics. Without a track it goes on the first one that fits, or a new one.",
        input: || {
            object(&[
                ("media*", text("The id or name of a file")),
                ("track", text("The id or name of a track of the same kind")),
                (
                    "at",
                    number(
                        "Where it starts on the timeline. Without this it goes after the last clip of the track",
                    ),
                ),
                (
                    "from",
                    number("Where to start in the file, in seconds. Usually 0"),
                ),
                (
                    "to",
                    number("Where to stop in the file, in seconds. Usually its end"),
                ),
            ])
        },
        run: add_clip,
        label: "Add a clip",
    },
    Def {
        name: "split_clip",
        group: Group::Editing,
        about: "Cuts a clip or graphic in two at a time on the timeline. Nothing is lost, and the cut cannot be seen. The first part keeps its id. To take out a piece, split twice and delete the part between.",
        input: || {
            object(&[
                ("clip*", text("The id of a clip or graphic")),
                ("at*", number("Seconds on the timeline")),
            ])
        },
        run: split_clip,
        label: "Split a clip",
    },
    Def {
        name: "trim_item",
        group: Group::Editing,
        about: "Moves the start or the end of a clip or graphic, and leaves the rest where it is. Clips cannot get longer than their file.",
        input: || {
            object(&[
                ("id*", text("The id of a clip or graphic")),
                ("start", number("The new start, in seconds on the timeline")),
                ("end", number("The new end, in seconds on the timeline")),
            ])
        },
        run: trim_item,
        label: "Trim",
    },
    Def {
        name: "move_item",
        group: Group::Editing,
        about: "Moves a clip or graphic to another time, or to another track of the same kind.",
        input: || {
            object(&[
                ("id*", text("The id of a clip or graphic")),
                (
                    "to*",
                    number("Where it should start, in seconds on the timeline"),
                ),
                ("track", text("The id or name of the track to move it to")),
                (
                    "later_too",
                    switch("Whether every later clip of its track moves along"),
                ),
            ])
        },
        run: move_item,
        label: "Move",
    },
    Def {
        name: "delete_items",
        group: Group::Editing,
        about: "Takes clips and graphics off the timeline. Their files stay. This leaves gaps, unless `close_gaps` is true.",
        input: || {
            object(&[
                ("ids*", list("The ids of clips and graphics", text("An id"))),
                (
                    "close_gaps",
                    switch("Also closes every gap on the tracks that they were on"),
                ),
            ])
        },
        run: delete_items,
        label: "Delete",
    },
    Def {
        name: "duplicate_items",
        group: Group::Editing,
        about: "Copies clips and graphics, with all their settings, to straight after themselves.",
        input: || object(&[("ids*", list("The ids of clips and graphics", text("An id")))]),
        run: duplicate_items,
        label: "Duplicate",
    },
    Def {
        name: "close_gaps",
        group: Group::Editing,
        about: "Moves the clips of a track up against each other, in the order they are in.",
        input: || {
            object(&[
                ("track*", text("The id or name of a track")),
                (
                    "start",
                    number(
                        "Where the first clip should start, such as 0. Usually it stays where it is",
                    ),
                ),
            ])
        },
        run: close_gaps,
        label: "Close gaps",
    },
    Def {
        name: "freeze_frame",
        group: Group::Editing,
        about: "Holds one frame of a video clip for a while, as a clip of its own. What follows on the track moves back.",
        input: || {
            object(&[
                ("clip*", text("The id of a video clip")),
                ("at*", number("Which frame, in seconds on the timeline")),
                ("seconds", number("How long to hold it. Usually 3")),
            ])
        },
        run: freeze_frame,
        label: "Freeze a frame",
    },
    Def {
        name: "set_speed",
        group: Group::Editing,
        about: "Changes how fast a clip plays, from 0.1 to 20 times. What follows on the track moves to fit.",
        input: || {
            object(&[
                ("clip*", text("The id of a clip")),
                ("speed*", number("1 is normal, 2 is twice as fast")),
                (
                    "ramp_in",
                    number("Seconds of the file that go gradually from normal to this speed"),
                ),
                (
                    "ramp_out",
                    number("Seconds of the file that go gradually back to normal"),
                ),
                (
                    "keep_pitch",
                    switch("Whether voices keep their height. Usually true"),
                ),
            ])
        },
        run: set_speed,
        label: "Change the speed",
    },
    Def {
        name: "change_clip",
        group: Group::Editing,
        about: "Changes the sound, fades, direction and place of a clip. Only what you give is changed.",
        input: || {
            object(&[
                ("clip*", text("The id of a clip")),
                ("volume", number("From 0 to 2, 1 is as in the file")),
                ("fade_in", number("Seconds")),
                ("fade_out", number("Seconds")),
                ("reverse", switch("Plays the picture backwards")),
                ("flip_h", switch("Flips left and right")),
                ("flip_v", switch("Flips top and bottom")),
                ("rotation", number("0, 90, 180 or 270 degrees clockwise")),
                (
                    "x",
                    number(
                        "The middle of the picture, in percent of the frame from the left. 50 is the middle",
                    ),
                ),
                ("y", number("The same from the top")),
                (
                    "size",
                    number("In percent: 100 just fits in the frame, 50 is half of that"),
                ),
                (
                    "fill",
                    switch("Makes the picture just large enough to leave no black bars"),
                ),
            ])
        },
        run: change_clip,
        label: "Change a clip",
    },
    Def {
        name: "add_track",
        group: Group::Editing,
        about: "Adds an empty track. Video and audio tracks go behind the others, tracks for graphics in front.",
        input: || {
            object(&[
                (
                    "kind*",
                    one_of("What goes on it", &["video", "audio", "graphics"]),
                ),
                ("name*", text("What people see")),
            ])
        },
        run: add_track,
        label: "Add a track",
    },
    Def {
        name: "change_track",
        group: Group::Editing,
        about: "Changes the name, sound, visibility, lock or order of a track. Only what you give is changed.",
        input: || {
            object(&[
                ("track*", text("The id or name of a track")),
                ("name", text("What people see")),
                ("volume", number("From 0 to 2, 1 is normal")),
                ("muted", switch("Whether it makes no sound")),
                (
                    "solo",
                    switch("Whether only this track and others with solo are heard"),
                ),
                ("visible", switch("Whether it is in the picture")),
                ("locked", switch("Whether it is protected against changes")),
                (
                    "place",
                    number("Which track from the front: 1 is in front of all others"),
                ),
            ])
        },
        run: change_track,
        label: "Change a track",
    },
    Def {
        name: "delete_track",
        group: Group::Editing,
        about: "Deletes a track with everything on it.",
        input: || object(&[("track*", text("The id or name of a track"))]),
        run: delete_track,
        label: "Delete a track",
    },
];

const KINDS: &[&str] = &[
    "crossfade",
    "fadeBlack",
    "wipeLeft",
    "wipeRight",
    "wipeUp",
    "wipeDown",
    "slideLeft",
    "slideRight",
    "slideUp",
    "slideDown",
    "zoomIn",
    "push",
];

pub const TRANSITIONS: &[Def] = &[
    Def {
        name: "set_transition",
        group: Group::Transitions,
        about: "Blends a clip into the next one on its track, or changes how. The two overlap during the transition, so everything after it moves forward by its length.",
        input: || {
            object(&[
                ("from*", text("The id of the first clip")),
                (
                    "to*",
                    text("The id of the clip right after it on the same track"),
                ),
                ("kind*", one_of("What it looks like", KINDS)),
                (
                    "seconds",
                    number(
                        "How long it takes. Usually 1. It gets shorter if the clips are too short",
                    ),
                ),
                ("easing", one_of("How it speeds up and slows down", EASINGS)),
            ])
        },
        run: set_transition,
        label: "Add a transition",
    },
    Def {
        name: "remove_transition",
        group: Group::Transitions,
        about: "Removes the transition between two clips, which then play one after the other.",
        input: || {
            object(&[
                ("from*", text("The id of the first clip")),
                ("to*", text("The id of the second clip")),
            ])
        },
        run: remove_transition,
        label: "Remove a transition",
    },
];

#[derive(Deserialize)]
struct GetTimeline {
    track: Option<String>,
    from: Option<f64>,
    to: Option<f64>,
}

fn get_timeline(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let GetTimeline { track, from, to } = parse(input)?;
    let now = tools.timeline()?;
    let track = track.map(|t| find_track(&now, &t)).transpose();
    let part = Part {
        track: track.map_err(|e| e.0)?,
        from,
        to,
        most: None,
    };
    Ok(timeline(&now, &Names::new(&tools.media()?), &part).into())
}

#[derive(Deserialize)]
struct One {
    #[serde(alias = "clip", alias = "track")]
    id: String,
}

fn get_details(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let One { id } = parse(input)?;
    let now = tools.timeline()?;
    let found = find_item(&now, &id).or_else(|_| find_track(&now, &id));
    let found = found.map_err(|e| e.0.replace("track", "clip, graphic or track"))?;
    let text = details(&now, &found, &Names::new(&tools.media()?));
    Ok(text.unwrap_or_default().into())
}

#[derive(Deserialize)]
struct AddClip {
    media: String,
    track: Option<String>,
    at: Option<f64>,
    from: Option<f64>,
    to: Option<f64>,
}

fn add_clip(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: AddClip = parse(input)?;
    let media = tools.media()?;
    let item = find_media(&media, &wish.media)?.clone();
    if item.kind == MediaKind::Image {
        let start = wish.at.unwrap_or(0.0);
        let shape = item.size.width.zip(item.size.height);
        return tools.edit(move |t| add_picture(t, &item.file, shape, start));
    }
    let seconds = item.size.duration.unwrap_or(0.0);
    let footage = Footage {
        file: item.file,
        seconds,
        from: wish.from.unwrap_or(0.0),
        to: wish.to.unwrap_or(seconds),
    };
    if footage.from >= footage.to.min(seconds) {
        let length = num(seconds);
        return Err(format!(
            "`from` has to be before `to`, and the file is {length} seconds long"
        ));
    }
    let kind = match item.kind {
        MediaKind::Audio => TrackKind::Audio,
        _ => TrackKind::Video,
    };
    let name = item.details.name;
    tools.edit(move |t| {
        let track = match &wish.track {
            Some(track) => find_track(t, track)?,
            None => {
                let fits = |t: &&ave_core::model::Track| t.kind == kind && !t.locked;
                let found = t.tracks.iter().find(fits).map(|t| t.id.clone());
                found.unwrap_or_else(|| t.add_track(kind, &name))
            }
        };
        t.insert_clip(&track, footage, wish.at)?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct At {
    clip: String,
    at: f64,
    seconds: Option<f64>,
}

fn split_clip(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let At { clip, at, .. } = parse(input)?;
    tools.edit(move |t| {
        let clip = find_item(t, &clip)?;
        let (start, end) = t.span_of(&clip).unwrap_or_default();
        if at <= start || at >= end {
            return Err(Refused(format!(
                "It is from {} to {}, so it cannot be split at {}",
                num(start),
                num(end),
                num(at)
            )));
        }
        t.split(&clip, at)?;
        Ok(())
    })
}

fn freeze_frame(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let At { clip, at, seconds } = parse(input)?;
    tools.edit(move |t| {
        let clip = find_clip(t, &clip)?;
        t.freeze_frame(&clip, at, seconds.unwrap_or(3.0))?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct TrimItem {
    id: String,
    start: Option<f64>,
    end: Option<f64>,
}

fn trim_item(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let TrimItem { id, start, end } = parse(input)?;
    if start.is_none() && end.is_none() {
        return Err("Give a new `start`, a new `end`, or both".into());
    }
    if let (Some(start), Some(end)) = (start, end)
        && start >= end
    {
        return Err("`start` has to be before `end`".into());
    }
    tools.edit(move |t| {
        let id = find_item(t, &id)?;
        let is_graphic = t.overlay(&id).is_some();
        let mut trim = |edge, to| {
            if is_graphic {
                t.trim_overlay(&id, edge, to)
            } else {
                t.trim(&id, edge, to)
            }
        };
        // The end first when that makes it longer, or the start has no room.
        if let Some(end) = end {
            trim(Edge::End, end)?;
        }
        if let Some(start) = start {
            trim(Edge::Start, start)?;
        }
        if let Some(end) = end {
            trim(Edge::End, end)?;
        }
        Ok(())
    })
}

#[derive(Deserialize)]
struct MoveItem {
    id: String,
    to: f64,
    track: Option<String>,
    #[serde(default)]
    later_too: bool,
}

fn move_item(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: MoveItem = parse(input)?;
    tools.edit(move |t| {
        let id = find_item(t, &wish.id)?;
        let track = wish.track.map(|track| find_track(t, &track)).transpose()?;
        if find_graphic(t, &id).is_ok() {
            t.move_overlay(&id, wish.to, track.as_deref())?;
        } else {
            t.move_clip(&id, wish.to, track.as_deref(), wish.later_too)?;
        }
        Ok(())
    })
}

#[derive(Deserialize)]
struct Several {
    ids: Vec<String>,
    #[serde(default)]
    close_gaps: bool,
}

fn delete_items(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Several { ids, close_gaps } = parse(input)?;
    tools.edit(move |t| {
        let ids: Result<Vec<_>, _> = ids.iter().map(|id| find_item(t, id)).collect();
        let ids = ids?;
        let had_clips = |t: &&ave_core::model::Track| ids.iter().any(|id| t.clip(id).is_some());
        let tracks: Vec<_> = t.tracks.iter().filter(had_clips).collect();
        // A gap at the beginning closes too, if there was none before.
        let start = |t: &ave_core::model::Track| {
            t.clips
                .iter()
                .map(|c| c.start)
                .fold(f64::INFINITY, f64::min)
        };
        let tracks: Vec<_> = tracks.iter().map(|t| (t.id.clone(), start(t))).collect();
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        t.delete(&ids)?;
        if close_gaps {
            for (track, start) in tracks {
                t.close_gaps(&track, Some(start))?;
            }
        }
        Ok(())
    })
}

fn duplicate_items(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Several { ids, .. } = parse(input)?;
    tools.edit(move |t| {
        let ids: Result<Vec<_>, _> = ids.iter().map(|id| find_item(t, id)).collect();
        t.duplicate(&ids?)?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct CloseGaps {
    track: String,
    start: Option<f64>,
}

fn close_gaps(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let CloseGaps { track, start } = parse(input)?;
    tools.edit(move |t| {
        let track = find_track(t, &track)?;
        Ok(t.close_gaps(&track, start)?)
    })
}

#[derive(Deserialize)]
struct SetSpeed {
    clip: String,
    speed: f64,
    #[serde(default)]
    ramp_in: f64,
    #[serde(default)]
    ramp_out: f64,
    keep_pitch: Option<bool>,
}

fn set_speed(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: SetSpeed = parse(input)?;
    tools.edit(move |t| {
        let clip = find_clip(t, &wish.clip)?;
        let keeps = t.clip(&clip).is_some_and(|c| c.preserve_pitch);
        let change = SpeedChange {
            speed: wish.speed,
            ramp_in: wish.ramp_in,
            ramp_out: wish.ramp_out,
            preserve_pitch: wish.keep_pitch.unwrap_or(keeps),
        };
        Ok(t.set_speed(&clip, change)?)
    })
}

#[derive(Deserialize)]
struct ChangeClip {
    clip: String,
    volume: Option<f64>,
    fade_in: Option<f64>,
    fade_out: Option<f64>,
    reverse: Option<bool>,
    flip_h: Option<bool>,
    flip_v: Option<bool>,
    rotation: Option<f64>,
    x: Option<f64>,
    y: Option<f64>,
    size: Option<f64>,
    fill: Option<bool>,
}

fn change_clip(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: ChangeClip = parse(input)?;
    let rotation = match wish.rotation {
        None => None,
        Some(0.0) => Some(Rotation::None),
        Some(90.0) => Some(Rotation::Clockwise90),
        Some(180.0) => Some(Rotation::Half),
        Some(270.0) => Some(Rotation::Clockwise270),
        Some(_) => return Err("`rotation` has to be 0, 90, 180 or 270".into()),
    };
    let media = tools.media()?;
    tools.edit(move |t| {
        let id = find_clip(t, &wish.clip)?;
        let simple = [
            wish.volume.map(ClipSetting::Volume),
            wish.fade_in.map(ClipSetting::FadeIn),
            wish.fade_out.map(ClipSetting::FadeOut),
            wish.reverse.map(ClipSetting::Reverse),
            wish.flip_h.map(ClipSetting::FlipH),
            wish.flip_v.map(ClipSetting::FlipV),
            rotation.map(ClipSetting::Rotation),
        ];
        for setting in simple.into_iter().flatten() {
            t.set_clip(&id, setting)?;
        }
        let clip = t.clip(&id).expect("just found");
        let item = media.iter().find(|m| m.file == clip.file);
        let shape = item.and_then(|m| m.size.width.zip(m.size.height));
        let mut shape = shape.map_or((16.0, 9.0), |(w, h)| (f64::from(w), f64::from(h)));
        if clip.rotation.is_sideways() {
            shape = (shape.1, shape.0);
        }
        let before = clip.placement;
        let mut place = before;
        if wish.fill == Some(true) {
            place = Placement::filling(shape, (t.width, t.height));
        }
        if let Some(size) = wish.size {
            place = place.scaled(size);
        }
        place.x = wish.x.unwrap_or(place.x);
        place.y = wish.y.unwrap_or(place.y);
        if place != before {
            t.set_clip(&id, ClipSetting::Placement(place))?;
        }
        Ok(())
    })
}

#[derive(Deserialize)]
struct AddTrack {
    kind: TrackKind,
    name: String,
}

fn add_track(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let AddTrack { kind, name } = parse(input)?;
    tools.edit(move |t| {
        let track = t.add_track(kind, &name);
        if kind == TrackKind::Graphics {
            t.move_track(&track, 0)?;
        }
        Ok(())
    })
}

#[derive(Deserialize)]
struct ChangeTrack {
    track: String,
    name: Option<String>,
    volume: Option<f64>,
    muted: Option<bool>,
    solo: Option<bool>,
    visible: Option<bool>,
    locked: Option<bool>,
    place: Option<f64>,
}

fn change_track(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: ChangeTrack = parse(input)?;
    tools.edit(move |t: &mut Timeline| {
        let track = find_track(t, &wish.track)?;
        let settings = [
            wish.name.map(TrackSetting::Name),
            wish.volume.map(TrackSetting::Volume),
            wish.muted.map(TrackSetting::Muted),
            wish.solo.map(TrackSetting::Solo),
            wish.visible.map(TrackSetting::Visible),
            wish.locked.map(TrackSetting::Locked),
        ];
        for setting in settings.into_iter().flatten() {
            t.set_track(&track, setting)?;
        }
        if let Some(place) = wish.place {
            t.move_track(&track, (place.max(1.0) - 1.0) as usize)?;
        }
        Ok(())
    })
}

fn delete_track(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let One { id } = parse(input)?;
    tools.edit(move |t| {
        let track = find_track(t, &id)?;
        Ok(t.delete_track(&track)?)
    })
}

#[derive(Deserialize)]
struct Join {
    from: String,
    to: String,
    #[serde(default)]
    kind: TransitionKind,
    seconds: Option<f64>,
    #[serde(default)]
    easing: Easing,
}

fn set_transition(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Join = parse(input)?;
    tools.edit(move |t| {
        let (from, to) = (find_clip(t, &wish.from)?, find_clip(t, &wish.to)?);
        let track = t.track_of(&from);
        if track.is_some_and(|track| track.locked) {
            return Err(Refused("This track is locked".into()));
        }
        let seconds = wish.seconds.unwrap_or(1.0);
        let joined = t.set_transition(&from, &to, wish.kind, wish.easing, seconds);
        joined.map_err(|e| Refused(e.to_string()))?;
        Ok(())
    })
}

fn remove_transition(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Join { from, to, .. } = parse(input)?;
    tools.edit(move |t| {
        let (from, to) = (find_clip(t, &from)?, find_clip(t, &to)?);
        if t.remove_transition(&from, &to) {
            Ok(())
        } else {
            Err(Refused(
                "There is no transition from the one to the other".into(),
            ))
        }
    })
}

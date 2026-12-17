//! Zooms that follow an object.

use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_connect::{Following, Seen, TRACKING_SIDE, Target, Tracker};
use ave_core::model::{Clip, TrackKind};
use ave_core::zoom::{ObjectTrack, TrackPoint, Zoom, default_smoothing, to_source_frame};
use ave_media::{Still, watch};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::describe::num;
use crate::input::{number, object, parse, text};
use crate::{Def, Group, Refused, Toolbox, find_clip};

type Done = Result<Output, String>;

/// The name of [`Tracking`] in the library.
pub const TRACKING: &str = "tracking";

/// What people chose for following objects.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Tracking {
    /// The Python to use. Nothing to look for one.
    pub python: String,
    /// The SAM 2 model. Nothing for the usual one.
    pub model: String,
}

impl Tracking {
    pub fn tracker(&self) -> Result<Tracker, String> {
        Tracker::find(&self.python, &self.model)
    }
}

/// The model looks this often a second. The zoom moves evenly in between.
const LOOKS: f64 = 15.0;
/// Seconds without the object after which it is gone, and not just behind
/// something.
const GONE: f64 = 0.5;
/// Anything shorter is no use as a zoom.
const SHORTEST: f64 = 0.3;
const RAMP: f64 = 0.4;

/// What to follow in a clip. Times are seconds from the start of the clip.
#[derive(Debug, Clone, PartialEq)]
pub struct FollowWish {
    pub start: f64,
    /// The latest end. Without it, the end of the clip.
    pub end: Option<f64>,
    /// Where it is at the start, in percent of the clip's picture as people see
    /// it.
    pub target: Target,
    pub scale: f64,
    pub fill: Option<f64>,
}

/// How far following is.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Pace {
    /// The model is being loaded, or even downloaded.
    Loading,
    /// From 0 to 1 of the time that is looked at. It can end sooner.
    Following(f64),
}

/// A zoom on an object, and whether it ends because the object was gone.
#[derive(Debug, Clone, PartialEq)]
pub struct Followed {
    pub zoom: Zoom,
    pub was_lost: bool,
}

/// Follows an object from the start of the wish until it is gone or the time is
/// over. This takes about half a second for every look.
pub fn follow(
    tracker: &Tracker,
    clip: &Clip,
    frame_rate: f64,
    folder: &Path,
    wish: &FollowWish,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Pace),
) -> Result<Followed, String> {
    if clip.freeze_at.is_some() {
        return Err("Nothing moves in a held frame. Use a usual zoom".into());
    }
    let limit = last_moment(clip, wish)?;
    // A whole number of frames, so that each look is at one that is shown.
    let step = (frame_rate / LOOKS).round().max(1.0) / frame_rate;
    let count = ((limit - wish.start) / step).floor() as usize;
    let moments: Vec<f64> = (0..=count).map(|i| wish.start + i as f64 * step).collect();
    let last = clip.duration() - 0.5 / frame_rate;
    let shown = moments
        .iter()
        .map(|t| clip.frame_time(t.min(last), frame_rate));
    let shown: Vec<f64> = shown.collect();

    progress(Pace::Loading);
    let mut following: Option<Following> = None;
    let mut points = vec![];
    let mut last_seen = 0;
    let mut was_lost = false;
    let mut problem = None;
    let read = watch(
        &folder.join(&clip.file),
        &shown,
        TRACKING_SIDE,
        |i, still| {
            let seen = look(&mut following, tracker, clip, wish.target, &still, cancel);
            let seen = match seen {
                Ok(seen) => seen,
                Err(e) => {
                    problem = Some(e);
                    return false;
                }
            };
            progress(Pace::Following(i as f64 / count.max(1) as f64));
            if let Some(seen) = seen {
                last_seen = i;
                points.push(TrackPoint {
                    time: clip.local_to_source(moments[i]),
                    x: seen.x,
                    y: seen.y,
                    width: seen.width,
                    height: seen.height,
                });
            } else if (i - last_seen) as f64 * step >= GONE {
                was_lost = true;
            }
            !was_lost
        },
    );
    if let Some(problem) = problem {
        return Err(problem);
    }
    read.map_err(|e| e.to_string())?;

    // It can go just before the time is over.
    was_lost |= last_seen < count;
    let end = if was_lost { moments[last_seen] } else { limit };
    let length = end - wish.start;
    if points.len() < 2 || length < SHORTEST {
        return Err("The object was lost almost at once. Try a moment where it can be seen well, or draw a box around it instead of pointing at it".into());
    }
    points.sort_by(|a, b| a.time.total_cmp(&b.time));
    let ramp = RAMP.min(length / 3.0);
    let (x, y) = middle(wish.target);
    Ok(Followed {
        zoom: Zoom {
            start: wish.start,
            end,
            ramp_in: ramp,
            ramp_out: ramp,
            x,
            y,
            scale: wish.scale,
            easing: Default::default(),
            track: Some(ObjectTrack {
                points,
                fill: wish.fill,
                smoothing: default_smoothing(),
            }),
        },
        was_lost,
    })
}

/// When to stop looking: at the end that is wished for, the next zoom or the end
/// of the clip.
fn last_moment(clip: &Clip, wish: &FollowWish) -> Result<f64, String> {
    let start = wish.start;
    if clip.zooms.iter().any(|z| z.start <= start && z.end > start) {
        return Err("There is a zoom at this time already. Remove it first".into());
    }
    let later = clip.zooms.iter().map(|z| z.start).filter(|s| *s > start);
    let limit = later.fold(clip.duration(), f64::min);
    let limit = limit.min(wish.end.unwrap_or(limit));
    if start < 0.0 || limit - start < SHORTEST {
        return Err(format!(
            "There has to be room for at least {SHORTEST} seconds before the end of the clip or the next zoom"
        ));
    }
    Ok(limit)
}

/// Looks for the object in the next frame, and starts with the first one.
fn look(
    following: &mut Option<Following>,
    tracker: &Tracker,
    clip: &Clip,
    target: Target,
    still: &Still,
    cancel: &Cancel,
) -> Result<Option<Seen>, String> {
    let following = match following {
        Some(following) => following,
        None => {
            let size = (still.width, still.height);
            following.insert(tracker.start(size, in_source(target, clip), cancel)?)
        }
    };
    let pixels = still.pixels.as_chunks::<4>().0;
    let frame: Vec<u8> = pixels.iter().flat_map(|p| [p[2], p[1], p[0]]).collect();
    following.next(&frame, cancel)
}

fn in_source(target: Target, clip: &Clip) -> Target {
    match target {
        Target::Point { x, y } => {
            let (x, y) = to_source_frame((x, y), clip);
            Target::Point { x, y }
        }
        Target::Box {
            x,
            y,
            width,
            height,
        } => {
            let (ax, ay) = to_source_frame((x, y), clip);
            let (bx, by) = to_source_frame((x + width, y + height), clip);
            Target::Box {
                x: ax.min(bx),
                y: ay.min(by),
                width: (ax - bx).abs(),
                height: (ay - by).abs(),
            }
        }
    }
}

fn middle(target: Target) -> (f64, f64) {
    match target {
        Target::Point { x, y } => (x, y),
        Target::Box {
            x,
            y,
            width,
            height,
        } => (x + width / 2.0, y + height / 2.0),
    }
}

pub const TOOLS: &[Def] = &[Def {
    name: "follow_object",
    group: Group::Zooms,
    about: "Zooms in on something that moves, such as a person, a ball or an animal, and keeps it in the middle. Look at the picture first to find the object at the start. A model follows it from there, until it is gone or the time is over. This takes about 8 seconds for every second of video. Change the zoom afterwards with set_zoom. For things that stay where they are, use set_zoom or add_hotspot.",
    input: || {
        object(&[
            ("clip*", text("The id of a video clip")),
            (
                "start*",
                number("When to begin, in seconds on the timeline. The object has to be in view"),
            ),
            (
                "end",
                number(
                    "The latest time to stop. Without it, the zoom goes on until the object is gone or the clip ends",
                ),
            ),
            (
                "x*",
                number(
                    "The middle of the object at the start, in percent of the clip's picture from the left",
                ),
            ),
            ("y*", number("The same from the top")),
            (
                "width",
                number(
                    "The width of a box around the object, in percent. With a box, it is clearer what is meant, such as a person and not just the shirt",
                ),
            ),
            ("height", number("The height of the box")),
            (
                "scale",
                number("How many times larger, from 1.1 to 10. Usually 2.5"),
            ),
            (
                "fill",
                number(
                    "How much of the frame the object fills, from 5 to 100 percent. The zoom goes closer when the object is small, up to `scale`. Usually 40, if it comes closer or goes away",
                ),
            ),
        ])
    },
    run: follow_object,
    label: "Follow an object",
}];

fn follow_object(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        clip: String,
        start: f64,
        end: Option<f64>,
        x: f64,
        y: f64,
        width: Option<f64>,
        height: Option<f64>,
        scale: Option<f64>,
        fill: Option<f64>,
    }
    let wish: Wish = parse(input)?;
    let percent = |v: f64| (0.0..=100.0).contains(&v);
    if !percent(wish.x) || !percent(wish.y) {
        return Err("`x` and `y` are percent, from 0 to 100".into());
    }
    let scale = wish.scale.unwrap_or(2.5);
    if !(1.1..=10.0).contains(&scale) {
        return Err("`scale` has to be from 1.1 to 10".into());
    }
    if wish.fill.is_some_and(|f| !(5.0..=100.0).contains(&f)) {
        return Err("`fill` has to be from 5 to 100".into());
    }
    let timeline = tools.timeline()?;
    let id = find_clip(&timeline, &wish.clip).map_err(|e| e.0)?;
    let track = timeline.tracks.iter().find(|t| t.clip(&id).is_some());
    if track.is_none_or(|t| t.kind != TrackKind::Video) {
        return Err("It has to be a video clip".into());
    }
    let clip = timeline.clip(&id).expect("just found").clone();
    if wish.start < clip.start || wish.start >= clip.end() {
        return Err(format!(
            "`start` has to be inside the clip, from {} to {}",
            num(clip.start),
            num(clip.end())
        ));
    }
    let target = match (wish.width, wish.height) {
        (Some(width), Some(height)) if width > 0.0 && height > 0.0 => {
            let (left, right) = (wish.x - width / 2.0, wish.x + width / 2.0);
            let (top, bottom) = (wish.y - height / 2.0, wish.y + height / 2.0);
            let (left, top) = (left.max(0.0), top.max(0.0));
            Target::Box {
                x: left,
                y: top,
                width: right.min(100.0) - left,
                height: bottom.min(100.0) - top,
            }
        }
        _ => Target::Point {
            x: wish.x,
            y: wish.y,
        },
    };
    let settings = tools.library(|l| l.setting::<Tracking>(TRACKING))?;
    let tracker = settings.unwrap_or_default().tracker()?;
    let wish = FollowWish {
        start: wish.start - clip.start,
        end: wish.end.map(|end| end - clip.start),
        target,
        scale,
        fill: wish.fill,
    };
    let followed = follow(
        &tracker,
        &clip,
        timeline.frame_rate,
        &tools.media_folder()?,
        &wish,
        cancel,
        &mut |_| {},
    )?;
    let (from, to) = (followed.zoom.start, followed.zoom.end);
    let (was_lost, clip_start) = (followed.was_lost, clip.start);
    tools.edit(move |t| {
        // People may have changed it in the meantime.
        let now = t
            .clip(&id)
            .ok_or_else(|| Refused("The clip is gone".into()))?;
        if !plays_the_same(now, &clip) {
            return Err(Refused(
                "The clip was changed while the object was followed. Try again".into(),
            ));
        }
        t.add_zoom(&id, followed.zoom)?;
        Ok(())
    })?;
    let why = match was_lost {
        true => "until it was gone",
        false => "to the end",
    };
    Ok(format!(
        "The zoom follows the object from {} to {}, {why}. Look at a few moments to check that it is the right one.",
        num(clip_start + from),
        num(clip_start + to)
    )
    .into())
}

/// Whether the same footage is at the same times in both. Where the clip is on
/// the timeline makes no difference.
pub fn plays_the_same(a: &Clip, b: &Clip) -> bool {
    let timing = |c: &Clip| {
        let ramps = (c.speed_ramp_in, c.speed_ramp_out);
        (c.trim_start, c.trim_end, c.speed, ramps, c.reverse)
    };
    a.file == b.file && a.freeze_at == b.freeze_at && timing(a) == timing(b)
}

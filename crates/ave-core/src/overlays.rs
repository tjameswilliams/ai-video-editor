//! Graphics on the timeline: how they come and go, and changes to them.

use serde::{Deserialize, Serialize};

use crate::edit::{Edge, EditError, SAME_TIME};
use crate::model::{Id, Overlay, Placement, Timeline, Track, TrackKind, new_id};

/// The least time a graphic can be on screen, in seconds.
pub const MIN_OVERLAY: f64 = 0.1;
/// The longest a graphic can take to appear or leave, in seconds.
pub const MAX_MOTION: f64 = 10.0;
/// How far graphics slide, as part of their own size.
const SLIDE: f64 = 0.3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MotionKind {
    /// There at once.
    #[default]
    None,
    Fade,
    /// Coming from the left when it appears, going to the left when it leaves.
    Left,
    Right,
    Top,
    Bottom,
    Scale,
}

/// How a graphic appears or leaves.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Motion {
    pub kind: MotionKind,
    pub seconds: f64,
}

impl Motion {
    pub const FADE: Self = Self {
        kind: MotionKind::Fade,
        seconds: 0.5,
    };
}

/// How a graphic is shown at one moment, compared to when it is at rest.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pose {
    pub opacity: f64,
    /// To the right and down, in parts of its own width and height.
    pub shift: (f64, f64),
    pub scale: f64,
}

impl Pose {
    /// `away` is 0 at rest and 1 when completely gone.
    fn of(kind: MotionKind, away: f64) -> Self {
        let far = SLIDE * away * away;
        let shift = match kind {
            MotionKind::Left => (-far, 0.0),
            MotionKind::Right => (far, 0.0),
            MotionKind::Top => (0.0, -far),
            MotionKind::Bottom => (0.0, far),
            _ => (0.0, 0.0),
        };
        Self {
            opacity: if kind == MotionKind::None {
                1.0
            } else {
                1.0 - away
            },
            shift,
            scale: if kind == MotionKind::Scale {
                1.0 - away * away
            } else {
                1.0
            },
        }
    }
}

impl Overlay {
    pub fn duration(&self) -> f64 {
        self.end - self.start
    }

    /// When the first moment of it is or would have been on the timeline, if
    /// nothing was cut off.
    pub fn origin(&self) -> f64 {
        self.start - self.before
    }

    /// How long it takes with what was cut off.
    pub fn whole(&self) -> f64 {
        self.before + self.duration() + self.after
    }

    /// Whether parts of it were cut off, or it was made to wait.
    pub fn is_cut(&self) -> bool {
        self.before != 0.0 || self.after != 0.0
    }

    /// Whether it shows what is heard at each moment, like captions do.
    fn follows_sound(&self) -> bool {
        ["spans", "heard"]
            .iter()
            .any(|key| self.properties.contains_key(*key))
    }

    /// How it is shown `time` seconds after it starts.
    pub fn pose_at(&self, time: f64) -> Pose {
        let duration = self.duration();
        let seconds = |m: Motion| match m.kind {
            MotionKind::None => 0.0,
            _ => m.seconds.max(0.0),
        };
        let (enter, exit) = (seconds(self.enter), seconds(self.exit));
        // There may not be time for both.
        let fit = (duration / (enter + exit)).min(1.0);
        let away = |past: f64, seconds: f64| {
            if seconds <= 0.0 {
                0.0
            } else {
                1.0 - (past / (seconds * fit)).clamp(0.0, 1.0)
            }
        };
        let coming = Pose::of(self.enter.kind, away(time, enter));
        let going = Pose::of(self.exit.kind, away(duration - time, exit));
        Pose {
            opacity: coming.opacity * going.opacity * self.spot_at(self.start + time).opacity,
            shift: (
                coming.shift.0 + going.shift.0,
                coming.shift.1 + going.shift.1,
            ),
            scale: coming.scale * going.scale,
        }
    }

    fn is_valid(&self) -> bool {
        let motion = |m: Motion| (0.0..=MAX_MOTION).contains(&m.seconds);
        self.start >= 0.0
            && self.end.is_finite()
            && self.duration() >= MIN_OVERLAY - crate::edit::ROUNDING
            && self.before.is_finite()
            && self.after.is_finite()
            && self.placement.is_valid()
            && self.rotation.is_finite()
            && (0.0..=1.0).contains(&self.opacity)
            && self.keyframes_are_valid()
            && motion(self.enter)
            && motion(self.exit)
    }
}

impl Track {
    pub fn overlay(&self, id: &str) -> Option<&Overlay> {
        self.overlays.iter().find(|o| o.id == id)
    }

    pub(crate) fn is_free(&self, start: f64, end: f64) -> bool {
        let meets = |o: &Overlay| o.start < end - SAME_TIME && o.end > start + SAME_TIME;
        !self.overlays.iter().any(meets)
    }
}

impl Timeline {
    pub fn overlay(&self, id: &str) -> Option<&Overlay> {
        self.tracks.iter().find_map(|t| t.overlay(id))
    }

    /// When a clip or graphic starts and ends.
    pub fn span_of(&self, id: &str) -> Option<(f64, f64)> {
        let clip = self.clip(id).map(|c| (c.start, c.end()));
        clip.or_else(|| self.overlay(id).map(|o| (o.start, o.end)))
    }

    /// The track that a clip or graphic is on.
    pub fn track_of(&self, id: &str) -> Option<&Track> {
        let has = |t: &&Track| t.clip(id).is_some() || t.overlay(id).is_some();
        self.tracks.iter().find(has)
    }

    /// The overlay, if its track is not locked.
    pub(crate) fn overlay_mut(&mut self, id: &str) -> Result<&mut Overlay, EditError> {
        let track = self.overlay_track(id)?;
        let overlays = &mut self.tracks[track].overlays;
        Ok(overlays
            .iter_mut()
            .find(|o| o.id == id)
            .expect("it is on this track"))
    }

    /// Which track an overlay is on, if it is not locked.
    fn overlay_track(&self, id: &str) -> Result<usize, EditError> {
        let found = self.tracks.iter().position(|t| t.overlay(id).is_some());
        let track = found.ok_or(EditError::GraphicNotFound)?;
        if self.tracks[track].locked {
            return Err(EditError::TrackLocked);
        }
        Ok(track)
    }

    /// Adds a graphic on the first graphics track with room for it. If there is
    /// none, a new track goes in front of everything. Returns the new graphic.
    pub fn add_overlay(&mut self, overlay: Overlay) -> Result<Id, EditError> {
        if !overlay.is_valid() {
            return Err(EditError::InvalidValue);
        }
        let free = |t: &Track| {
            t.kind == TrackKind::Graphics
                && !t.locked
                && t.visible
                && t.is_free(overlay.start, overlay.end)
        };
        let track = match self.tracks.iter().position(free) {
            Some(track) => track,
            None => self.add_graphics_track(),
        };
        let id = new_id();
        self.tracks[track].overlays.push(Overlay {
            id: id.clone(),
            ..overlay
        });
        Ok(id)
    }

    fn add_graphics_track(&mut self) -> usize {
        let graphics = |t: &&Track| t.kind == TrackKind::Graphics;
        let number = self.tracks.iter().filter(graphics).count() + 1;
        self.add_track(TrackKind::Graphics, &format!("Graphics {number}"));
        let track = self.tracks.pop().expect("just added");
        self.tracks.insert(0, track);
        0
    }

    /// Changes anything about a graphic except which one it is.
    pub fn change_overlay(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut Overlay),
    ) -> Result<(), EditError> {
        let overlay = self.overlay_mut(id)?;
        let mut changed = overlay.clone();
        change(&mut changed);
        changed.id.clone_from(&overlay.id);
        if !changed.is_valid() {
            return Err(EditError::InvalidValue);
        }
        *overlay = changed;
        Ok(())
    }

    /// Moves a graphic, optionally to another track. Returns where it ended up.
    pub fn move_overlay(
        &mut self,
        id: &str,
        to: f64,
        to_track: Option<&str>,
    ) -> Result<f64, EditError> {
        if !to.is_finite() {
            return Err(EditError::InvalidValue);
        }
        let from = self.overlay_track(id)?;
        let target = match to_track {
            Some(wanted) => self.track_index(wanted)?,
            None => from,
        };
        if self.tracks[target].locked {
            return Err(EditError::TrackLocked);
        }
        if self.tracks[target].kind != TrackKind::Graphics {
            return Err(EditError::WrongTrackKind);
        }
        let overlay = self.overlay_mut(id).expect("just found");
        let start = to.max(0.0);
        overlay.end = start + overlay.duration();
        overlay.start = start;
        if target != from {
            let overlays = &mut self.tracks[from].overlays;
            let index = overlays.iter().position(|o| o.id == id);
            let overlay = overlays.remove(index.expect("just found"));
            self.tracks[target].overlays.push(overlay);
        }
        Ok(start)
    }

    /// Cuts a graphic in two. Both go on as if it were still one. Returns the
    /// second half.
    pub(crate) fn split_overlay(&mut self, id: &str, time: f64) -> Result<Id, EditError> {
        let track = self.overlay_track(id)?;
        let overlay = self.overlay_mut(id).expect("just found");
        let least = MIN_OVERLAY - crate::edit::ROUNDING;
        if !(time - overlay.start >= least && overlay.end - time >= least) {
            return Err(EditError::OutsideGraphic);
        }
        let mut tail = overlay.clone();
        tail.id = new_id();
        tail.before += time - overlay.start;
        overlay.after += overlay.end - time;
        (overlay.end, tail.start) = (time, time);
        // It does not leave and come back at the cut.
        (overlay.exit, tail.enter) = Default::default();
        let tail_id = tail.id.clone();
        self.tracks[track].overlays.push(tail);
        Ok(tail_id)
    }

    /// Moves one edge of a graphic. Where something was cut off, that comes back
    /// first. Keyframes and captions stay at their time. Returns where the edge
    /// ended up.
    pub fn trim_overlay(&mut self, id: &str, edge: Edge, to: f64) -> Result<f64, EditError> {
        if !to.is_finite() {
            return Err(EditError::InvalidValue);
        }
        let overlay = self.overlay_mut(id)?;
        let stays = overlay.follows_sound();
        // What is cut off grows only where there is a cut already, as others
        // start anew and end in their own way wherever their edges are.
        let left = |cut: f64, by: f64| match (stays, cut > 0.0) {
            (true, _) => cut + by,
            (false, true) => (cut + by).max(0.0),
            (false, false) => cut,
        };
        Ok(match edge {
            Edge::Start => {
                let to = to.min(overlay.end - MIN_OVERLAY).max(0.0);
                let origin = overlay.origin();
                overlay.before = left(overlay.before, to - overlay.start);
                overlay.start = to;
                let moved = overlay.origin() - origin;
                for keyframe in &mut overlay.keyframes {
                    keyframe.time -= moved;
                }
                to
            }
            Edge::End => {
                let to = to.max(overlay.start + MIN_OVERLAY);
                overlay.after = left(overlay.after, overlay.end - to);
                overlay.end = to;
                to
            }
        })
    }
}

impl Placement {
    /// The largest placement, in percent of the frame.
    const MOST: f64 = 10_000.0;

    pub(crate) fn is_valid(&self) -> bool {
        let size = |v: f64| v > 0.0 && v <= Self::MOST;
        let place = |v: f64| v.abs() <= Self::MOST;
        size(self.width) && size(self.height) && place(self.x) && place(self.y)
    }
}

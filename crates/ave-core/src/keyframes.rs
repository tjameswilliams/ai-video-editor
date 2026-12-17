//! Graphics that move, turn, grow or fade from one moment to another.

use serde::{Deserialize, Serialize};

use crate::easing::Easing;
use crate::edit::EditError;
use crate::model::{Overlay, Placement, Timeline};

/// Where a graphic is and how it looks at a moment, apart from how it appears
/// and leaves.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Spot {
    pub placement: Placement,
    /// Clockwise degrees.
    pub rotation: f64,
    pub opacity: f64,
}

impl Default for Spot {
    fn default() -> Self {
        Self {
            placement: Placement::FULL,
            rotation: 0.0,
            opacity: 1.0,
        }
    }
}

/// A moment at which a graphic is somewhere. Between two of them it is on its
/// way. Before the first and after the last it stays where it is.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Keyframe {
    /// Seconds since the first moment of the graphic, see [`Overlay::origin`].
    pub time: f64,
    pub spot: Spot,
    /// How it gets here from the one before.
    pub easing: Easing,
}

/// The way between two places. At rest both are the same.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Path {
    pub from: Placement,
    pub to: Placement,
    /// From 0 to 1, with easing applied.
    pub progress: f64,
}

impl Path {
    pub const fn still(at: Placement) -> Self {
        Self {
            from: at,
            to: at,
            progress: 0.0,
        }
    }

    pub fn here(&self) -> Placement {
        let at = |part: fn(&Placement) -> f64| mix(part(&self.from), part(&self.to), self.progress);
        Placement {
            x: at(|p| p.x),
            y: at(|p| p.y),
            width: at(|p| p.width),
            height: at(|p| p.height),
        }
    }
}

/// Exact at both ends.
fn mix(from: f64, to: f64, progress: f64) -> f64 {
    if from == to || progress >= 1.0 {
        return to;
    }
    from + (to - from) * progress
}

impl Spot {
    pub(crate) fn is_valid(&self) -> bool {
        self.placement.is_valid()
            && self.rotation.is_finite()
            && (0.0..=1.0).contains(&self.opacity)
    }
}

impl Overlay {
    /// The keyframes on both sides of a moment, and how far it is between them.
    fn around(&self, time: f64) -> (Spot, Spot, f64) {
        let next = self.keyframes.iter().position(|k| k.time > time);
        let last = self.keyframes.last();
        match (next, last) {
            (_, None) => (self.own_spot(), self.own_spot(), 0.0),
            (Some(0), _) => (self.keyframes[0].spot, self.keyframes[0].spot, 0.0),
            (None, Some(last)) => (last.spot, last.spot, 0.0),
            (Some(next), _) => {
                let (a, b) = (&self.keyframes[next - 1], &self.keyframes[next]);
                let progress = (time - a.time) / (b.time - a.time);
                (a.spot, b.spot, b.easing.apply(progress))
            }
        }
    }

    /// Where it is when it has no keyframes.
    pub fn own_spot(&self) -> Spot {
        Spot {
            placement: self.placement,
            rotation: self.rotation,
            opacity: self.opacity,
        }
    }

    pub fn set_own_spot(&mut self, spot: Spot) {
        (self.placement, self.rotation, self.opacity) =
            (spot.placement, spot.rotation, spot.opacity);
    }

    /// The way it is on at a time on the timeline.
    pub fn path_at(&self, time: f64) -> Path {
        let (from, to, progress) = self.around(time - self.origin());
        Path {
            from: from.placement,
            to: to.placement,
            progress,
        }
    }

    /// Where it is at a time on the timeline.
    pub fn spot_at(&self, time: f64) -> Spot {
        let (from, to, progress) = self.around(time - self.origin());
        Spot {
            placement: self.path_at(time).here(),
            rotation: mix(from.rotation, to.rotation, progress),
            opacity: mix(from.opacity, to.opacity, progress),
        }
    }

    /// Where it is when it can first be seen.
    pub fn first_spot(&self) -> Spot {
        self.spot_at(self.start)
    }

    pub(crate) fn keyframes_are_valid(&self) -> bool {
        let is_good = |k: &Keyframe| k.time.is_finite() && k.spot.is_valid();
        self.keyframes.iter().all(is_good) && self.keyframes.is_sorted_by(|a, b| a.time < b.time)
    }
}

impl Timeline {
    /// Two keyframes are never in the same frame.
    fn same_frame(&self) -> f64 {
        0.5 / self.frame_rate
    }

    /// The keyframe of a graphic that is in the same frame as a time.
    pub fn keyframe_at(&self, id: &str, time: f64) -> Option<usize> {
        let overlay = self.overlay(id)?;
        let time = time - overlay.origin();
        let near = |k: &Keyframe| (k.time - time).abs() < self.same_frame();
        overlay.keyframes.iter().position(near)
    }

    /// The time closest to the given one at which a graphic can be seen.
    pub fn moment_of(&self, id: &str, time: f64) -> Option<f64> {
        let overlay = self.overlay(id)?;
        let last = overlay.end - 1.0 / self.frame_rate;
        Some(time.min(last).max(overlay.start))
    }

    /// Changes where a graphic is. If it has keyframes, only at `time`.
    pub fn change_spot(
        &mut self,
        id: &str,
        time: f64,
        change: impl FnOnce(&mut Spot),
    ) -> Result<(), EditError> {
        let overlay = self.overlay(id).ok_or(EditError::GraphicNotFound)?;
        if !overlay.keyframes.is_empty() {
            return self.set_keyframe(id, time, None, change).map(|_| ());
        }
        let mut spot = overlay.own_spot();
        change(&mut spot);
        self.change_overlay(id, |o| o.set_own_spot(spot))
    }

    /// Says where a graphic is at a time on the timeline, and how it gets there.
    /// A keyframe in the same frame is changed. Returns which one it is.
    pub fn set_keyframe(
        &mut self,
        id: &str,
        time: f64,
        easing: Option<Easing>,
        change: impl FnOnce(&mut Spot),
    ) -> Result<usize, EditError> {
        let there = self.keyframe_at(id, time);
        let overlay = self.overlay(id).ok_or(EditError::GraphicNotFound)?;
        let is_shown = overlay.start - self.same_frame() <= time && time <= overlay.end;
        if there.is_none() && !is_shown {
            return Err(EditError::OutsideGraphic);
        }
        let mut keyframe = match there {
            Some(index) => overlay.keyframes[index],
            None => Keyframe {
                time: time - overlay.origin(),
                spot: overlay.spot_at(time),
                easing: Easing::default(),
            },
        };
        keyframe.easing = easing.unwrap_or(keyframe.easing);
        change(&mut keyframe.spot);
        let before = |k: &&Keyframe| k.time < keyframe.time;
        let index = overlay.keyframes.iter().take_while(before).count();
        self.change_overlay(id, |o| match there {
            Some(index) => o.keyframes[index] = keyframe,
            None => o.keyframes.insert(index, keyframe),
        })?;
        Ok(index)
    }

    /// Moves a keyframe to another time on the timeline, but not past the ones
    /// next to it. Returns where it ended up.
    pub fn move_keyframe(&mut self, id: &str, index: usize, to: f64) -> Result<f64, EditError> {
        let overlay = self.overlay(id).ok_or(EditError::GraphicNotFound)?;
        let all = &overlay.keyframes;
        if index >= all.len() {
            return Err(EditError::KeyframeNotFound);
        }
        if !to.is_finite() {
            return Err(EditError::InvalidValue);
        }
        let origin = overlay.origin();
        let frame = 1.0 / self.frame_rate;
        let least = match index {
            0 => overlay.start,
            _ => origin + all[index - 1].time + frame,
        };
        let most = match all.get(index + 1) {
            Some(next) => origin + next.time - frame,
            None => overlay.end,
        };
        let to = to.min(most).max(least);
        self.change_overlay(id, |o| o.keyframes[index].time = to - origin)?;
        Ok(to)
    }

    pub fn set_keyframe_easing(
        &mut self,
        id: &str,
        index: usize,
        easing: Easing,
    ) -> Result<(), EditError> {
        self.check_keyframe(id, index)?;
        self.change_overlay(id, |o| o.keyframes[index].easing = easing)
    }

    /// Without its last one, a graphic stays where that was.
    pub fn remove_keyframe(&mut self, id: &str, index: usize) -> Result<(), EditError> {
        self.check_keyframe(id, index)?;
        self.change_overlay(id, |o| {
            let removed = o.keyframes.remove(index);
            if o.keyframes.is_empty() {
                o.set_own_spot(removed.spot);
            }
        })
    }

    /// Keeps a graphic where it is at `time`.
    pub fn remove_keyframes(&mut self, id: &str, time: f64) -> Result<(), EditError> {
        let overlay = self.overlay(id).ok_or(EditError::GraphicNotFound)?;
        let spot = overlay.spot_at(time);
        self.change_overlay(id, |o| {
            o.keyframes.clear();
            o.set_own_spot(spot);
        })
    }

    fn check_keyframe(&self, id: &str, index: usize) -> Result<(), EditError> {
        let overlay = self.overlay(id).ok_or(EditError::GraphicNotFound)?;
        let found = overlay.keyframes.get(index);
        found.map(|_| ()).ok_or(EditError::KeyframeNotFound)
    }
}

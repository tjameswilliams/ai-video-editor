//! Adding, resizing and removing transitions.
//!
//! A transition needs its clips to overlap, so changing one slides the second
//! clip and everything after it, on every track, to keep sound and graphics in
//! step with the picture.

use std::fmt;

use crate::easing::Easing;
use crate::edit::{ROUNDING, Scope};
use crate::model::{Timeline, Track, Transition, TransitionKind};

/// A transition never covers more than this share of the footage available.
const MAX_SHARE: f64 = 0.9;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransitionError {
    ClipNotFound,
    /// The second clip has to be the next one on the same track.
    NotAdjacent,
    InvalidDuration,
}

impl fmt::Display for TransitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::ClipNotFound => "Both clips must be on the same track",
            Self::NotAdjacent => "A transition can only join a clip to the next one on its track",
            Self::InvalidDuration => "Transition length must be more than 0 seconds",
        })
    }
}

impl std::error::Error for TransitionError {}

impl Transition {
    /// When the two clips overlap on the timeline, if they do.
    pub fn span(&self, track: &Track) -> Option<(f64, f64)> {
        let start = track.clip(&self.to)?.start;
        let end = track.clip(&self.from)?.end();
        (end > start).then_some((start, end))
    }

    /// The span, if the first clip also starts first and does not outlast the second.
    pub(crate) fn valid_span(&self, track: &Track) -> Option<(f64, f64)> {
        let (from, to) = (track.clip(&self.from)?, track.clip(&self.to)?);
        let in_order = from.start < to.start && from.end() <= to.end() + ROUNDING;
        self.span(track).filter(|_| in_order)
    }

    pub(crate) fn duration(&self, track: &Track) -> f64 {
        self.span(track).map_or(0.0, |(start, end)| end - start)
    }
}

impl Timeline {
    /// Joins two neighboring clips, replacing any transition between them.
    /// Returns the length used, which is shorter than asked for when the clips
    /// do not have enough footage.
    pub fn set_transition(
        &mut self,
        from: &str,
        to: &str,
        kind: TransitionKind,
        easing: Easing,
        duration: f64,
    ) -> Result<f64, TransitionError> {
        if !duration.is_finite() || duration <= 0.0 {
            return Err(TransitionError::InvalidDuration);
        }
        let track = self
            .tracks
            .iter_mut()
            .find(|t| t.clip(from).is_some() && t.clip(to).is_some())
            .ok_or(TransitionError::ClipNotFound)?;
        let (a, b) = (track.clip(from).unwrap(), track.clip(to).unwrap());
        let between = |start: f64| start >= a.start && start < b.start;
        let adjacent =
            a.start < b.start && !track.clips.iter().any(|c| c.id != a.id && between(c.start));
        if !adjacent {
            return Err(TransitionError::NotAdjacent);
        }

        // Footage already used by the neighboring transitions is not available.
        let used = |joins: fn(&Transition) -> &str, id: &str| {
            let other = track.transitions.iter().find(|t| joins(t) == id);
            other.map_or(0.0, |t| t.duration(track))
        };
        let free_a = a.duration() - used(|t| &t.to, from);
        let free_b = b.duration() - used(|t| &t.from, to);
        let duration = duration.min(free_a * MAX_SHARE).min(free_b * MAX_SHARE);

        let (b_start, shift) = (b.start, a.end() - b.start - duration);
        track
            .transitions
            .retain(|t| !(t.from == from && t.to == to));
        track.transitions.push(Transition {
            from: from.into(),
            to: to.into(),
            kind,
            easing,
        });
        self.slide_after(Scope::All, b_start, shift, &[]);
        Ok(duration)
    }

    /// Removes a transition and slides the second clip back to the first one's end.
    /// Returns false if there was none.
    pub fn remove_transition(&mut self, from: &str, to: &str) -> bool {
        for track in &mut self.tracks {
            if let Some(i) = track
                .transitions
                .iter()
                .position(|t| t.from == from && t.to == to)
            {
                let removed = track.transitions.remove(i);
                if let Some((start, end)) = removed.span(track) {
                    self.slide_after(Scope::All, start, end - start, &[]);
                }
                return true;
            }
        }
        false
    }
}

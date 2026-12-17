//! Removing or speeding through silence. Finding it is the media layer's job.

use std::collections::HashMap;

use crate::edit::{EditError, MAX_SPEED, Scope, SpeedChange};
use crate::model::{Clip, Id, Timeline, Transition, new_id};

/// After padding, silences shorter than this are left alone.
const MIN_CUT: f64 = 0.1;
/// Slivers shorter than this join the cut beside them.
const MIN_PIECE: f64 = 1e-3;

/// A stretch of time, in source-file seconds.
pub type Range = (f64, f64);

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tighten {
    /// Silence left on each side of speech.
    pub padding: f64,
    pub action: SilenceAction,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SilenceAction {
    Remove,
    SpeedUp { speed: f64, preserve_pitch: bool },
}

impl Default for Tighten {
    fn default() -> Self {
        Self {
            padding: 0.1,
            action: SilenceAction::Remove,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Tightened {
    pub cuts: usize,
    pub seconds_saved: f64,
}

impl Timeline {
    /// Tightens one clip and moves up the rest of its track.
    pub fn tighten_clip(
        &mut self,
        id: &str,
        silences: &[Range],
        how: Tighten,
    ) -> Result<Tightened, EditError> {
        check(how)?;
        let (track, clip) = self.editable(id)?;
        if track.clips.iter().any(is_synced_segment) {
            return Err(EditError::SyncedSegments);
        }
        if !plays_normally(clip) {
            return Err(EditError::NotNormalSpeed);
        }
        let mut tracks = vec![self.find(id)?.0];
        for follower in self.followers(id) {
            tracks.push(self.find(&follower)?.0);
        }
        Ok(self.tighten(id, silences, how, Scope::Tracks(tracks)))
    }

    /// Tightens every clip on a track that can be, and moves every track
    /// together so whatever was lined up stays lined up. `silences` is by clip.
    pub fn tighten_track(
        &mut self,
        track_id: &str,
        silences: &HashMap<Id, Vec<Range>>,
        how: Tighten,
    ) -> Result<Tightened, EditError> {
        check(how)?;
        let track = &self.tracks[self.track_index(track_id)?];
        if track.locked {
            return Err(EditError::TrackLocked);
        }
        let cuttable = track
            .clips
            .iter()
            .filter(|c| !c.locked && plays_normally(c));
        let ids: Vec<Id> = cuttable.map(|c| c.id.clone()).collect();
        let mut total = Tightened::default();
        for id in ids {
            let Some(silences) = silences.get(&id) else {
                continue;
            };
            let result = self.tighten(&id, silences, how, Scope::All);
            total.cuts += result.cuts;
            total.seconds_saved += result.seconds_saved;
        }
        Ok(total)
    }

    fn tighten(&mut self, id: &str, silences: &[Range], how: Tighten, scope: Scope) -> Tightened {
        let (track, index) = self.find(id).expect("caller checked the clip exists");
        let track = &self.tracks[track];
        let clip = &track.clips[index];
        // Footage inside a transition is shared with the neighbor, so leave it, and
        // a little more so that the piece there outlasts its transition.
        let joined = |id: fn(&Transition) -> &Id| {
            let transition = track.transitions.iter().find(|t| *id(t) == clip.id);
            transition.and_then(|t| t.span(track))
        };
        let from = joined(|t| &t.to).map_or(clip.start, |(_, end)| end + MIN_CUT);
        let to = joined(|t| &t.from).map_or(clip.end(), |(start, _)| start - MIN_CUT);
        let shift = clip.start - clip.trim_start;
        let allowed = (from - shift, to - shift);
        let cuts: Vec<Range> = padded_cuts(silences, allowed, how.padding)
            .iter()
            .map(|(a, b)| (a + shift, b + shift))
            .collect();

        let covers_all = cuts
            .first()
            .is_some_and(|(a, b)| *a <= clip.start && *b >= clip.end());
        if cuts.is_empty() || (covers_all && how.action == SilenceAction::Remove) {
            return Tightened::default();
        }

        let remaining = match how.action {
            SilenceAction::Remove => 0.0,
            SilenceAction::SpeedUp { speed, .. } => 1.0 / speed,
        };
        let map = |t: f64| {
            let gone: f64 = cuts
                .iter()
                .map(|(a, b)| (t.min(*b) - a).max(0.0) * (1.0 - remaining))
                .sum();
            t - gone
        };
        let seconds_saved = cuts.iter().map(|(a, b)| (b - a) * (1.0 - remaining)).sum();

        // Cut the clip and its locked audio at the same moments, pairing the pieces.
        let mut pieces: HashMap<Id, Vec<Clip>> = HashMap::new();
        let mut leaders: HashMap<usize, Id> = HashMap::new();
        let mut made = Vec::new();
        for member in [vec![id.to_string()], self.followers(id)].concat() {
            let original = self.clip(&member).unwrap();
            let mut parts = Vec::new();
            for (segment, (a, b), silent) in segments(&cuts, original.start, original.end()) {
                if silent && how.action == SilenceAction::Remove {
                    continue;
                }
                let mut part = original.slice(a - original.start, b - original.start);
                if !parts.is_empty() {
                    part.id = new_id();
                }
                if let (
                    true,
                    SilenceAction::SpeedUp {
                        speed,
                        preserve_pitch,
                    },
                ) = (silent, how.action)
                {
                    part.set_speed(SpeedChange {
                        speed,
                        ramp_in: 0.0,
                        ramp_out: 0.0,
                        preserve_pitch,
                    });
                }
                part.start = map(a);
                if member == id {
                    leaders.insert(segment, part.id.clone());
                } else if let Some(leader) = leaders.get(&segment) {
                    part.linked_clip = Some(leader.clone());
                }
                made.push(part.id.clone());
                parts.push(part);
            }
            pieces.insert(member, parts);
        }

        for track in &mut self.tracks {
            for transition in &mut track.transitions {
                if let Some(last) = pieces.get(&transition.from).and_then(|p| p.last()) {
                    transition.from = last.id.clone();
                }
            }
            let clips = std::mem::take(&mut track.clips);
            let replace = |clip: Clip| pieces.remove(&clip.id).unwrap_or_else(|| vec![clip]);
            track.clips = clips.into_iter().flat_map(replace).collect();
        }
        let count = cuts.len();
        self.remap(scope, map, &made);
        Tightened {
            cuts: count,
            seconds_saved,
        }
    }
}

fn check(how: Tighten) -> Result<(), EditError> {
    let speed_ok = match how.action {
        SilenceAction::Remove => true,
        SilenceAction::SpeedUp { speed, .. } => speed > 1.0 && speed <= MAX_SPEED,
    };
    if speed_ok && how.padding >= 0.0 {
        Ok(())
    } else {
        Err(EditError::InvalidValue)
    }
}

/// A segment recorded in sync with something on another track.
fn is_synced_segment(clip: &Clip) -> bool {
    clip.locked && clip.linked_clip.is_none()
}

fn plays_normally(clip: &Clip) -> bool {
    clip.speed == 1.0 && !clip.reverse && clip.freeze_at.is_none()
}

/// The parts of `silences` worth cutting: inside `allowed`, with `padding` left
/// on both sides, merged where they touch.
pub fn padded_cuts(silences: &[Range], allowed: Range, padding: f64) -> Vec<Range> {
    let mut cuts: Vec<Range> = silences
        .iter()
        .filter(|(start, end)| *end > allowed.0 && *start < allowed.1)
        .map(|(start, end)| {
            (
                (start + padding).max(allowed.0),
                (end - padding).min(allowed.1),
            )
        })
        .filter(|(start, end)| end - start >= MIN_CUT)
        .collect();
    cuts.sort_by(|a, b| a.0.total_cmp(&b.0));
    cuts.dedup_by(|next, previous| {
        let touching = next.0 <= previous.1;
        if touching {
            previous.1 = previous.1.max(next.1);
        }
        touching
    });
    cuts
}

/// Divides `start..end` at the cuts. Yields each part's number, which is the same
/// for every clip given the same cuts, its range, and whether it is silent.
fn segments(cuts: &[Range], start: f64, end: f64) -> Vec<(usize, Range, bool)> {
    let mut parts = Vec::new();
    let mut cursor = f64::NEG_INFINITY;
    for (i, cut) in cuts.iter().enumerate() {
        parts.push((i * 2, (cursor, cut.0), false));
        parts.push((i * 2 + 1, *cut, true));
        cursor = cut.1;
    }
    parts.push((cuts.len() * 2, (cursor, f64::INFINITY), false));
    let clamp = |(n, (a, b), silent): (usize, Range, bool)| (n, (a.max(start), b.min(end)), silent);
    parts
        .into_iter()
        .map(clamp)
        .filter(|(_, (a, b), _)| b - a > MIN_PIECE)
        .collect()
}

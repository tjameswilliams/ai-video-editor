//! Copying clips and graphics, and putting the copies somewhere else.

use std::collections::{HashMap, HashSet};

use crate::edit::{EditError, SAME_TIME, Scope};
use crate::model::{Clip, Id, Overlay, Timeline, Track, TrackKind, Transition, new_id};

/// Copied clips and graphics. They stay as they were, whatever happens to the originals.
#[derive(Debug, Clone, PartialEq)]
pub struct Copied {
    /// One for each track that something was copied from, from the top down.
    rows: Vec<Row>,
}

#[derive(Debug, Clone, PartialEq)]
struct Row {
    track: Id,
    kind: TrackKind,
    name: String,
    clips: Vec<Clip>,
    transitions: Vec<Transition>,
    overlays: Vec<Overlay>,
}

/// What happens to clips and graphics that are in the way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InTheWay {
    /// They stay, and the new ones may cover them.
    Keep,
    /// They move back, as far as needed.
    PushBack,
}

impl Copied {
    /// The media files that the clips play. Those in graphics are not included,
    /// as only whoever draws them knows what their settings mean.
    pub fn files(&self) -> HashSet<&str> {
        self.clips().map(|c| c.file.as_str()).collect()
    }

    fn clips(&self) -> impl Iterator<Item = &Clip> {
        self.rows.iter().flat_map(|r| &r.clips)
    }

    pub fn overlays(&self) -> impl Iterator<Item = &Overlay> {
        self.rows.iter().flat_map(|r| &r.overlays)
    }

    /// When the first one starts and the last one ends.
    fn span(&self) -> (f64, f64) {
        let clips = self.clips().map(|c| (c.start, c.end()));
        let all = clips.chain(self.overlays().map(|o| (o.start, o.end)));
        all.fold((f64::INFINITY, 0.0), |(start, end), next| {
            (start.min(next.0), end.max(next.1))
        })
    }
}

impl Timeline {
    /// Copies clips and graphics, with the sound that is locked to the clips and
    /// the transitions between them. `None` if there is nothing to copy.
    pub fn copy(&self, ids: &[Id]) -> Option<Copied> {
        let mut wanted: HashSet<Id> = ids.iter().cloned().collect();
        wanted.extend(ids.iter().flat_map(|id| self.followers(id)));
        let rows = self.tracks.iter().map(|track| {
            let clips = track.clips.iter().filter(|c| wanted.contains(&c.id));
            let both = |t: &&Transition| wanted.contains(&t.from) && wanted.contains(&t.to);
            Row {
                track: track.id.clone(),
                kind: track.kind,
                name: track.name.clone(),
                clips: clips.cloned().collect(),
                transitions: track.transitions.iter().filter(both).cloned().collect(),
                overlays: track
                    .overlays
                    .iter()
                    .filter(|o| wanted.contains(&o.id))
                    .cloned()
                    .collect(),
            }
        });
        let rows: Vec<Row> = rows
            .filter(|r| !r.clips.is_empty() || !r.overlays.is_empty())
            .collect();
        (!rows.is_empty()).then_some(Copied { rows })
    }

    /// Adds what was copied so that the first of it starts at `at`. It goes on
    /// the tracks it came from. Where that is not possible it goes on another
    /// track of the same kind, which is added if there is none. Returns the new
    /// clips and graphics.
    pub fn paste(
        &mut self,
        copied: &Copied,
        at: f64,
        others: InTheWay,
    ) -> Result<Vec<Id>, EditError> {
        if !at.is_finite() || at < 0.0 {
            return Err(EditError::InvalidValue);
        }
        let tracks_before = self.tracks.len();
        let mut targets: Vec<usize> = vec![];
        // Rows that can go home do so first, so that others do not take the place.
        let from = copied.span().0;
        // Graphics never cover others on their own track.
        let fits = |track: &Track, row: &Row| {
            others == InTheWay::PushBack
                || row.overlays.iter().all(|o| {
                    let shift = at - from;
                    track.is_free(o.start + shift, o.end + shift)
                })
        };
        let homes: Vec<Option<usize>> = copied
            .rows
            .iter()
            .map(|row| {
                let home = self.tracks.iter().position(|t| t.id == row.track)?;
                let track = &self.tracks[home];
                (track.kind == row.kind && !track.locked && fits(track, row)).then_some(home)
            })
            .collect();
        for (row, home) in copied.rows.iter().zip(&homes) {
            let free = |i: &usize| {
                let track = &self.tracks[*i];
                let taken = targets.contains(i) || homes.contains(&Some(*i));
                track.kind == row.kind && !track.locked && !taken && fits(track, row)
            };
            let target = home.or_else(|| (0..self.tracks.len()).find(free));
            targets.push(target.unwrap_or_else(|| {
                self.add_track(row.kind, &row.name);
                self.tracks.len() - 1
            }));
        }

        let (start, end) = copied.span();
        if others == InTheWay::PushBack {
            let tracks = targets.iter().map(|t| &self.tracks[*t]);
            let after = tracks
                .flat_map(|t| {
                    let overlays = t.overlays.iter().map(|o| o.start);
                    t.clips.iter().map(|c| c.start).chain(overlays)
                })
                .filter(|s| *s >= at - SAME_TIME);
            let next = after.fold(f64::INFINITY, f64::min);
            let needed = at + (end - start) - next;
            if needed > 0.0 {
                self.slide_after(Scope::Tracks(targets.clone()), at, needed, &[]);
            }
        }

        let originals = || {
            let overlays = copied.overlays().map(|o| &o.id);
            copied.clips().map(|c| &c.id).chain(overlays)
        };
        let ids: HashMap<&Id, Id> = originals().map(|id| (id, new_id())).collect();
        for (row, target) in copied.rows.iter().zip(targets) {
            for clip in &row.clips {
                let leader = clip.linked_clip.as_ref().and_then(|l| ids.get(l));
                self.tracks[target].clips.push(Clip {
                    id: ids[&clip.id].clone(),
                    start: clip.start - start + at,
                    // Copied without its video, sound no longer follows it.
                    locked: clip.locked && (clip.linked_clip.is_none() || leader.is_some()),
                    linked_clip: leader.cloned(),
                    ..clip.clone()
                });
            }
            let transitions = row.transitions.iter().map(|t| Transition {
                from: ids[&t.from].clone(),
                to: ids[&t.to].clone(),
                ..t.clone()
            });
            self.tracks[target].transitions.extend(transitions);
            let overlays = row.overlays.iter().map(|o| Overlay {
                id: ids[&o.id].clone(),
                start: o.start - start + at,
                end: o.end - start + at,
                ..o.clone()
            });
            self.tracks[target].overlays.extend(overlays);
        }
        // New tracks were added at the back, where video would hide graphics.
        let mut added = self.tracks.split_off(tracks_before);
        added.retain(|track| {
            let in_front = track.kind == TrackKind::Graphics;
            if in_front {
                self.tracks.insert(0, track.clone());
            }
            !in_front
        });
        self.tracks.extend(added);
        self.drop_broken_transitions();
        Ok(originals().map(|id| ids[id].clone()).collect())
    }

    /// Copies clips and graphics to straight after themselves. Clips push back
    /// what follows. Returns the copies.
    pub fn duplicate(&mut self, items: &[Id]) -> Result<Vec<Id>, EditError> {
        for id in items {
            self.check_editable(id)?;
        }
        let copied = self.copy(items).ok_or(EditError::ClipNotFound)?;
        let mut at = copied.span().1;
        if copied.clips().next().is_none() {
            // Other graphics belong to the video below them, so they stay.
            return self.paste(&copied, at, InTheWay::Keep);
        }
        // Not in the middle of another one, such as a clip that fades in there.
        let has = |t: &Track, id: &Id| t.clip(id).is_some() || t.overlay(id).is_some();
        let touched = |t: &&Track| items.iter().any(|id| has(t, id));
        let mut across: Vec<(f64, f64)> = self
            .tracks
            .iter()
            .filter(touched)
            .flat_map(|t| {
                let overlays = t.overlays.iter().map(|o| (o.start, o.end));
                t.clips.iter().map(|c| (c.start, c.end())).chain(overlays)
            })
            .collect();
        across.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (start, end) in across {
            if start < at - SAME_TIME {
                at = at.max(end);
            }
        }
        self.paste(&copied, at, InTheWay::PushBack)
    }
}

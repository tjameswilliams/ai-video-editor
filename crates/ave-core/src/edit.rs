//! Editing operations. Each either succeeds completely or leaves the timeline
//! untouched.
//!
//! Positions are timeline seconds. Audio locked to a video clip follows every
//! edit made to that clip.

use std::collections::{HashMap, HashSet};
use std::fmt;

use crate::effects::{EffectKind, EffectWindow, effect_strength};
use crate::model::{Clip, Id, Timeline, Track, TrackKind, new_id};
use crate::time::SpeedProfile;
use crate::transitions::TransitionError;
use crate::zoom::{PreparedZoom, Zoom, view_at};

pub const MIN_SPEED: f64 = 0.1;
pub const MAX_SPEED: f64 = 20.0;
/// The least source footage a trim can leave, in seconds.
pub const MIN_FOOTAGE: f64 = 0.1;
/// Longer than any still will be stretched, in seconds.
const ALWAYS: f64 = 1e6;
/// Absorbs floating point error when two times should be equal.
pub(crate) const ROUNDING: f64 = 1e-6;
/// Times closer than this are treated as the same moment.
pub(crate) const SAME_TIME: f64 = 0.01;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    ClipNotFound,
    GraphicNotFound,
    TrackNotFound,
    MarkerNotFound,
    TrackLocked,
    WrongTrackKind,
    NotVideo,
    OutsideClip,
    OutsideGraphic,
    KeyframeNotFound,
    DuringTransition,
    DuringSpeedRamp,
    TooShortForTransitions,
    InvalidValue,
    NotNormalSpeed,
    SyncedSegments,
    ZoomNotFound,
    ZoomsOverlap,
    HotspotNotFound,
    WindowNotFound,
    NoSoundOfItsOwn,
    NotLinked,
    SoundOfAnotherFile,
    TooFewClips,
    DifferentTracks,
    ClipBetween,
    EffectsDiffer,
    ClipsChanged,
    Transition(TransitionError),
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::ClipNotFound => "Clip not found",
            Self::GraphicNotFound => "Graphic not found",
            Self::TrackNotFound => "Track not found",
            Self::MarkerNotFound => "Marker not found",
            Self::TrackLocked => "This track is locked. Unlock it to make changes",
            Self::WrongTrackKind => "That can only move to a track of the same kind",
            Self::NotVideo => "This only works on video clips",
            Self::OutsideClip => "That time is not inside the clip",
            Self::OutsideGraphic => "The graphic is not shown at that time",
            Self::KeyframeNotFound => "Keyframe not found",
            Self::DuringTransition => "That time is inside a transition. Remove the transition first",
            Self::DuringSpeedRamp => "That time is inside a speed ramp. Remove the ramp first",
            Self::TooShortForTransitions => "The clip would be too short for its transitions",
            Self::InvalidValue => "That value is out of range",
            Self::NotNormalSpeed => "Reset the clip to normal speed and direction first",
            Self::ZoomNotFound => "Zoom not found",
            Self::ZoomsOverlap => "Two zooms cannot play at the same time",
            Self::HotspotNotFound => "Hotspot not found",
            Self::WindowNotFound => "That time range is no longer there",
            Self::NoSoundOfItsOwn => "This clip has no sound that can be moved",
            Self::NotLinked => "This sound was not taken out of a video clip that is still there",
            Self::SoundOfAnotherFile => "The sound is from another file than the clip now",
            Self::TooFewClips => "Choose two or more clips to join",
            Self::DifferentTracks => "Only clips on the same track can be joined",
            Self::ClipBetween => "There is another clip between them. Choose that one too",
            Self::EffectsDiffer => {
                "The clips have different effects that cannot be drawn into one file. Give them the same effects and the same place first"
            }
            Self::ClipsChanged => "The clips were changed in the meantime. Try again",
            Self::Transition(e) => return e.fmt(f),
            Self::SyncedSegments => {
                "This track has synced reaction segments. Remove silence from the whole track to keep them aligned"
            }
        })
    }
}

impl std::error::Error for EditError {}

impl From<TransitionError> for EditError {
    fn from(e: TransitionError) -> Self {
        Self::Transition(e)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Edge {
    Start,
    End,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpeedChange {
    pub speed: f64,
    /// Source seconds spent easing to and from `speed`.
    pub ramp_in: f64,
    pub ramp_out: f64,
    pub preserve_pitch: bool,
}

/// What moves when time is added or removed.
#[derive(Debug, Clone)]
pub(crate) enum Scope {
    All,
    Tracks(Vec<usize>),
}

impl Timeline {
    /// Adds an empty track below the others, behind them. Returns its id.
    pub fn add_track(&mut self, kind: TrackKind, name: &str) -> Id {
        let track = Track {
            id: new_id(),
            name: name.into(),
            kind,
            ..Track::default()
        };
        let id = track.id.clone();
        self.tracks.push(track);
        id
    }

    /// Puts a whole media file after the last clip on a track. `seconds` is the
    /// length of the file. Returns the new clip.
    pub fn append_clip(
        &mut self,
        track_id: &str,
        file: &str,
        seconds: f64,
    ) -> Result<Id, EditError> {
        let index = self.track_index(track_id)?;
        let track = &mut self.tracks[index];
        if track.locked {
            return Err(EditError::TrackLocked);
        }
        if track.kind == TrackKind::Graphics {
            return Err(EditError::WrongTrackKind);
        }
        if !seconds.is_finite() || seconds <= 0.0 {
            return Err(EditError::InvalidValue);
        }
        let clip = Clip {
            id: new_id(),
            file: file.into(),
            start: track.end(),
            media_duration: seconds,
            trim_end: seconds,
            ..Clip::default()
        };
        let id = clip.id.clone();
        track.clips.push(clip);
        Ok(id)
    }

    /// Cuts a clip or graphic in two. The picture and sound do not change.
    /// Returns the second half; the first half keeps the original id.
    pub fn split(&mut self, id: &str, time: f64) -> Result<Id, EditError> {
        if self.overlay(id).is_some() {
            return self.split_overlay(id, time);
        }
        let (track, clip) = self.editable(id)?;
        if !(time > clip.start + SAME_TIME && time < clip.end() - SAME_TIME) {
            return Err(EditError::OutsideClip);
        }
        check_cut(track, clip, time)?;
        Ok(self.split_unchecked(id, time))
    }

    /// Holds the frame at `time` for `duration` seconds, pushing back the rest
    /// of the track. Returns the clip that holds it.
    pub fn freeze_frame(&mut self, id: &str, time: f64, duration: f64) -> Result<Id, EditError> {
        if !duration.is_finite() || duration < MIN_FOOTAGE {
            return Err(EditError::InvalidValue);
        }
        let frame_rate = self.frame_rate;
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if !(time >= clip.start - SAME_TIME && time <= clip.end() + SAME_TIME) {
            return Err(EditError::OutsideClip);
        }
        check_cut(track, clip, time)?;
        // At the very end the frame to hold is the last one, not the one after it.
        let local = (time - clip.start)
            .min(clip.duration() - 1.0 / frame_rate)
            .max(0.0);
        let held = Clip {
            start: time,
            ..clip.held_at(local, frame_rate, duration)
        };
        let held_id = held.id.clone();
        let inside = time > clip.start + SAME_TIME && time < clip.end() - SAME_TIME;

        if inside {
            self.split_unchecked(id, time);
        }
        let track = self.find(id)?.0;
        self.slide_after(Scope::Tracks(vec![track]), time, duration, &[]);
        self.tracks[track].clips.push(held);
        Ok(held_id)
    }

    /// Drags one edge of a clip to `to`, as far as the footage allows. The rest
    /// of the clip stays where it is. Returns where the edge ended up.
    pub fn trim(&mut self, id: &str, edge: Edge, to: f64) -> Result<f64, EditError> {
        if !to.is_finite() {
            return Err(EditError::InvalidValue);
        }
        self.editable(id)?;
        let followers = self.followers(id);
        let clip = self.clip_mut(id).unwrap();
        let before = clip.edge(edge);
        clip.trim(edge, to);
        let after = clip.edge(edge);
        for follower in followers {
            let clip = self.clip_mut(&follower).unwrap();
            clip.trim(edge, clip.edge(edge) + after - before);
        }
        self.drop_broken_transitions();
        Ok(after)
    }

    /// Moves a clip, optionally to another track, and with `ripple` everything
    /// after it on its track. Returns where it ended up.
    pub fn move_clip(
        &mut self,
        id: &str,
        to: f64,
        to_track: Option<&str>,
        ripple: bool,
    ) -> Result<f64, EditError> {
        if !to.is_finite() {
            return Err(EditError::InvalidValue);
        }
        let (track, clip) = self.editable(id)?;
        let target = match to_track {
            Some(wanted) => {
                let target = self.track_index(wanted)?;
                if self.tracks[target].locked {
                    return Err(EditError::TrackLocked);
                }
                if self.tracks[target].kind != track.kind {
                    return Err(EditError::WrongTrackKind);
                }
                Some(target)
            }
            None => None,
        };

        let after = track.next_start(clip);
        let mut moving = vec![clip.id.clone()];
        if ripple {
            let later = |c: &&Clip| c.id != id && c.start >= after - SAME_TIME;
            moving.extend(track.clips.iter().filter(later).map(|c| c.id.clone()));
        }
        // Stop the whole group at zero so nothing in it loses its place.
        let mut earliest = f64::INFINITY;
        for moved in &moving {
            for member in self.followers(moved).iter().chain([moved]) {
                earliest = earliest.min(self.clip(member).unwrap().start);
            }
        }
        let shift = (to - clip.start).max(-earliest);
        self.shift_clips(&moving.into_iter().map(|id| (id, shift)).collect());

        let (from, index) = self.find(id)?;
        if let Some(target) = target.filter(|t| *t != from) {
            let clip = self.tracks[from].clips.remove(index);
            self.tracks[target].clips.push(clip);
        }
        self.drop_broken_transitions();
        Ok(self.clip(id).unwrap().start)
    }

    /// Moves several clips and graphics by the same amount, as far as all of them
    /// can go. Returns how far that was.
    pub fn move_together(&mut self, ids: &[Id], by: f64) -> Result<f64, EditError> {
        if !by.is_finite() {
            return Err(EditError::InvalidValue);
        }
        let mut earliest = f64::INFINITY;
        for id in ids {
            self.check_editable(id)?;
            for member in self.followers(id).iter().chain([id]) {
                let start = self.span_of(member).map_or(0.0, |(start, _)| start);
                earliest = earliest.min(start);
            }
        }
        let by = by.max(-earliest);
        // Locked sound moves with its video, and not twice.
        let leads = |id: &&Id| {
            let leader = self.clip(id).and_then(|c| c.leader());
            leader.is_none_or(|l| !ids.contains(l))
        };
        self.shift_clips(
            &ids.iter()
                .filter(leads)
                .map(|id| (id.clone(), by))
                .collect(),
        );
        let overlays = self.tracks.iter_mut().flat_map(|t| &mut t.overlays);
        for overlay in overlays.filter(|o| ids.contains(&o.id)) {
            (overlay.start, overlay.end) = (overlay.start + by, overlay.end + by);
        }
        self.drop_broken_transitions();
        Ok(by)
    }

    /// Changes playback speed and moves the rest of the track to fit. Zooms and
    /// timed effects stay on the same moment of footage.
    pub fn set_speed(&mut self, id: &str, change: SpeedChange) -> Result<(), EditError> {
        let SpeedChange {
            speed,
            ramp_in,
            ramp_out,
            ..
        } = change;
        let ramp_ok = |ramp: f64| ramp.is_finite() && ramp >= 0.0;
        if !(MIN_SPEED..=MAX_SPEED).contains(&speed) || !ramp_ok(ramp_in) || !ramp_ok(ramp_out) {
            return Err(EditError::InvalidValue);
        }
        let (track, clip) = self.editable(id)?;
        let after = track.next_start(clip);
        let old_duration = clip.duration();
        let mut changed = clip.clone();
        changed.set_speed(change);
        let new_duration = changed.duration();
        if track.transition_time(id) > new_duration - MIN_FOOTAGE && track.transition_time(id) > 0.0
        {
            return Err(EditError::TooShortForTransitions);
        }

        let retiming = Retiming {
            old: clip.speed_profile(),
            new: changed.speed_profile(),
        };
        let clip_start = clip.start;
        let mut group = self.followers(id);
        for follower in &group {
            let follower = self.clip_mut(follower).unwrap();
            follower.start = clip_start + retiming.apply(follower.start - clip_start);
            follower.set_speed(change);
        }
        *self.clip_mut(id).unwrap() = changed;
        group.push(id.into());
        let track = self.find(id)?.0;
        self.slide_after(
            Scope::Tracks(vec![track]),
            after,
            new_duration - old_duration,
            &group,
        );
        Ok(())
    }

    /// Shows `new` instead of `old`, in one clip or in all that can be changed.
    /// `seconds` is the length of the new file. Clips that played all of the old
    /// file play all of the new one, and what follows them moves along. Others
    /// keep their part, as far as the new file has it. Returns how many clips
    /// changed.
    pub fn swap_footage(
        &mut self,
        old: &str,
        new: &str,
        seconds: f64,
        only: Option<&str>,
    ) -> Result<usize, EditError> {
        // Videos that were made the same way differ by a frame or so.
        const SAME_LENGTH: f64 = 0.05;
        if !seconds.is_finite() || seconds < MIN_FOOTAGE {
            return Err(EditError::InvalidValue);
        }
        let mut wanted = vec![];
        if let Some(id) = only {
            self.editable(id)?;
            wanted = self.followers(id);
            wanted.push(id.into());
        }
        let tracks = self.tracks.iter().filter(|t| !t.locked);
        let clips = tracks.flat_map(|t| &t.clips).filter(|c| c.file == old);
        let mut ids: Vec<Id> = clips
            .filter(|c| only.is_none() || wanted.contains(&c.id))
            .map(|c| c.id.clone())
            .collect();
        // Those that lead come first, as they take the others along.
        ids.sort_by_key(|id| self.clip(id).is_some_and(|c| c.leader().is_some()));
        for id in &ids {
            let (track, index) = self.find(id)?;
            let clip = &self.tracks[track].clips[index];
            let after = self.tracks[track].next_start(clip);
            let follows = clip.leader().is_some_and(|l| ids.contains(l));
            let before = clip.duration();
            let clip = &mut self.tracks[track].clips[index];
            let was_whole = clip.freeze_at.is_none()
                && clip.trim_start <= SAME_LENGTH
                && clip.trim_end >= clip.media_duration - SAME_LENGTH;
            if let Some(at) = &mut clip.freeze_at {
                *at = at.min(seconds);
            } else if was_whole {
                (clip.trim_start, clip.trim_end) = (0.0, seconds);
            } else {
                let length = (clip.trim_end - clip.trim_start).min(seconds);
                clip.trim_end = clip.trim_end.min(seconds).max(length);
                clip.trim_start = clip.trim_end - length;
            }
            clip.file = new.into();
            clip.media_duration = seconds;
            let by = clip.duration() - before;
            if by.abs() > SAME_TIME && !follows {
                let scope = Scope::Tracks(vec![track]);
                self.slide_after(scope, after, by, std::slice::from_ref(id));
            }
        }
        self.drop_broken_transitions();
        Ok(ids.len())
    }

    /// Removes clips along with any audio locked to them, and graphics. Leaves
    /// gaps.
    pub fn delete(&mut self, ids: &[&str]) -> Result<(), EditError> {
        let mut doomed = HashSet::new();
        for id in ids {
            self.check_editable(id)?;
            doomed.extend(self.followers(id));
            doomed.insert(id.to_string());
        }
        for track in &mut self.tracks {
            track.clips.retain(|c| !doomed.contains(&c.id));
            track.overlays.retain(|o| !doomed.contains(&o.id));
        }
        self.drop_broken_transitions();
        Ok(())
    }

    /// Places a track's clips end to end in their current order, starting at
    /// `start` or where the first clip is. Transitions keep their length; any
    /// other overlap is removed.
    pub fn close_gaps(&mut self, track_id: &str, start: Option<f64>) -> Result<(), EditError> {
        let track = &self.tracks[self.track_index(track_id)?];
        if track.locked {
            return Err(EditError::TrackLocked);
        }
        if start.is_some_and(|s| !s.is_finite() || s < 0.0) {
            return Err(EditError::InvalidValue);
        }
        let mut clips: Vec<&Clip> = track.clips.iter().collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        let mut shifts = HashMap::new();
        let mut previous: Option<&Clip> = None;
        let mut cursor = start.or(clips.first().map(|c| c.start)).unwrap_or(0.0);
        for clip in clips {
            let joined = track
                .transitions
                .iter()
                .find(|t| previous.is_some_and(|p| p.id == t.from) && t.to == clip.id);
            cursor -= joined.map_or(0.0, |t| t.duration(track));
            shifts.insert(clip.id.clone(), cursor - clip.start);
            cursor += clip.duration();
            previous = Some(clip);
        }
        self.shift_clips(&shifts);
        self.drop_broken_transitions();
        Ok(())
    }
}

/// Shared machinery.
impl Timeline {
    pub fn clip(&self, id: &str) -> Option<&Clip> {
        self.tracks.iter().find_map(|t| t.clip(id))
    }

    pub(crate) fn clip_mut(&mut self, id: &str) -> Option<&mut Clip> {
        self.tracks
            .iter_mut()
            .flat_map(|t| &mut t.clips)
            .find(|c| c.id == id)
    }

    pub(crate) fn find(&self, id: &str) -> Result<(usize, usize), EditError> {
        let position = |t: &Track| t.clips.iter().position(|c| c.id == id);
        let found = self
            .tracks
            .iter()
            .enumerate()
            .find_map(|(i, t)| Some((i, position(t)?)));
        found.ok_or(EditError::ClipNotFound)
    }

    pub(crate) fn track_index(&self, id: &str) -> Result<usize, EditError> {
        self.tracks
            .iter()
            .position(|t| t.id == id)
            .ok_or(EditError::TrackNotFound)
    }

    pub(crate) fn editable(&self, id: &str) -> Result<(&Track, &Clip), EditError> {
        let (track, clip) = self.find(id)?;
        let track = &self.tracks[track];
        if track.locked {
            Err(EditError::TrackLocked)
        } else {
            Ok((track, &track.clips[clip]))
        }
    }

    /// Whether a clip or graphic is there and can be changed.
    pub(crate) fn check_editable(&self, id: &str) -> Result<(), EditError> {
        match self.track_of(id) {
            Some(track) if track.locked => Err(EditError::TrackLocked),
            Some(_) => Ok(()),
            None => Err(EditError::ClipNotFound),
        }
    }

    /// Clips locked to this one.
    pub(crate) fn followers(&self, id: &str) -> Vec<Id> {
        let clips = self.tracks.iter().flat_map(|t| &t.clips);
        clips
            .filter(|c| c.leader().is_some_and(|l| l == id))
            .map(|c| c.id.clone())
            .collect()
    }

    fn split_unchecked(&mut self, id: &str, time: f64) -> Id {
        let tail = self.split_one(id, time);
        for follower in self.followers(id) {
            let clip = self.clip(&follower).unwrap();
            let follows_tail = if clip.start >= time - SAME_TIME {
                follower
            } else if clip.end() > time + SAME_TIME {
                self.split_one(&follower, time)
            } else {
                continue;
            };
            self.clip_mut(&follows_tail).unwrap().linked_clip = Some(tail.clone());
        }
        tail
    }

    fn split_one(&mut self, id: &str, time: f64) -> Id {
        let (track, index) = self.find(id).expect("caller checked the clip exists");
        let track = &mut self.tracks[track];
        let clip = &track.clips[index];
        let at = time - clip.start;
        let head = clip.slice(0.0, at);
        let tail = Clip {
            id: new_id(),
            ..clip.slice(at, clip.duration())
        };
        let tail_id = tail.id.clone();
        track.clips[index] = head;
        track.clips.insert(index + 1, tail);
        for transition in track.transitions.iter_mut().filter(|t| t.from == id) {
            transition.from = tail_id.clone();
        }
        tail_id
    }

    /// Moves clips by the given amounts, and the clips locked to them.
    fn shift_clips(&mut self, shifts: &HashMap<Id, f64>) {
        for clip in self.tracks.iter_mut().flat_map(|t| &mut t.clips) {
            let by = shifts.get(&clip.id).or_else(|| shifts.get(clip.leader()?));
            clip.start = (clip.start + by.unwrap_or(&0.0)).max(0.0);
        }
    }

    /// Moves everything in `scope` that starts at or after `time`.
    pub(crate) fn slide_after(&mut self, scope: Scope, time: f64, by: f64, except: &[Id]) {
        self.remap(
            scope,
            |t| if t >= time - SAME_TIME { t + by } else { t },
            except,
        );
    }

    /// Moves items to where `map` sends their start time, keeping their length.
    /// Locked audio moves with its video, wherever it is.
    pub(crate) fn remap(&mut self, scope: Scope, map: impl Fn(f64) -> f64, except: &[Id]) {
        let in_scope = |track: usize| match &scope {
            Scope::All => true,
            Scope::Tracks(tracks) => tracks.contains(&track),
        };
        let ids: HashSet<&Id> = self
            .tracks
            .iter()
            .flat_map(|t| &t.clips)
            .map(|c| &c.id)
            .collect();
        let mut shifts = HashMap::new();
        for (_, track) in self.tracks.iter().enumerate().filter(|(i, _)| in_scope(*i)) {
            for clip in &track.clips {
                let follows = clip.leader().is_some_and(|l| ids.contains(l));
                if !follows && !except.contains(&clip.id) {
                    shifts.insert(clip.id.clone(), map(clip.start) - clip.start);
                }
            }
        }
        self.shift_clips(&shifts);

        for (_, track) in self
            .tracks
            .iter_mut()
            .enumerate()
            .filter(|(i, _)| in_scope(*i))
        {
            let overlays = track
                .overlays
                .iter_mut()
                .map(|o| (&mut o.start, &mut o.end));
            let windows = track
                .effect_windows
                .iter_mut()
                .map(|w| (&mut w.start, &mut w.end));
            for (start, end) in overlays.chain(windows) {
                let by = map(*start) - *start;
                *start += by;
                *end += by;
            }
        }
        if matches!(scope, Scope::All) {
            for marker in &mut self.markers {
                marker.time = map(marker.time);
            }
        }
        self.drop_broken_transitions();
    }

    /// Removes transitions whose clips are gone, no longer overlap one after the
    /// other, or would run into the next transition.
    pub(crate) fn drop_broken_transitions(&mut self) {
        for track in &mut self.tracks {
            let transitions = std::mem::take(&mut track.transitions);
            let spans: Vec<_> = transitions.iter().map(|t| t.valid_span(track)).collect();
            let runs_on = |i: usize, (_, end): (f64, f64)| {
                let next = transitions.iter().position(|t| t.from == transitions[i].to);
                next.and_then(|n| spans[n])
                    .is_some_and(|(start, _)| end > start + ROUNDING)
            };
            let kept = transitions
                .iter()
                .enumerate()
                .filter(|(i, _)| spans[*i].is_some_and(|s| !runs_on(*i, s)));
            track.transitions = kept.map(|(_, t)| t.clone()).collect();
        }
    }
}

/// Whether a clip can be cut at a timeline position.
fn check_cut(track: &Track, clip: &Clip, time: f64) -> Result<(), EditError> {
    for transition in &track.transitions {
        let Some((start, end)) = transition.span(track) else {
            continue;
        };
        let end = if transition.to == clip.id {
            end - ROUNDING
        } else if transition.from == clip.id {
            f64::INFINITY
        } else {
            continue;
        };
        if time >= start - SAME_TIME && time < end {
            return Err(EditError::DuringTransition);
        }
    }
    let local = time - clip.start;
    let (steady_start, steady_end) = clip.speed_profile().steady_span();
    let at_an_end = local <= SAME_TIME || local >= clip.duration() - SAME_TIME;
    if !at_an_end && (local < steady_start - ROUNDING || local > steady_end + ROUNDING) {
        return Err(EditError::DuringSpeedRamp);
    }
    Ok(())
}

impl Track {
    /// Where whatever comes after `clip` begins. Earlier than the clip's end if
    /// a transition overlaps them.
    pub(crate) fn next_start(&self, clip: &Clip) -> f64 {
        let next = self
            .transitions
            .iter()
            .find(|t| t.from == clip.id)
            .and_then(|t| t.span(self));
        next.map_or(clip.end(), |(start, _)| start)
    }

    /// Total time a clip spends in transitions.
    fn transition_time(&self, id: &str) -> f64 {
        self.transitions
            .iter()
            .filter(|t| t.from == id || t.to == id)
            .map(|t| t.duration(self))
            .sum()
    }
}

/// Moves a time inside a clip to the same moment of footage at a new speed.
struct Retiming {
    old: SpeedProfile,
    new: SpeedProfile,
}

impl Retiming {
    fn apply(&self, t: f64) -> f64 {
        let old_end = self.old.output_duration();
        if t < 0.0 {
            t
        } else if t > old_end {
            self.new.output_duration() + t - old_end
        } else {
            self.new.to_output(self.old.to_source(t))
        }
    }
}

impl Clip {
    fn edge(&self, edge: Edge) -> f64 {
        match edge {
            Edge::Start => self.start,
            Edge::End => self.end(),
        }
    }

    /// The part between two positions inside the clip, looking and sounding
    /// exactly as it did. Every operation that cuts a clip goes through here.
    /// The exception is a reversed clip's own sound: it plays forwards, so each
    /// part plays the sound of the footage it shows.
    pub(crate) fn slice(&self, from: f64, to: f64) -> Clip {
        let profile = self.speed_profile();
        let (first, last) = (profile.to_source(from), profile.to_source(to));
        let (trim_start, trim_end) = if self.reverse {
            (self.trim_end - last, self.trim_end - first)
        } else {
            (self.trim_start + first, self.trim_start + last)
        };
        let (ramp_in, ramp_out) = profile.ramps();
        let at_start = |value: f64| if from <= SAME_TIME { value } else { 0.0 };
        let at_end = |value: f64| {
            if to >= profile.output_duration() - SAME_TIME {
                value
            } else {
                0.0
            }
        };
        let mut piece = Clip {
            start: self.start + from,
            trim_start,
            trim_end,
            speed_ramp_in: at_start(ramp_in),
            speed_ramp_out: at_end(ramp_out),
            fade_in: at_start(self.fade_in),
            fade_out: at_end(self.fade_out),
            ..self.clone()
        };
        piece.retime(|t| t - from);
        piece.zooms.retain(|z| z.end > 0.0 && z.start < to - from);
        piece
    }

    /// Adjusts everything timed from the clip's start. Windows that fall outside
    /// the clip are kept on purpose: an effect without any is always on.
    fn retime(&mut self, map: impl Fn(f64) -> f64) {
        for zoom in &mut self.zooms {
            (zoom.start, zoom.end) = (map(zoom.start), map(zoom.end));
        }
        for window in &mut self.effect_windows {
            (window.start, window.end) = (map(window.start), map(window.end));
        }
    }

    pub(crate) fn set_speed(&mut self, change: SpeedChange) {
        let old = self.speed_profile();
        self.speed = change.speed;
        self.speed_ramp_in = change.ramp_in;
        self.speed_ramp_out = change.ramp_out;
        self.preserve_pitch = change.preserve_pitch;
        let new = self.speed_profile();
        self.retime(|t| Retiming { old, new }.apply(t));
    }

    fn trim(&mut self, edge: Edge, to: f64) {
        let duration = match edge {
            Edge::Start => self.end() - to.max(0.0),
            Edge::End => to - self.start,
        };
        let current = self.trim_end - self.trim_start;
        // Dragging the start of a reversed clip uncovers the end of the file.
        let at_file_start = (edge == Edge::Start) != self.reverse;
        let available = if self.freeze_at.is_some() {
            f64::INFINITY
        } else if at_file_start {
            self.trim_end
        } else {
            (self.media_duration - self.trim_start).max(current)
        };
        let footage = self
            .footage_for(duration)
            .max(MIN_FOOTAGE.min(current))
            .min(available);
        let before = self.duration();
        if at_file_start && self.freeze_at.is_none() {
            self.trim_start = self.trim_end - footage;
        } else {
            self.trim_end = self.trim_start + footage;
        }
        if edge == Edge::Start {
            let by = before - self.duration();
            self.start = (self.start + by).max(0.0);
            self.retime(|t| t - by);
        }
    }

    /// How much source footage fills `duration` on the timeline at this speed.
    fn footage_for(&self, duration: f64) -> f64 {
        let ramps = self.speed_ramp_in + self.speed_ramp_out;
        let ramps_only =
            SpeedProfile::new(ramps, self.speed, self.speed_ramp_in, self.speed_ramp_out);
        let ramps_duration = ramps_only.output_duration();
        if duration >= ramps_duration {
            ramps + (duration - ramps_duration) * self.speed
        } else {
            // Both ramps shrink together when they no longer fit.
            ramps * (duration / ramps_duration).max(0.0)
        }
    }

    /// A still of the frame `local` seconds in, with its zoom and effects.
    pub(crate) fn held_at(&self, local: f64, frame_rate: f64, duration: f64) -> Clip {
        let prepared: Vec<_> = self
            .all_zooms()
            .iter()
            .map(|z| PreparedZoom::new(z, self))
            .collect();
        let view = view_at(&prepared, local);
        let zoom = Zoom {
            start: -ALWAYS,
            end: ALWAYS,
            ramp_in: 0.0,
            ramp_out: 0.0,
            x: view.x,
            y: view.y,
            scale: view.scale,
            easing: Default::default(),
            track: None,
        };
        // No window means always on and an empty one means off, however long the
        // still becomes. An effect caught partway through a ramp is held fully on.
        let off = |kind: &&EffectKind| effect_strength(&self.effect_windows, **kind, local) <= 0.0;
        let windows = EffectKind::ALL.iter().filter(off).map(|kind| EffectWindow {
            effect: *kind,
            start: 0.0,
            end: 0.0,
            ramp_in: 0.0,
            ramp_out: 0.0,
            easing: Default::default(),
        });
        Clip {
            id: new_id(),
            freeze_at: Some(self.frame_time(local, frame_rate)),
            media_duration: 0.0,
            trim_start: 0.0,
            trim_end: duration,
            speed: 1.0,
            speed_ramp_in: 0.0,
            speed_ramp_out: 0.0,
            reverse: false,
            fade_in: 0.0,
            fade_out: 0.0,
            audio_muted: true,
            linked_clip: None,
            locked: false,
            zooms: if view.scale > 1.0 { vec![zoom] } else { vec![] },
            hotspots: vec![],
            sharp: vec![],
            effect_windows: windows.collect(),
            ..self.clone()
        }
    }
}

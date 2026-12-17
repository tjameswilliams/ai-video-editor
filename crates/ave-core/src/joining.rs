//! Making one clip out of several. Parts of the same shot become one again;
//! anything else has to be drawn into a new file first.

use std::collections::HashMap;

use crate::edit::{EditError, SAME_TIME};
use crate::effects::{EffectKind, Effects};
use crate::model::{Clip, Id, Placement, Timeline, Track, TrackKind};

/// Pictures are the same shape if their proportions differ by less than this.
const SAME_SHAPE: f64 = 0.005;
/// Times within a clip that differ by less are the same.
const CLOSE: f64 = 0.005;

/// What takes the place of several clips.
#[derive(Debug, Clone, PartialEq)]
pub struct Joined {
    /// The clip that stays. It has no file yet if there is a film.
    pub clip: Clip,
    /// What to draw into a new file for it, from the start to the end. Nothing
    /// if one of the files has all of it.
    pub film: Option<Timeline>,
    /// Everything it was made from, to see whether it still is the same.
    of: Vec<Clip>,
}

impl Timeline {
    /// How to make one clip out of several that follow each other on a track.
    /// Gaps between them close. `shape` tells the size of a clip's picture,
    /// before it is turned.
    pub fn joined(
        &self,
        ids: &[Id],
        shape: impl Fn(&Clip) -> (u32, u32),
    ) -> Result<Joined, EditError> {
        let track = self.joinable(ids)?;
        let mut clips: Vec<&Clip> = track.clips.iter().filter(|c| ids.contains(&c.id)).collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        let (first, last) = (clips[0], clips[clips.len() - 1]);
        let is_between = |c: &&Clip| {
            !ids.contains(&c.id)
                && c.start >= first.start - SAME_TIME
                && c.start < last.end() - SAME_TIME
                && c.start < last.start
        };
        if track.clips.iter().any(|c| is_between(&c)) {
            return Err(EditError::ClipBetween);
        }
        let of: Vec<Clip> = clips.iter().map(|c| (*c).clone()).collect();
        // Without its gaps, it would not reach the next clip any more.
        let moves = shifts(&of, track)[&last.id].abs() > SAME_TIME;
        if moves && track.transitions.iter().any(|t| t.from == last.id) {
            return Err(EditError::DuringTransition);
        }
        let has = |id: &Id| ids.contains(id);
        let inside = track.transitions.iter();
        let inside = inside.filter(|t| has(&t.from) && has(&t.to)).cloned();
        let transitions: Vec<_> = inside.collect();
        if transitions.is_empty()
            && let Some(clip) = one_shot(&of)
        {
            return Ok(Joined {
                clip,
                film: None,
                of,
            });
        }

        let mut film = Timeline {
            frame_rate: self.frame_rate,
            width: self.width,
            height: self.height,
            tracks: vec![Track {
                id: "film".into(),
                clips: of.clone(),
                transitions,
                ..Track::default()
            }],
            ..Timeline::default()
        };
        film.close_gaps("film", Some(0.0))?;
        let mut clip = Clip {
            id: first.id.clone(),
            start: first.start,
            fade_in: first.fade_in,
            fade_out: last.fade_out,
            audio_muted: of.iter().all(|c| c.audio_muted || c.freeze_at.is_some()),
            locked: of.iter().all(|c| c.locked),
            trim_end: film.duration(),
            media_duration: film.duration(),
            ..Clip::default()
        };
        let shapes: Vec<(u32, u32)> = clips.iter().map(|c| turned(c, shape(c))).collect();
        let parts = &mut film.tracks[0].clips;
        for part in parts.iter_mut() {
            (part.linked_clip, part.locked) = (None, false);
            // These stay on the clip, where they can let other tracks through.
            part.fade_in *= f64::from(part.id != first.id);
            part.fade_out *= f64::from(part.id != last.id);
        }
        let looks_alike = |c: &Clip| {
            c.placement == first.placement
                && c.effects == first.effects
                && c.effect_windows.is_empty()
        };
        let proportions = |(w, h): (u32, u32)| f64::from(w) / f64::from(h);
        let is_same_shape =
            |s: &(u32, u32)| (proportions(*s) / proportions(shapes[0]) - 1.0).abs() < SAME_SHAPE;
        if of.iter().all(looks_alike) && shapes.iter().all(is_same_shape) {
            // How it looks and where it is can still be changed afterwards.
            let largest = shapes
                .iter()
                .max_by_key(|(w, h)| u64::from(*w) * u64::from(*h));
            let (width, height) = largest.copied().unwrap_or(shapes[0]);
            (film.width, film.height) = (even(width), even(height));
            clip.placement = first.placement;
            clip.effects = first.effects.clone();
            for part in parts {
                (part.placement, part.effects) = (Placement::FULL, Effects::default());
            }
        } else {
            // A file cannot be see-through, and what comes from the track would
            // be applied on top of what is drawn into it.
            let on = |effects: &Effects, kind: EffectKind| effects.is_enabled(kind);
            let is_lost = |kind: EffectKind| {
                let any = of.iter().any(|c| on(&c.effects, kind));
                any && (kind == EffectKind::ChromaKey || on(&track.effects, kind))
            };
            if EffectKind::ALL.iter().any(|kind| is_lost(*kind)) {
                return Err(EditError::EffectsDiffer);
            }
        }
        Ok(Joined {
            clip,
            film: Some(film),
            of,
        })
    }

    /// Puts a joined clip in the place of those it was made from. `file` is the
    /// one that its film was drawn into, with its length.
    pub fn join(&mut self, joined: &Joined, file: Option<(&str, f64)>) -> Result<Id, EditError> {
        let is_same = |before: &Clip| self.clip(&before.id) == Some(before);
        if !joined.of.iter().all(is_same) {
            return Err(EditError::ClipsChanged);
        }
        let ids: Vec<Id> = joined.of.iter().map(|c| c.id.clone()).collect();
        self.joinable(&ids)?;
        let index = self.find(&ids[0])?.0;
        let mut clip = joined.clip.clone();
        if let Some((file, seconds)) = file {
            // Files end with a whole frame, which can be a little early. The last
            // one is held then, so that what follows stays where it is.
            clip.file = file.into();
            clip.media_duration = seconds.max(clip.trim_end);
        }
        let shifts = shifts(&joined.of, &self.tracks[index]);
        for sound in self.tracks.iter_mut().flat_map(|t| &mut t.clips) {
            let Some(video) = sound.linked_clip.as_ref().filter(|l| ids.contains(l)) else {
                continue;
            };
            if sound.locked {
                sound.start = (sound.start + shifts[video]).max(0.0);
            }
            sound.linked_clip = Some(clip.id.clone());
        }
        let track = &mut self.tracks[index];
        track
            .transitions
            .retain(|t| !(ids.contains(&t.from) && ids.contains(&t.to)));
        for transition in &mut track.transitions {
            if ids.contains(&transition.from) {
                transition.from = clip.id.clone();
            }
        }
        let id = clip.id.clone();
        track.clips.retain(|c| !ids.contains(&c.id));
        track.clips.push(clip);
        self.drop_broken_transitions();
        Ok(id)
    }

    /// The track of clips that can be joined.
    fn joinable(&self, ids: &[Id]) -> Result<&Track, EditError> {
        let Some(first) = ids.first() else {
            return Err(EditError::TooFewClips);
        };
        let (track, _) = self.editable(first)?;
        if ids.iter().any(|id| self.clip(id).is_none()) {
            return Err(EditError::ClipNotFound);
        }
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if ids.iter().any(|id| track.clip(id).is_none()) {
            return Err(EditError::DifferentTracks);
        }
        if ids.len() < 2 {
            return Err(EditError::TooFewClips);
        }
        Ok(track)
    }
}

/// How far each of the clips moves when the gaps between them close.
fn shifts(clips: &[Clip], track: &Track) -> HashMap<Id, f64> {
    let mut cursor = clips.first().map_or(0.0, |c| c.start);
    let mut shifts = HashMap::new();
    let mut before: Option<&Clip> = None;
    for clip in clips {
        let mut joins = track.transitions.iter();
        let join = joins.find(|t| before.is_some_and(|b| b.id == t.from) && t.to == clip.id);
        cursor -= join.map_or(0.0, |t| t.duration(track));
        shifts.insert(clip.id.clone(), cursor - clip.start);
        cursor += clip.duration();
        before = Some(clip);
    }
    shifts
}

fn even(side: u32) -> u32 {
    (side / 2).max(1) * 2
}

fn turned(clip: &Clip, (width, height): (u32, u32)) -> (u32, u32) {
    match clip.rotation.is_sideways() {
        true => (height, width),
        false => (width, height),
    }
}

/// One clip that plays what all of these play one after the other, if their
/// file has it in one piece. Cutting it again would give the same clips.
fn one_shot(parts: &[Clip]) -> Option<Clip> {
    let (first, last) = (parts.first()?, parts.last()?);
    let mut whole = first.clone();
    if whole.reverse {
        whole.trim_start = last.trim_start;
    } else {
        whole.trim_end = last.trim_end;
    }
    whole.fade_out = last.fade_out;
    whole.speed_ramp_out = last.speed_ramp_out;
    if whole.trim_end <= whole.trim_start {
        return None;
    }
    let mut from = first.duration();
    for part in &parts[1..] {
        for zoom in &part.zooms {
            let mut zoom = zoom.clone();
            (zoom.start, zoom.end) = (zoom.start + from, zoom.end + from);
            // One that plays across the cut is in both.
            let is_known = |z: &crate::zoom::Zoom| {
                (z.start - zoom.start).abs() < CLOSE && (z.end - zoom.end).abs() < CLOSE
            };
            if !whole.zooms.iter().any(is_known) {
                whole.zooms.push(zoom);
            }
        }
        for spot in &part.hotspots {
            if !whole.hotspots.contains(spot) {
                whole.hotspots.push(spot.clone());
            }
        }
        for copy in &part.sharp {
            if !whole.sharp.contains(copy) {
                whole.sharp.push(copy.clone());
            }
        }
        from += part.duration();
    }
    whole.zooms.sort_by(|a, b| a.start.total_cmp(&b.start));
    whole.hotspots.sort_by(|a, b| a.time.total_cmp(&b.time));
    let overlap = whole
        .zooms
        .windows(2)
        .any(|z| z[0].end > z[1].start + CLOSE);
    if overlap {
        return None;
    }
    let mut from = 0.0;
    for part in parts {
        let to = from + part.duration();
        if !plays_alike(&whole.slice(from, to), part) {
            return None;
        }
        from = to;
    }
    Some(whole)
}

/// Whether two clips look and sound the same, wherever they are.
fn plays_alike(a: &Clip, b: &Clip) -> bool {
    let is_near = |a: f64, b: f64| (a - b).abs() < CLOSE;
    let times = |c: &Clip| {
        let zooms = c.zooms.iter().flat_map(|z| [z.start, z.end]);
        let windows = c.effect_windows.iter().flat_map(|w| [w.start, w.end]);
        let own = [
            c.trim_start,
            c.trim_end,
            c.fade_in,
            c.fade_out,
            c.speed_ramp_in,
            c.speed_ramp_out,
        ];
        own.into_iter()
            .chain(zooms)
            .chain(windows)
            .collect::<Vec<f64>>()
    };
    let (of_a, of_b) = (times(a), times(b));
    let is_same_time =
        of_a.len() == of_b.len() && of_a.iter().zip(&of_b).all(|(a, b)| is_near(*a, *b));
    // With the times out of the way, everything else has to be equal.
    let timeless = |c: &Clip| {
        let mut c = c.clone();
        (c.id, c.linked_clip, c.locked) = (Id::new(), None, false);
        (c.start, c.trim_start, c.trim_end) = (0.0, 0.0, 0.0);
        (c.fade_in, c.fade_out) = (0.0, 0.0);
        (c.speed_ramp_in, c.speed_ramp_out) = (0.0, 0.0);
        for zoom in &mut c.zooms {
            (zoom.start, zoom.end) = (0.0, 0.0);
        }
        for window in &mut c.effect_windows {
            (window.start, window.end) = (0.0, 0.0);
        }
        // Those of the other parts play nothing here.
        let (from, to) = (a.trim_start - CLOSE, a.trim_end + CLOSE);
        c.hotspots.retain(|h| (from..=to).contains(&h.time));
        c.sharp.clear();
        c
    };
    is_same_time && timeless(a) == timeless(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::easing::Easing;
    use crate::edit::{Edge, SpeedChange};
    use crate::model::TransitionKind;
    use crate::settings::ClipSetting;
    use crate::zoom::Zoom;

    const WIDE: fn(&Clip) -> (u32, u32) = |_| (1920, 1080);

    fn timeline(files: &[&str]) -> (Timeline, Id, Vec<Id>) {
        let mut timeline = Timeline::default();
        let track = timeline.add_track(TrackKind::Video, "V");
        let add = |f: &&str| timeline.append_clip(&track, f, 10.0).unwrap();
        let clips = files.iter().map(add).collect();
        (timeline, track, clips)
    }

    #[test]
    fn joining_undoes_a_split() {
        let (mut t, _, ids) = timeline(&["a.mp4"]);
        let a = &ids[0];
        t.set_clip(a, ClipSetting::FadeIn(0.5)).unwrap();
        t.set_clip(a, ClipSetting::FadeOut(0.7)).unwrap();
        let change = SpeedChange {
            speed: 2.0,
            ramp_in: 1.0,
            ramp_out: 0.0,
            preserve_pitch: true,
        };
        t.set_speed(a, change).unwrap();
        let clip = t.clip(a).unwrap().clone();
        // One zoom across the cut.
        t.add_zoom(a, Zoom::around(2.0, &clip)).unwrap();
        t.extract_audio(a, "sound").unwrap();
        for reverse in [false, true] {
            t.set_clip(a, ClipSetting::Reverse(reverse)).unwrap();
            let before = t.clone();
            let b = t.split(a, 2.2).unwrap();
            let c = t.split(&b, 4.0).unwrap();
            let joined = t.joined(&[c, a.clone(), b], WIDE).unwrap();
            assert_eq!(joined.film, None);
            t.join(&joined, None).unwrap();
            let (now, was) = (t.clip(a).unwrap(), before.clip(a).unwrap());
            assert!(plays_alike(now, was), "{now:?}\n{was:?}");
            // The sound is in three parts still, all locked to the one clip.
            let sounds = t.tracks[1].clips.iter();
            assert!(sounds.clone().all(|s| s.leader() == Some(a)));
            assert_eq!(sounds.count(), 3);
            t = before;
        }
    }

    #[test]
    fn what_is_not_one_shot_becomes_a_film() {
        let (mut t, track, ids) = timeline(&["a.mp4", "b.mp4", "c.mp4"]);
        t.set_transition(
            &ids[0],
            &ids[1],
            TransitionKind::Crossfade,
            Easing::default(),
            1.0,
        )
        .unwrap();
        t.move_clip(&ids[2], 25.0, None, false).unwrap();
        let place = Placement {
            x: 80.0,
            ..Placement::FULL.scaled(30.0)
        };
        for id in &ids {
            t.set_clip(id, ClipSetting::Placement(place)).unwrap();
        }
        t.set_clip(&ids[0], ClipSetting::FadeIn(0.5)).unwrap();
        let sound = t.extract_audio(&ids[2], "sound").unwrap();
        let joined = t.joined(&ids, WIDE).unwrap();
        let film = joined.film.clone().unwrap();
        assert_eq!((film.width, film.height), (1920, 1080));
        // The transition stays in the film, the gap does not.
        assert_eq!(film.duration(), 29.0);
        assert_eq!(film.tracks[0].transitions.len(), 1);
        let parts = &film.tracks[0].clips;
        assert!(parts.iter().all(|c| c.placement == Placement::FULL));
        assert_eq!(parts[0].fade_in, 0.0);
        assert_eq!((joined.clip.placement, joined.clip.fade_in), (place, 0.5));
        assert!(!joined.clip.audio_muted);

        let id = t.join(&joined, Some(("film.mp4", 29.1))).unwrap();
        let clip = t.clip(&id).unwrap();
        assert_eq!((clip.start, clip.end()), (0.0, 29.0));
        assert_eq!(t.tracks[0].clips.len(), 1);
        assert!(t.tracks[0].transitions.is_empty());
        let sound = t.clip(&sound).unwrap();
        assert_eq!((sound.start, sound.leader()), (19.0, Some(&id)));
        assert_eq!(t.tracks[0].id, track);
        // Its sound is that of another file now.
        assert!(t.restore_audio(&id).is_err());
    }

    #[test]
    fn clips_that_look_different_are_drawn_as_they_are_seen() {
        let (mut t, track, ids) = timeline(&["a.mp4", "b.mp4"]);
        let place = ClipSetting::Placement(Placement::FULL.scaled(50.0));
        t.set_clip(&ids[0], place).unwrap();
        let joined = t.joined(&ids, |_| (1000, 1000)).unwrap();
        let film = joined.film.unwrap();
        assert_eq!((film.width, film.height), (t.width, t.height));
        assert_eq!(film.tracks[0].clips[0].placement.width, 50.0);
        assert_eq!(joined.clip.placement, Placement::FULL);

        let key = |t: &mut Timeline, id: &str| {
            let owner = crate::effects::EffectOwner::Clip(id.into());
            t.set_effects(&owner, |e| e.switch(EffectKind::ChromaKey, true))
                .unwrap();
        };
        key(&mut t, &ids[0]);
        assert_eq!(t.joined(&ids, WIDE), Err(EditError::EffectsDiffer));
        // If all have it, it can stay outside of the film.
        t.set_clip(&ids[0], ClipSetting::Placement(Placement::FULL))
            .unwrap();
        key(&mut t, &ids[1]);
        let joined = t.joined(&ids, WIDE).unwrap();
        assert!(joined.clip.effects.is_enabled(EffectKind::ChromaKey));
        _ = track;
    }

    #[test]
    fn only_neighbors_on_a_track_can_be_joined() {
        let (mut t, track, ids) = timeline(&["a.mp4", "a.mp4", "a.mp4"]);
        let join = |t: &Timeline, ids: &[&Id]| {
            let ids: Vec<Id> = ids.iter().map(|id| (*id).clone()).collect();
            t.joined(&ids, WIDE).map(drop)
        };
        assert_eq!(join(&t, &[&ids[0]]), Err(EditError::TooFewClips));
        assert_eq!(join(&t, &[]), Err(EditError::TooFewClips));
        assert_eq!(join(&t, &[&ids[0], &ids[2]]), Err(EditError::ClipBetween));
        let other = t.add_track(TrackKind::Video, "W");
        let d = t.append_clip(&other, "d.mp4", 3.0).unwrap();
        assert_eq!(join(&t, &[&ids[0], &d]), Err(EditError::DifferentTracks));

        // A film takes a while, and people go on meanwhile.
        let joined = t.joined(&ids[..2], WIDE).unwrap();
        t.trim(&ids[0], Edge::End, 5.0).unwrap();
        let late = t.join(&joined, Some(("f.mp4", 20.0)));
        assert_eq!(late, Err(EditError::ClipsChanged));
        t.set_track(&track, crate::tracks::TrackSetting::Locked(true))
            .unwrap();
        assert_eq!(join(&t, &[&ids[0], &ids[1]]), Err(EditError::TrackLocked));
    }
}

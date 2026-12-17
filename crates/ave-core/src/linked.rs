//! Sound that was taken out of a video clip, to be edited by itself.

use crate::edit::{EditError, SAME_TIME};
use crate::model::{Clip, Id, Timeline, Track, TrackKind, new_id};

impl Timeline {
    /// Gives the sound of a video clip a clip of its own. It plays the same file,
    /// on a sound track, and is locked to the video clip, which falls silent.
    /// `name` is for a track that is made for it. Returns the new clip.
    pub fn extract_audio(&mut self, id: &str, name: &str) -> Result<Id, EditError> {
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if clip.audio_muted || clip.freeze_at.is_some() {
            return Err(EditError::NoSoundOfItsOwn);
        }
        let sound = Clip {
            id: new_id(),
            file: clip.file.clone(),
            start: clip.start,
            media_duration: clip.media_duration,
            trim_start: clip.trim_start,
            trim_end: clip.trim_end,
            speed: clip.speed,
            speed_ramp_in: clip.speed_ramp_in,
            speed_ramp_out: clip.speed_ramp_out,
            preserve_pitch: clip.preserve_pitch,
            reverse: clip.reverse,
            volume: clip.volume,
            fade_in: clip.fade_in,
            fade_out: clip.fade_out,
            linked_clip: Some(id.into()),
            locked: true,
            ..Clip::default()
        };
        // It goes next to the sound of the other clips on the track, if it is as
        // loud there and nothing is in the way.
        let is_from_here = |c: &Clip| c.linked_clip.as_ref().is_some_and(|l| track.has(l));
        let sounds_alike = |t: &Track| {
            (t.volume, t.muted, t.solo, t.visible)
                == (track.volume, track.muted, track.solo, track.visible)
        };
        let is_free = |t: &Track| {
            let meets =
                |c: &Clip| c.start < sound.end() - SAME_TIME && c.end() > sound.start + SAME_TIME;
            !t.clips.iter().any(meets)
        };
        let fits = |t: &Track| {
            let is_sound = t.kind == TrackKind::Audio && !t.locked;
            is_sound && t.clips.iter().any(is_from_here) && sounds_alike(t) && is_free(t)
        };
        let home = self.tracks.iter().position(fits);
        let (volume, muted) = (track.volume, track.muted);
        let (solo, visible) = (track.solo, track.visible);
        let home = home.unwrap_or_else(|| {
            self.add_track(TrackKind::Audio, name);
            let home = self.tracks.len() - 1;
            let track = &mut self.tracks[home];
            (track.volume, track.muted) = (volume, muted);
            (track.solo, track.visible) = (solo, visible);
            home
        });
        let sound_id = sound.id.clone();
        self.tracks[home].clips.push(sound);
        self.clip_mut(id).expect("just found").audio_muted = true;
        Ok(sound_id)
    }

    /// Undoes [`Timeline::extract_audio`] at any later time: the video clip is
    /// heard again, and the clips with its sound are gone.
    pub fn restore_audio(&mut self, id: &str) -> Result<(), EditError> {
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if !clip.audio_muted || clip.freeze_at.is_some() {
            return Err(EditError::NoSoundOfItsOwn);
        }
        let mut sounds = vec![];
        for track in &self.tracks {
            for sound in track.clips.iter().filter(|c| c.is_linked_to(id)) {
                if track.locked {
                    return Err(EditError::TrackLocked);
                }
                if sound.file != clip.file {
                    return Err(EditError::SoundOfAnotherFile);
                }
                sounds.push(sound);
            }
        }
        // How loud it was made is not lost.
        let volume = match sounds.as_slice() {
            [only] => only.volume,
            _ => clip.volume,
        };
        self.tracks.retain_mut(|track| {
            let before = track.clips.len();
            track.clips.retain(|c| !c.is_linked_to(id));
            // Nobody needs the track that was made for it.
            track.clips.len() == before || !track.clips.is_empty()
        });
        let clip = self.clip_mut(id).expect("just found");
        (clip.audio_muted, clip.volume) = (false, volume);
        Ok(())
    }

    /// Whether sound that was taken out of a video clip follows edits to it.
    pub fn set_clip_lock(&mut self, id: &str, locked: bool) -> Result<(), EditError> {
        let (_, clip) = self.editable(id)?;
        let video = clip.linked_clip.as_ref().and_then(|l| self.clip(l));
        if video.is_none() {
            return Err(EditError::NotLinked);
        }
        self.clip_mut(id).expect("just found").locked = locked;
        Ok(())
    }
}

impl Track {
    fn has(&self, clip: &str) -> bool {
        self.clip(clip).is_some()
    }
}

impl Clip {
    /// Whether this is sound of that clip, locked to it or not.
    pub fn is_linked_to(&self, id: &str) -> bool {
        self.linked_clip.as_deref() == Some(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edit::{Edge, SpeedChange};
    use crate::tracks::TrackSetting;

    /// Two clips of five seconds, one after the other.
    fn timeline() -> (Timeline, Id, Id, Id) {
        let mut timeline = Timeline::default();
        let track = timeline.add_track(TrackKind::Video, "V");
        let a = timeline.append_clip(&track, "a.mp4", 5.0).unwrap();
        let b = timeline.append_clip(&track, "b.mp4", 5.0).unwrap();
        (timeline, track, a, b)
    }

    #[test]
    fn sound_gets_a_clip_of_its_own() {
        let (mut t, track, a, b) = timeline();
        t.set_track(&track, TrackSetting::Volume(0.5)).unwrap();
        let clip = t.clip_mut(&a).unwrap();
        (clip.volume, clip.fade_in, clip.trim_start) = (1.5, 0.7, 1.0);
        let sound = t.extract_audio(&a, "a (audio)").unwrap();
        let clip = t.clip(&sound).unwrap().clone();
        let video = t.clip(&a).unwrap();
        assert!(video.audio_muted && !clip.audio_muted);
        assert_eq!(clip.leader(), Some(&a));
        assert_eq!((clip.start, clip.end()), (video.start, video.end()));
        assert_eq!(
            (clip.volume, clip.fade_in, clip.trim_start),
            (1.5, 0.7, 1.0)
        );
        let home = t.track_of(&sound).unwrap();
        assert_eq!((home.name.as_str(), home.volume), ("a (audio)", 0.5));
        assert_eq!(
            t.extract_audio(&a, "again"),
            Err(EditError::NoSoundOfItsOwn)
        );
        assert_eq!(t.extract_audio(&sound, "again"), Err(EditError::NotVideo));

        // The next one goes beside it, but not on top of something.
        t.extract_audio(&b, "b (audio)").unwrap();
        assert_eq!(t.tracks.len(), 2);
        t.restore_audio(&b).unwrap();
        t.move_clip(&b, 2.0, None, false).unwrap();
        t.extract_audio(&b, "b (audio)").unwrap();
        assert_eq!(t.tracks.len(), 3);
    }

    #[test]
    fn locked_sound_follows_and_unlocked_sound_stays() {
        let (mut t, _, a, _) = timeline();
        let sound = t.extract_audio(&a, "").unwrap();
        t.trim(&a, Edge::End, 4.0).unwrap();
        assert_eq!(t.clip(&sound).unwrap().end(), 4.0);
        t.set_clip_lock(&sound, false).unwrap();
        t.trim(&a, Edge::End, 3.0).unwrap();
        assert_eq!(t.clip(&sound).unwrap().end(), 4.0);
        t.set_clip_lock(&sound, true).unwrap();
        let change = SpeedChange {
            speed: 2.0,
            ramp_in: 0.0,
            ramp_out: 0.0,
            preserve_pitch: true,
        };
        t.set_speed(&a, change).unwrap();
        assert_eq!(t.clip(&sound).unwrap().duration(), 2.0);
        assert_eq!(t.set_clip_lock(&a, true), Err(EditError::NotLinked));
    }

    #[test]
    fn sound_can_go_back() {
        let (mut t, _, a, _) = timeline();
        assert_eq!(t.restore_audio(&a), Err(EditError::NoSoundOfItsOwn));
        let sound = t.extract_audio(&a, "").unwrap();
        t.clip_mut(&sound).unwrap().volume = 0.3;
        t.set_clip_lock(&sound, false).unwrap();
        t.restore_audio(&a).unwrap();
        let clip = t.clip(&a).unwrap();
        assert!(!clip.audio_muted && clip.volume == 0.3);
        assert_eq!(t.tracks.len(), 1);

        let sound = t.extract_audio(&a, "").unwrap();
        t.clip_mut(&sound).unwrap().file = "c.wav".into();
        assert_eq!(t.restore_audio(&a), Err(EditError::SoundOfAnotherFile));
    }
}

//! Changes to whole tracks.

use crate::edit::{EditError, MIN_FOOTAGE};
use crate::model::{Clip, Id, Timeline, Track, TrackKind, new_id};
use crate::settings::MAX_VOLUME;

/// A part of a media file to put on a track.
#[derive(Debug, Clone, PartialEq)]
pub struct Footage {
    pub file: String,
    /// Length of the whole file, in seconds.
    pub seconds: f64,
    /// The part to play, in seconds from the start of the file.
    pub from: f64,
    pub to: f64,
}

/// What can be set on a track without touching what is on it.
#[derive(Debug, Clone, PartialEq)]
pub enum TrackSetting {
    Name(String),
    Volume(f64),
    Muted(bool),
    Solo(bool),
    Visible(bool),
    Locked(bool),
}

impl Timeline {
    /// Puts part of a media file on a track, at `at` or else after everything
    /// that is there. Returns the new clip.
    pub fn insert_clip(
        &mut self,
        track: &str,
        footage: Footage,
        at: Option<f64>,
    ) -> Result<Id, EditError> {
        let track = self.unlocked_track(track)?;
        if track.kind == TrackKind::Graphics {
            return Err(EditError::WrongTrackKind);
        }
        let start = at.unwrap_or_else(|| track.end());
        let Footage {
            file,
            seconds,
            from,
            to,
        } = footage;
        // Files are often a little shorter than they say.
        let to = to.min(seconds);
        let is_valid = from >= 0.0 && to - from >= MIN_FOOTAGE.min(seconds) && to > from;
        if !is_valid || !start.is_finite() || start < 0.0 {
            return Err(EditError::InvalidValue);
        }
        let id = new_id();
        track.clips.push(Clip {
            id: id.clone(),
            file,
            start,
            media_duration: seconds,
            trim_start: from,
            trim_end: to,
            ..Clip::default()
        });
        Ok(id)
    }

    /// Locked tracks can be changed too, or nobody could unlock them.
    pub fn set_track(&mut self, id: &str, setting: TrackSetting) -> Result<(), EditError> {
        let index = self.track_index(id)?;
        let track = &mut self.tracks[index];
        match setting {
            TrackSetting::Name(name) if name.trim().is_empty() => {
                return Err(EditError::InvalidValue);
            }
            TrackSetting::Name(name) => track.name = name.trim().into(),
            TrackSetting::Volume(v) if !(0.0..=MAX_VOLUME).contains(&v) => {
                return Err(EditError::InvalidValue);
            }
            TrackSetting::Volume(v) => track.volume = v,
            TrackSetting::Muted(v) => track.muted = v,
            TrackSetting::Solo(v) => track.solo = v,
            TrackSetting::Visible(v) => track.visible = v,
            TrackSetting::Locked(v) => track.locked = v,
        }
        Ok(())
    }

    /// Removes a track with everything on it, and any sound that is locked to
    /// its clips.
    pub fn delete_track(&mut self, id: &str) -> Result<(), EditError> {
        let track = self.unlocked_track(id)?;
        let clips: Vec<Id> = track.clips.iter().map(|c| c.id.clone()).collect();
        let clips: Vec<&str> = clips.iter().map(Id::as_str).collect();
        self.delete(&clips)?;
        self.tracks.retain(|t| t.id != id);
        Ok(())
    }

    /// Moves a track to a place counted from the top, which is 0.
    pub fn move_track(&mut self, id: &str, to: usize) -> Result<(), EditError> {
        let index = self.track_index(id)?;
        let track = self.tracks.remove(index);
        self.tracks.insert(to.min(self.tracks.len()), track);
        Ok(())
    }

    fn unlocked_track(&mut self, id: &str) -> Result<&mut Track, EditError> {
        let index = self.track_index(id)?;
        let track = &mut self.tracks[index];
        if track.locked {
            Err(EditError::TrackLocked)
        } else {
            Ok(track)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn footage(from: f64, to: f64) -> Footage {
        Footage {
            file: "a.mp4".into(),
            seconds: 10.0,
            from,
            to,
        }
    }

    #[test]
    fn clips_go_where_they_are_told_or_to_the_end() {
        let mut timeline = Timeline::default();
        let track = timeline.add_track(TrackKind::Video, "V");
        let first = timeline.insert_clip(&track, footage(1.0, 3.0), Some(4.0));
        let second = timeline.insert_clip(&track, footage(0.0, 10.1), None);
        let span = |id: &Id| timeline.span_of(id).unwrap();
        assert_eq!(span(&first.unwrap()), (4.0, 6.0));
        assert_eq!(span(&second.unwrap()), (6.0, 16.0));

        for (from, to, at) in [
            (3.0, 3.0, 0.0),
            (11.0, 12.0, 0.0),
            (0.0, 1.0, -1.0),
            (f64::NAN, 1.0, 0.0),
        ] {
            let result = timeline.insert_clip(&track, footage(from, to), Some(at));
            assert_eq!(result, Err(EditError::InvalidValue), "{from} {to} {at}");
        }
        let graphics = timeline.add_track(TrackKind::Graphics, "G");
        let result = timeline.insert_clip(&graphics, footage(0.0, 1.0), None);
        assert_eq!(result, Err(EditError::WrongTrackKind));
    }

    #[test]
    fn tracks_can_be_changed_moved_and_deleted() {
        let mut timeline = Timeline::default();
        let video = timeline.add_track(TrackKind::Video, "V");
        let sound = timeline.add_track(TrackKind::Audio, "A");
        let clip = timeline
            .insert_clip(&video, footage(0.0, 2.0), None)
            .unwrap();
        let follower = timeline
            .insert_clip(&sound, footage(0.0, 2.0), None)
            .unwrap();
        let follower = timeline.clip_mut(&follower).unwrap();
        follower.linked_clip = Some(clip);
        follower.locked = true;

        timeline.move_track(&sound, 0).unwrap();
        assert_eq!(timeline.tracks[0].id, sound);
        timeline.move_track(&sound, 9).unwrap();
        assert_eq!(timeline.tracks[1].id, sound);

        let set = |t: &mut Timeline, setting| t.set_track(&video, setting);
        set(&mut timeline, TrackSetting::Name(" Main ".into())).unwrap();
        set(&mut timeline, TrackSetting::Volume(0.5)).unwrap();
        assert_eq!(timeline.tracks[0].name, "Main");
        assert_eq!(timeline.tracks[0].volume, 0.5);
        for wrong in [TrackSetting::Name(" ".into()), TrackSetting::Volume(2.1)] {
            assert_eq!(set(&mut timeline, wrong), Err(EditError::InvalidValue));
        }

        set(&mut timeline, TrackSetting::Locked(true)).unwrap();
        assert_eq!(timeline.delete_track(&video), Err(EditError::TrackLocked));
        set(&mut timeline, TrackSetting::Locked(false)).unwrap();
        timeline.delete_track(&video).unwrap();
        assert_eq!(timeline.tracks.len(), 1);
        assert!(timeline.tracks[0].clips.is_empty());
    }
}

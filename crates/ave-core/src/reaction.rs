//! Recordings of people who react to clips: what was on screen when, and how
//! that becomes two tracks that stay in sync.

use crate::model::{Clip, Id, Placement, Timeline, Track, TrackKind, new_id};
use crate::tracks::Footage;

/// Stretches shorter than this are left out.
const SLIVER: f64 = 0.04;

/// Where people and the clip they react to are in the frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Layout {
    /// The clip fills the frame, with people in a corner.
    #[default]
    Corner,
    /// The whole clip at the top, with people below it.
    Split,
}

impl Layout {
    /// Where the clip and people go, for a clip with the given shape.
    pub fn places(self, shape: (f64, f64), frame: (u32, u32)) -> (Placement, Placement) {
        match self {
            Self::Corner => (
                Placement::filling(shape, frame),
                Placement {
                    x: 80.0,
                    y: 82.0,
                    width: 30.0,
                    height: 30.0,
                },
            ),
            Self::Split => {
                // As tall as the clip needs, unless that leaves too little for
                // one of the two.
                let frame = f64::from(frame.0) / f64::from(frame.1);
                let height = (100.0 * frame * shape.1 / shape.0).clamp(20.0, 65.0);
                let band = |top: f64, height: f64| Placement {
                    x: 50.0,
                    y: top + height / 2.0,
                    width: 100.0,
                    height,
                };
                (band(0.0, height), band(height, 100.0 - height))
            }
        }
    }
}

/// A clip that was on screen during a recording. Times are seconds from the
/// start of the recording.
#[derive(Debug, Clone, PartialEq)]
pub struct Shown {
    pub clip: Clip,
    pub from: f64,
    pub to: f64,
    parts: Vec<Part>,
}

/// From `start` on, the clip plays or stands still `at` seconds into it.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Part {
    start: f64,
    at: f64,
    plays: bool,
}

/// Follows what is shown while a recording is made.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Reactions {
    shown: Vec<Shown>,
    is_on: bool,
}

impl Reactions {
    /// The clip is on screen from now on, and plays `at` seconds into it. One
    /// that was there before makes room for it.
    pub fn play(&mut self, clip: &Clip, now: f64, at: f64) {
        let part = Part {
            start: now,
            at,
            plays: true,
        };
        if let Some(shown) = self.on_screen()
            && shown.clip.id == clip.id
        {
            shown.parts.push(part);
            return;
        }
        self.end(now);
        self.shown.push(Shown {
            clip: clip.clone(),
            from: now,
            to: now,
            parts: vec![part],
        });
        self.is_on = true;
    }

    /// The clip stands still `at` seconds into it, and stays on screen.
    pub fn pause(&mut self, now: f64, at: f64) {
        if let Some(shown) = self.on_screen() {
            shown.parts.push(Part {
                start: now,
                at,
                plays: false,
            });
        }
    }

    /// Nothing is on screen any more.
    pub fn end(&mut self, now: f64) {
        if let Some(shown) = self.on_screen() {
            shown.to = now;
        }
        self.is_on = false;
    }

    fn on_screen(&mut self) -> Option<&mut Shown> {
        self.shown.last_mut().filter(|_| self.is_on)
    }

    /// Everything that was on screen long enough to be seen.
    pub fn shown(&self) -> impl Iterator<Item = &Shown> {
        self.shown.iter().filter(|s| s.to - s.from > SLIVER)
    }
}

impl Shown {
    /// What was seen of the clip, as clips at the same times.
    fn pieces(&self, frame_rate: f64) -> Vec<Clip> {
        let mut pieces = vec![];
        for (i, part) in self.parts.iter().enumerate() {
            let next = self.parts.get(i + 1).map_or(self.to, |next| next.start);
            let seconds = next - part.start;
            // A clip that came to its end has nothing more to show.
            let played = match part.plays {
                true => seconds.min(self.clip.duration() - part.at),
                false => seconds,
            };
            if played <= SLIVER {
                continue;
            }
            let piece = match part.plays {
                true => self.clip.slice(part.at, part.at + played),
                false => self.clip.held_at(part.at, frame_rate, played),
            };
            pieces.push(Clip {
                id: new_id(),
                start: part.start,
                linked_clip: None,
                locked: false,
                ..piece
            });
        }
        pieces
    }
}

/// The tracks made from a recording.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Added {
    pub people: Id,
    /// With the clips that were shown, if there were any.
    pub clips: Option<Id>,
}

impl Timeline {
    /// Puts a recording in front of everything at `at`. What was shown during
    /// it goes on a track of its own behind it, in sync. `place` is where people
    /// are while nothing is shown, and `shape` tells the shape of a clip's file.
    pub fn add_reaction(
        &mut self,
        take: &Footage,
        at: f64,
        reactions: &Reactions,
        layout: Layout,
        place: Placement,
        shape: impl Fn(&Clip) -> (f64, f64),
    ) -> Added {
        let frame = (self.width, self.height);
        let length = take.to - take.from;
        let part = |from: f64, to: f64, placement: Placement, locked: bool| Clip {
            id: new_id(),
            file: take.file.clone(),
            start: at + from,
            media_duration: take.seconds,
            trim_start: take.from + from,
            trim_end: take.from + to,
            placement,
            locked,
            ..Clip::default()
        };
        let (mut people, mut clips) = (vec![], vec![]);
        let mut done = 0.0;
        for shown in reactions.shown() {
            let (from, to) = (shown.from.max(done), shown.to.min(length));
            if to - from <= SLIVER {
                continue;
            }
            let shape = shown.clip.rotation.turn(shape(&shown.clip));
            let (clip_place, people_place) = layout.places(shape, frame);
            if from - done > SLIVER {
                people.push(part(done, from, place, false));
                done = from;
            }
            // Cutting in here would pull it apart from the clip behind it.
            people.push(part(done, to, people_place, true));
            for piece in shown.pieces(self.frame_rate) {
                clips.push(Clip {
                    start: at + piece.start,
                    placement: clip_place,
                    ..piece
                });
            }
            done = to;
        }
        if length - done > SLIVER || people.is_empty() {
            people.push(part(done, length, place, false));
        }
        let track = |name: &str, clips: Vec<Clip>| Track {
            id: new_id(),
            name: name.into(),
            kind: TrackKind::Video,
            clips,
            ..Track::default()
        };
        let behind = (!clips.is_empty()).then(|| track("Shown", clips));
        let front = track("Reaction", people);
        let added = Added {
            people: front.id.clone(),
            clips: behind.as_ref().map(|t| t.id.clone()),
        };
        self.tracks
            .splice(0..0, [front].into_iter().chain(behind))
            .for_each(drop);
        added
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Rotation;

    fn clip(id: &str, from: f64, to: f64) -> Clip {
        Clip {
            id: id.into(),
            file: format!("{id}.mp4"),
            start: 40.0,
            media_duration: 60.0,
            trim_start: from,
            trim_end: to,
            ..Clip::default()
        }
    }

    fn take(seconds: f64) -> Footage {
        Footage {
            file: "take.mp4".into(),
            seconds,
            from: 0.0,
            to: seconds,
        }
    }

    fn add(reactions: &Reactions, seconds: f64, layout: Layout) -> Timeline {
        let mut timeline = Timeline::default();
        timeline.add_track(TrackKind::Video, "Film");
        let place = Placement::FULL;
        let shape = |_: &Clip| (1920.0, 1080.0);
        timeline.add_reaction(&take(seconds), 10.0, reactions, layout, place, shape);
        timeline
    }

    fn spans(track: &Track) -> Vec<(f64, f64, f64, f64)> {
        let span = |c: &Clip| (c.start, c.end(), c.trim_start, c.trim_end);
        track.clips.iter().map(span).collect()
    }

    #[test]
    fn what_was_shown_stays_in_sync() {
        let mut reactions = Reactions::default();
        reactions.play(&clip("a", 5.0, 15.0), 2.0, 0.0);
        reactions.pause(5.0, 3.0);
        reactions.play(&clip("a", 5.0, 15.0), 7.0, 3.0);
        reactions.end(9.0);
        reactions.play(&clip("b", 0.0, 4.0), 12.0, 0.0);
        reactions.end(16.0);
        let timeline = add(&reactions, 20.0, Layout::Corner);

        let names: Vec<_> = timeline.tracks.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, ["Reaction", "Shown", "Film"]);
        let people = &timeline.tracks[0];
        assert_eq!(
            spans(people),
            [
                (10.0, 12.0, 0.0, 2.0),
                (12.0, 19.0, 2.0, 9.0),
                (19.0, 22.0, 9.0, 12.0),
                (22.0, 26.0, 12.0, 16.0),
                (26.0, 30.0, 16.0, 20.0),
            ]
        );
        let locked: Vec<_> = people.clips.iter().map(|c| c.locked).collect();
        assert_eq!(locked, [false, true, false, true, false]);

        let shown = &timeline.tracks[1];
        let first = &shown.clips[0];
        assert_eq!(
            (first.start, first.trim_start, first.trim_end),
            (12.0, 5.0, 8.0)
        );
        // It stood still while it was paused, without a sound.
        let held = &shown.clips[1];
        assert_eq!(
            (held.start, held.end(), held.audio_muted),
            (15.0, 17.0, true)
        );
        assert!((held.freeze_at.unwrap() - 8.0).abs() < 0.05);
        let third = &shown.clips[2];
        assert_eq!(
            (third.start, third.trim_start, third.trim_end),
            (17.0, 8.0, 10.0)
        );
        assert_eq!(shown.clips[3].file, "b.mp4");
        assert_eq!(shown.clips.len(), 4);
    }

    #[test]
    fn a_clip_that_is_over_leaves_the_rest_empty() {
        let mut reactions = Reactions::default();
        reactions.play(&clip("a", 0.0, 3.0), 1.0, 1.0);
        // It was not closed, as the recording ended before that.
        reactions.end(6.0);
        let timeline = add(&reactions, 6.0, Layout::Corner);
        let shown = &timeline.tracks[1].clips;
        assert_eq!(shown.len(), 1);
        assert_eq!((shown[0].start, shown[0].end()), (11.0, 13.0));
    }

    #[test]
    fn one_clip_after_another_needs_no_end() {
        let mut reactions = Reactions::default();
        reactions.play(&clip("a", 0.0, 9.0), 0.0, 0.0);
        reactions.play(&clip("b", 0.0, 9.0), 2.0, 0.0);
        reactions.end(4.0);
        let timeline = add(&reactions, 4.0, Layout::Corner);
        assert_eq!(spans(&timeline.tracks[0]).len(), 2);
        assert_eq!(
            spans(&timeline.tracks[1]),
            [(10.0, 12.0, 0.0, 2.0), (12.0, 14.0, 0.0, 2.0)]
        );
    }

    #[test]
    fn without_anything_shown_it_is_one_clip() {
        let mut reactions = Reactions::default();
        reactions.play(&clip("a", 0.0, 9.0), 1.0, 0.0);
        reactions.end(1.01);
        let timeline = add(&reactions, 5.0, Layout::Split);
        assert_eq!(timeline.tracks.len(), 2);
        assert_eq!(spans(&timeline.tracks[0]), [(10.0, 15.0, 0.0, 5.0)]);
    }

    #[test]
    fn layouts_leave_room_for_both() {
        let wide = (1920.0, 1080.0);
        // A wide clip in a tall frame.
        let (clip, people) = Layout::Split.places(wide, (1080, 1920));
        assert!((clip.height - 31.64).abs() < 0.01);
        assert_eq!(clip.y, clip.height / 2.0);
        assert_eq!(people.y + people.height / 2.0, 100.0);
        assert!((people.y - people.height / 2.0 - clip.height).abs() < 1e-9);
        // In a frame of its own shape it cannot have everything.
        let (clip, _) = Layout::Split.places(wide, (1920, 1080));
        assert_eq!(clip.height, 65.0);
        let (clip, people) = Layout::Corner.places(wide, (1080, 1920));
        assert!(clip.width > 300.0);
        assert_eq!((people.x, people.y, people.width), (80.0, 82.0, 30.0));
    }

    #[test]
    fn a_turned_clip_has_another_shape() {
        let mut reactions = Reactions::default();
        let sideways = Clip {
            rotation: Rotation::Clockwise90,
            ..clip("a", 0.0, 9.0)
        };
        reactions.play(&sideways, 0.0, 0.0);
        reactions.end(4.0);
        let timeline = add(&reactions, 4.0, Layout::Corner);
        let place = timeline.tracks[1].clips[0].placement;
        assert!(place.width > 300.0, "{place:?}");
    }
}

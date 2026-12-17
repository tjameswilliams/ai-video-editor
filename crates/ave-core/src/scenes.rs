//! The scenes of media files: from one cut to the next, with what can be seen.
//!
//! They belong to the file, so they stay right when clips are cut or moved.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::model::{Clip, Track, TrackKind};

/// The longest scene, in seconds. Longer takes are divided, as more than one
/// thing can happen in them.
const LONGEST: f64 = 60.0;
/// The shortest, so that a flash or a very fast montage is not all cuts.
const SHORTEST: f64 = 0.5;
/// What is left of a scene in a clip has to be longer than this to count.
const SLIVER: f64 = 0.05;
/// A scene goes on if a cut takes out less than this many seconds.
const PAUSE: f64 = 1.0;

/// A part of a file without a cut. Times are seconds in the file.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Scene {
    pub start: f64,
    pub end: f64,
    /// What can be seen. Empty as long as nobody looked.
    pub about: String,
    pub tags: Vec<String>,
}

/// The scenes of files, in order.
pub type Scenes = HashMap<String, Vec<Scene>>;

impl Scene {
    pub fn is_described(&self) -> bool {
        !self.about.is_empty()
    }

    /// What can be seen, with the tags.
    pub fn in_words(&self) -> String {
        match self.tags.is_empty() {
            true => self.about.clone(),
            false => format!("{} ({})", self.about, self.tags.join(", ")),
        }
    }

    /// Whether each of these words is in the description or the tags.
    pub fn matches(&self, words: &str) -> bool {
        let text = self.in_words().to_lowercase();
        let words = words.to_lowercase();
        words.split_whitespace().all(|word| text.contains(word))
    }
}

/// Divides a file at its cuts, which are in order.
pub fn scenes_between(cuts: &[f64], duration: f64) -> Vec<Scene> {
    let mut starts = vec![0.0];
    for &cut in cuts {
        let last = starts[starts.len() - 1];
        if cut - last >= SHORTEST && duration - cut >= SHORTEST {
            starts.push(cut);
        }
    }
    let ends = starts.iter().skip(1).copied().chain([duration]);
    let takes = starts.iter().copied().zip(ends);
    let scenes = takes.flat_map(|(start, end)| {
        let parts = ((end - start) / LONGEST).ceil().max(1.0);
        let length = (end - start) / parts;
        (0..parts as usize).map(move |i| Scene {
            start: start + i as f64 * length,
            end: start + (i + 1) as f64 * length,
            ..Scene::default()
        })
    });
    scenes.collect()
}

/// Where a scene is on a track. Times are seconds on the timeline.
#[derive(Debug, Clone, PartialEq)]
pub struct Shot {
    pub file: String,
    /// Which scene of the file.
    pub scene: usize,
    pub start: f64,
    pub end: f64,
}

impl Shot {
    /// The scene that is shown.
    pub fn of<'a>(&self, scenes: &'a Scenes) -> Option<&'a Scene> {
        scenes.get(&self.file)?.get(self.scene)
    }
}

impl Clip {
    /// When a scene is seen in this clip, if it is. Times are seconds on the
    /// timeline.
    pub fn shows(&self, scene: &Scene) -> Option<(f64, f64)> {
        if let Some(frame) = self.freeze_at {
            let is_in = scene.start <= frame && frame < scene.end;
            return is_in.then(|| (self.start, self.end()));
        }
        let from = scene.start.max(self.trim_start);
        let to = scene.end.min(self.trim_end);
        if to - from < SLIVER.min((self.trim_end - self.trim_start) / 2.0) {
            return None;
        }
        let (a, b) = (self.source_to_local(from), self.source_to_local(to));
        Some((self.start + a.min(b), self.start + a.max(b)))
    }
}

impl Track {
    /// The video files on this track, in order.
    pub fn filmed_files(&self) -> Vec<&str> {
        let mut files: Vec<&str> = vec![];
        for clip in self.filmed() {
            if !files.contains(&clip.file.as_str()) {
                files.push(&clip.file);
            }
        }
        files
    }

    fn filmed(&self) -> Vec<&Clip> {
        if self.kind != TrackKind::Video {
            return vec![];
        }
        let mut clips: Vec<&Clip> = self.clips.iter().collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        clips
    }

    /// The scenes on this track, as it is cut now.
    pub fn shots(&self, scenes: &Scenes) -> Vec<Shot> {
        let mut shots: Vec<Shot> = vec![];
        for clip in self.filmed() {
            let of_file = scenes.get(&clip.file).into_iter().flatten().enumerate();
            for (number, scene) in of_file {
                if let Some((start, end)) = clip.shows(scene) {
                    shots.push(Shot {
                        file: clip.file.clone(),
                        scene: number,
                        start,
                        end,
                    });
                }
            }
        }
        shots.sort_by(|a, b| a.start.total_cmp(&b.start));
        // Pauses that were cut out do not make it another scene.
        shots.dedup_by(|next, last| {
            let goes_on = (&next.file, next.scene) == (&last.file, last.scene)
                && next.start - last.end <= PAUSE;
            if goes_on {
                last.end = last.end.max(next.end);
            }
            goes_on
        });
        shots
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(scenes: &[Scene]) -> Vec<(f64, f64)> {
        scenes.iter().map(|s| (s.start, s.end)).collect()
    }

    fn clip(start: f64, from: f64, to: f64) -> Clip {
        Clip {
            file: "a.mp4".into(),
            start,
            trim_start: from,
            trim_end: to,
            media_duration: 30.0,
            ..Clip::default()
        }
    }

    /// The scenes of a file with cuts at 10 and 20.
    fn shots(clips: Vec<Clip>) -> Vec<(usize, f64, f64)> {
        let scenes = scenes_between(&[10.0, 20.0], 30.0);
        let scenes = [("a.mp4".to_string(), scenes)].into_iter().collect();
        let track = Track {
            clips,
            ..Track::default()
        };
        let shots = track.shots(&scenes).into_iter();
        shots.map(|s| (s.scene, s.start, s.end)).collect()
    }

    #[test]
    fn files_are_divided_at_their_cuts() {
        let cuts = [0.2, 5.0, 5.3, 9.8];
        assert_eq!(
            spans(&scenes_between(&cuts, 10.0)),
            [(0.0, 5.0), (5.0, 10.0)]
        );
        // Long takes get more than one.
        let long = scenes_between(&[30.0], 180.0);
        assert_eq!(
            spans(&long),
            [(0.0, 30.0), (30.0, 80.0), (80.0, 130.0), (130.0, 180.0)]
        );
        assert_eq!(spans(&scenes_between(&[], 0.2)), [(0.0, 0.2)]);
    }

    #[test]
    fn scenes_follow_the_cuts_of_clips() {
        assert_eq!(
            shots(vec![clip(2.0, 5.0, 15.0)]),
            [(0, 2.0, 7.0), (1, 7.0, 12.0)]
        );
        // Only a moment of the next scene is nothing to see.
        assert_eq!(shots(vec![clip(0.0, 5.0, 10.02)]), [(0, 0.0, 5.0)]);

        let backwards = Clip {
            reverse: true,
            ..clip(0.0, 5.0, 15.0)
        };
        assert_eq!(shots(vec![backwards]), [(1, 0.0, 5.0), (0, 5.0, 10.0)]);
        let fast = Clip {
            speed: 2.0,
            ..clip(0.0, 10.0, 20.0)
        };
        assert_eq!(shots(vec![fast]), [(1, 0.0, 5.0)]);
        let frozen = Clip {
            freeze_at: Some(25.0),
            ..clip(1.0, 0.0, 4.0)
        };
        assert_eq!(shots(vec![frozen]), [(2, 1.0, 5.0)]);
    }

    #[test]
    fn a_scene_goes_on_after_a_pause_was_cut_out() {
        let clips = vec![clip(3.0, 4.0, 8.0), clip(0.0, 0.0, 3.0)];
        assert_eq!(shots(clips), [(0, 0.0, 7.0)]);
        // Seen again later, it is there twice.
        let clips = vec![clip(0.0, 0.0, 3.0), clip(9.0, 0.0, 3.0)];
        assert_eq!(shots(clips), [(0, 0.0, 3.0), (0, 9.0, 12.0)]);
    }

    #[test]
    fn scenes_are_found_by_words() {
        let scene = Scene {
            about: "Waves roll onto a beach".into(),
            tags: vec!["Sunset".into()],
            ..Scene::default()
        };
        assert!(scene.matches("beach wave") && scene.matches("sunset"));
        assert!(!scene.matches("beach city"));
    }
}

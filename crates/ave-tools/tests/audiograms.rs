//! Audiograms show what is really heard. The sound of the video is silent from
//! 2 to 4 seconds.

mod common;

use ave_core::edit::Edge;
use ave_core::model::Overlay;
use common::{Setup, setup};
use serde_json::json;

impl Setup {
    fn graphics(&self) -> Vec<Overlay> {
        let timeline = self.timeline();
        let mut all: Vec<_> = timeline
            .tracks
            .into_iter()
            .flat_map(|t| t.overlays)
            .collect();
        all.sort_by(|a, b| a.start.total_cmp(&b.start));
        all
    }
}

/// How loud an audiogram shows a time on the timeline to be.
fn at(overlay: &Overlay, time: f64) -> f64 {
    let rate = overlay.properties["heard"]["rate"].as_f64().unwrap();
    let samples = overlay.properties["samples"].as_array().unwrap();
    let index = ((time - overlay.origin()) * rate) as usize;
    samples.get(index).map_or(0.0, |s| s.as_f64().unwrap())
}

#[test]
fn audiograms_follow_the_sound() {
    let mut s = setup();
    let silent = s.fails("add_audiogram", json!({}));
    assert!(silent.contains("Nothing can be heard"), "{silent}");
    s.run("add_clip", json!({"media": "talk.mp4"}));
    let clip = s.clips(0).remove(0);
    let added = s.run("add_audiogram", json!({"settings": {"style": "wave"}}));
    assert!(added.contains("audiogram.bars, 0 to 6"), "{added}");
    let all = s.graphics().remove(0);
    assert_eq!(all.properties["style"], "wave");
    let heard = [1.0, 3.0, 5.0].map(|time| at(&all, time) > 0.8);
    assert_eq!(heard, [true, false, true]);
    assert_eq!(at(&all, 3.0), 0.0);

    // After an edit it shows the old sound until it is updated. A cut through it
    // stays one.
    s.run("split_clip", json!({"clip": all.id, "at": 3}));
    s.run("change_clip", json!({"clip": clip, "volume": 0.5}));
    s.run("trim_item", json!({"id": clip, "start": 2}));
    let halves = s.graphics();
    assert_eq!(halves.len(), 2);
    assert!(at(&halves[0], 1.0) > 0.8);
    s.run("add_audiogram", json!({"update": halves[1].id}));
    s.run("add_audiogram", json!({"update": halves[0].id}));
    let after = s.graphics();
    assert_eq!(
        (after[0].end, after[1].start, after[1].before),
        (3.0, 3.0, 3.0)
    );
    for half in &after {
        assert_eq!((at(half, 1.0), at(half, 5.0) > 0.8), (0.0, true));
    }
    let wrong = s.fails("add_audiogram", json!({"update": clip}));
    assert!(wrong.contains("no graphic"), "{wrong}");
}

#[test]
fn audiograms_of_a_clip_or_track_hear_nothing_else() {
    let mut s = setup();
    s.run("add_clip", json!({"media": "talk.mp4"}));
    let clip = s.clips(0).remove(0);
    let track = s.timeline().tracks[0].id.clone();
    s.run("change_track", json!({"track": track, "muted": true}));
    assert!(s.fails("add_audiogram", json!({})).contains("Nothing"));
    s.run("add_audiogram", json!({"id": clip, "start": 1, "end": 5}));
    let graphic = s.graphics().remove(0);
    assert_eq!((graphic.start, graphic.end), (1.0, 5.0));
    assert!(at(&graphic, 1.5) > 0.8 && at(&graphic, 3.0) == 0.0);
    assert_eq!(ave_tools::heard(&graphic), Some(Some(track.as_str())));
    let fake = s.fails(
        "add_graphic",
        json!({"graphic": "audiogram.bars", "start": 0}),
    );
    assert!(fake.contains("add_audiogram"), "{fake}");
}

/// Trimming must not move it away from what is heard.
#[test]
fn audiograms_stay_in_time_when_they_are_trimmed() {
    let mut s = setup();
    s.run("add_clip", json!({"media": "talk.mp4"}));
    s.run("add_audiogram", json!({}));
    let mut timeline = s.timeline();
    let id = s.graphics().remove(0).id;
    timeline.trim_overlay(&id, Edge::Start, 1.5).unwrap();
    let trimmed = timeline.overlay(&id).unwrap();
    assert!(at(trimmed, 1.6) > 0.8 && at(trimmed, 3.0) == 0.0);
}

#[test]
fn style_guides_keep_the_look_of_an_audiogram_and_not_its_sound() {
    let mut s = setup();
    s.run("add_clip", json!({"media": "talk.mp4"}));
    s.run(
        "add_audiogram",
        json!({"settings": {"barColor": "#ff0000"}}),
    );
    let graphic = s.graphics().remove(0);
    let saved = ave_tools::to_keep(&graphic).unwrap();
    let text = serde_json::to_string(&saved).unwrap();
    assert!(
        text.contains("#ff0000") && !text.contains("heard"),
        "{text}"
    );
}

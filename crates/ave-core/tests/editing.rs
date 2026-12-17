use std::collections::HashMap;

use ave_core::clipboard::InTheWay;
use ave_core::easing::Easing;
use ave_core::edit::{Edge, EditError, MIN_FOOTAGE, SpeedChange};
use ave_core::effects::{Effect, EffectKind, EffectOwner, EffectWindow, Effects, Glitch};
use ave_core::model::{
    Clip, Overlay, Placement, Rotation, Timeline, Track, TrackKind, TransitionKind,
};
use ave_core::plan::{Layer, PreparedTimeline};
use ave_core::settings::ClipSetting;
use ave_core::silence::{SilenceAction, Tighten, padded_cuts};
use ave_core::zoom::{Zoom, ZoomView};

fn clip(id: &str, start: f64, duration: f64) -> Clip {
    Clip {
        id: id.into(),
        start,
        trim_end: duration,
        media_duration: duration,
        ..Clip::default()
    }
}

/// Sound extracted from `video` and locked to it.
fn sound(id: &str, video: &Clip) -> Clip {
    Clip {
        id: id.into(),
        linked_clip: Some(video.id.clone()),
        locked: true,
        ..video.clone()
    }
}

fn track(id: &str, kind: TrackKind, clips: Vec<Clip>) -> Track {
    Track {
        id: id.into(),
        kind,
        clips,
        ..Track::default()
    }
}

fn timeline(video: Vec<Clip>, audio: Vec<Clip>) -> Timeline {
    let tracks = vec![
        track("v", TrackKind::Video, video),
        track("a", TrackKind::Audio, audio),
    ];
    Timeline {
        tracks,
        ..Timeline::default()
    }
}

fn speed(speed: f64) -> SpeedChange {
    SpeedChange {
        speed,
        ramp_in: 0.0,
        ramp_out: 0.0,
        preserve_pitch: true,
    }
}

fn crossfade(t: &mut Timeline, from: &str, to: &str, duration: f64) {
    t.set_transition(
        from,
        to,
        TransitionKind::Crossfade,
        Easing::Linear,
        duration,
    )
    .unwrap();
}

#[track_caller]
fn near(actual: f64, expected: f64) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "got {actual}, expected {expected}"
    );
}

/// Start and end of each clip on a track, in time order.
fn spans(t: &Timeline, track: usize) -> Vec<(f64, f64)> {
    let round = |x: f64| (x * 1e4).round() / 1e4;
    let mut spans: Vec<_> = t.tracks[track]
        .clips
        .iter()
        .map(|c| (round(c.start), round(c.end())))
        .collect();
    spans.sort_by(|a, b| a.0.total_cmp(&b.0));
    spans
}

/// The single picture at `time`: source time, zoom, opacity and effects.
type Look = (f64, ZoomView, f64, Vec<(EffectKind, f64)>);
fn look(t: &Timeline, time: f64) -> Option<Look> {
    match PreparedTimeline::new(t).frame_at(time).layers.pop()? {
        Layer::Picture(p) => Some((p.source_time, p.zoom, p.opacity, p.active_effects)),
        _ => panic!("expected one picture at {time}"),
    }
}

#[track_caller]
fn same_look(a: &Timeline, at: f64, b: &Timeline, bt: f64) {
    let (a, b) = (look(a, at).unwrap(), look(b, bt).unwrap());
    let numbers = |l: &Look| {
        let mut n = vec![l.0, l.1.scale, l.1.x, l.1.y, l.2];
        n.extend(l.3.iter().map(|(_, strength)| *strength));
        n
    };
    let (x, y) = (numbers(&a), numbers(&b));
    assert!(
        x.len() == y.len() && x.iter().zip(&y).all(|(x, y)| (x - y).abs() < 1e-6),
        "{at}: {a:?}\n{bt}: {b:?}"
    );
}

/// A clip using everything that is timed: trim, speed ramps, fades, zoom, effect.
fn busy_clip() -> Clip {
    let mut c = clip("c", 3.0, 20.0);
    (c.trim_start, c.trim_end) = (2.0, 18.0);
    (c.speed, c.speed_ramp_in, c.speed_ramp_out) = (2.0, 2.0, 2.0);
    (c.fade_in, c.fade_out) = (0.5, 0.5);
    c.volume = 0.4;
    c.placement.width = 30.0;
    c.zooms = vec![Zoom {
        start: 3.0,
        end: 6.0,
        ramp_in: 0.5,
        ramp_out: 0.5,
        x: 30.0,
        y: 70.0,
        scale: 2.0,
        easing: Easing::EaseInOut,
        track: None,
    }];
    c.effects.glitch = Effect {
        enabled: true,
        params: Glitch {
            amount: 0.5,
            ..Default::default()
        },
    };
    c.effect_windows = vec![window(4.0, 5.5)];
    c
}

fn window(start: f64, end: f64) -> EffectWindow {
    EffectWindow {
        effect: EffectKind::Glitch,
        start,
        end,
        ramp_in: 0.2,
        ramp_out: 0.2,
        easing: Easing::Linear,
    }
}

#[test]
fn split_changes_nothing_you_can_see() {
    for reverse in [false, true] {
        let before = timeline(
            vec![Clip {
                reverse,
                ..busy_clip()
            }],
            vec![],
        );
        let mut after = before.clone();
        let tail = after.split("c", 7.7).unwrap();
        assert_eq!(after.tracks[0].clips.len(), 2);
        assert_eq!(after.clip(&tail).unwrap().volume, 0.4);
        assert_eq!(after.clip(&tail).unwrap().placement.width, 30.0);
        near(after.clip("c").unwrap().end(), 7.7);
        near(
            after.clip(&tail).unwrap().end(),
            before.clip("c").unwrap().end(),
        );
        // The cut falls on a frame, so every project frame stays as it was.
        for i in 90..400 {
            let t = i as f64 / 30.0;
            if t < before.clip("c").unwrap().end() {
                same_look(&before, t, &after, t);
            }
        }
    }
}

#[test]
fn split_rejects_places_it_cannot_cut_cleanly() {
    let mut t = timeline(vec![busy_clip()], vec![]);
    let end = t.clip("c").unwrap().end();
    for (time, error) in [
        (3.0, EditError::OutsideClip),
        (end, EditError::OutsideClip),
        (f64::NAN, EditError::OutsideClip),
        (3.5, EditError::DuringSpeedRamp),
        (end - 0.5, EditError::DuringSpeedRamp),
    ] {
        let before = t.clone();
        assert_eq!(t.split("c", time), Err(error), "at {time}");
        assert_eq!(t, before);
    }
    assert_eq!(t.split("nope", 5.0), Err(EditError::ClipNotFound));
    t.tracks[0].locked = true;
    assert_eq!(t.split("c", 7.7), Err(EditError::TrackLocked));
}

#[test]
fn split_takes_locked_sound_with_it() {
    let v = clip("v1", 2.0, 10.0);
    let loose = Clip {
        locked: false,
        ..sound("loose", &v)
    };
    let mut t = timeline(vec![v.clone()], vec![sound("s", &v), loose]);
    let tail = t.split("v1", 6.0).unwrap();
    let linked: Vec<_> = t.tracks[1]
        .clips
        .iter()
        .filter(|c| c.linked_clip.as_ref() == Some(&tail))
        .collect();
    assert_eq!(linked.len(), 1);
    near(linked[0].start, 6.0);
    near(linked[0].trim_start, 4.0);
    near(t.clip("s").unwrap().end(), 6.0);
    near(t.clip("loose").unwrap().end(), 12.0);
}

#[test]
fn split_hands_the_outgoing_transition_to_the_second_half() {
    let mut t = timeline(
        vec![
            clip("x", 0.0, 4.0),
            clip("y", 4.0, 4.0),
            clip("z", 8.0, 4.0),
        ],
        vec![],
    );
    crossfade(&mut t, "x", "y", 1.0);
    crossfade(&mut t, "y", "z", 1.0);
    // y now runs 3..7, joined to x until 4 and to z from 6.
    assert_eq!(t.split("y", 3.5), Err(EditError::DuringTransition));
    assert_eq!(t.split("y", 6.5), Err(EditError::DuringTransition));
    assert!(
        t.clone().split("y", 4.0).is_ok(),
        "right where the fade ends"
    );
    assert_eq!(t.split("y", 3.995), Err(EditError::DuringTransition));
    let tail = t.split("y", 5.0).unwrap();
    let joins: Vec<_> = t.tracks[0]
        .transitions
        .iter()
        .map(|j| (j.from.clone(), j.to.clone()))
        .collect();
    assert_eq!(joins, [("x".into(), "y".into()), (tail, "z".into())]);
}

#[test]
fn trim_moves_one_edge_and_stops_at_the_footage() {
    let mut c = clip("c", 10.0, 20.0);
    (c.trim_start, c.trim_end) = (5.0, 15.0);
    let mut t = timeline(vec![c.clone()], vec![sound("s", &c)]);

    near(t.trim("c", Edge::Start, 12.0).unwrap(), 12.0);
    assert_eq!(spans(&t, 0), [(12.0, 20.0)]);
    assert_eq!(spans(&t, 1), [(12.0, 20.0)]);
    near(t.clip("s").unwrap().trim_start, 7.0);

    near(t.trim("c", Edge::End, 100.0).unwrap(), 25.0);
    near(t.trim("c", Edge::Start, 0.0).unwrap(), 5.0);
    assert_eq!(spans(&t, 1), [(5.0, 25.0)]);
    near(t.trim("c", Edge::End, 0.0).unwrap(), 5.0 + MIN_FOOTAGE);
}

#[test]
fn trim_keeps_the_remaining_picture_where_it_was() {
    for (reverse, edge, to) in [
        (false, Edge::Start, 5.0),
        (true, Edge::Start, 5.0),
        (false, Edge::End, 9.0),
        (true, Edge::End, 9.0),
    ] {
        let source = Clip {
            reverse,
            speed_ramp_in: 0.0,
            speed_ramp_out: 0.0,
            fade_in: 0.0,
            fade_out: 0.0,
            ..busy_clip()
        };
        let before = timeline(vec![source], vec![]);
        let mut after = before.clone();
        near(after.trim("c", edge, to).unwrap(), to);
        for i in 0..390 {
            let time = 5.005 + i as f64 * 0.01;
            same_look(&before, time, &after, time);
        }
    }
}

#[test]
fn trim_lands_where_asked_with_speed_ramps() {
    let mut t = timeline(vec![busy_clip()], vec![]);
    for to in [11.0, 8.0, 5.0, 3.6, 9.5] {
        near(t.trim("c", Edge::End, to).unwrap(), to);
    }
}

#[test]
fn shortening_past_a_timed_effect_does_not_switch_it_on() {
    let mut t = timeline(
        vec![Clip {
            speed: 1.0,
            ..busy_clip()
        }],
        vec![],
    );
    assert!(look(&t, 4.0).unwrap().3.is_empty());
    t.trim("c", Edge::End, 6.0).unwrap();
    assert!(look(&t, 4.0).unwrap().3.is_empty());
}

#[test]
fn move_keeps_locked_sound_in_step() {
    let v = clip("v1", 2.0, 5.0);
    let early = Clip {
        start: 1.5,
        ..sound("s", &v)
    };
    let mut t = timeline(vec![v, clip("v2", 8.0, 5.0)], vec![early]);
    near(t.move_clip("v1", 4.0, None, false).unwrap(), 4.0);
    near(t.clip("s").unwrap().start, 3.5);
    near(t.clip("v2").unwrap().start, 8.0);
    near(t.move_clip("v1", 6.0, None, true).unwrap(), 6.0);
    near(t.clip("v2").unwrap().start, 8.0);
    // The sound reaches zero first and holds the video back with it.
    near(t.move_clip("v1", -5.0, None, false).unwrap(), 0.5);
    near(t.clip("s").unwrap().start, 0.0);
}

#[test]
fn ripple_move_carries_later_clips() {
    let mut t = timeline(
        vec![
            clip("a", 0.0, 2.0),
            clip("b", 2.0, 2.0),
            clip("c", 5.0, 2.0),
        ],
        vec![],
    );
    t.move_clip("b", 3.0, None, true).unwrap();
    assert_eq!(spans(&t, 0), [(0.0, 2.0), (3.0, 5.0), (6.0, 8.0)]);
}

#[test]
fn move_between_tracks_needs_the_same_kind() {
    let mut t = timeline(vec![clip("c", 0.0, 2.0)], vec![]);
    t.tracks.push(track("v2", TrackKind::Video, vec![]));
    assert_eq!(
        t.move_clip("c", 1.0, Some("a"), false),
        Err(EditError::WrongTrackKind)
    );
    assert_eq!(
        t.move_clip("c", 1.0, Some("nope"), false),
        Err(EditError::TrackNotFound)
    );
    t.move_clip("c", 1.0, Some("v2"), false).unwrap();
    assert_eq!((spans(&t, 0).len(), spans(&t, 2)), (0, vec![(1.0, 3.0)]));
}

#[test]
fn moving_a_clip_away_removes_its_transition() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)], vec![]);
    crossfade(&mut t, "a", "b", 1.0);
    t.move_clip("b", 10.0, None, false).unwrap();
    assert!(t.tracks[0].transitions.is_empty());
}

#[test]
fn speed_moves_what_follows_and_keeps_sound_in_sync() {
    let v = clip("v", 2.0, 8.0);
    let late = Clip {
        start: 4.0,
        trim_start: 2.0,
        ..sound("s", &v)
    };
    let next = clip("n", 10.0, 3.0);
    let next_sound = sound("ns", &next);
    let mut t = timeline(
        vec![clip("before", 0.0, 2.0), v, next],
        vec![late, next_sound],
    );
    t.set_speed("v", speed(2.0)).unwrap();
    assert_eq!(spans(&t, 0), [(0.0, 2.0), (2.0, 6.0), (6.0, 9.0)]);
    // Two seconds of footage in is now one second in.
    assert_eq!(spans(&t, 1), [(3.0, 6.0), (6.0, 9.0)]);
    t.set_speed("v", speed(1.0)).unwrap();
    assert_eq!(spans(&t, 0), [(0.0, 2.0), (2.0, 10.0), (10.0, 13.0)]);
    assert_eq!(spans(&t, 1), [(4.0, 10.0), (10.0, 13.0)]);
}

#[test]
fn speed_keeps_zooms_and_effects_on_the_same_footage() {
    let before = timeline(
        vec![Clip {
            speed: 1.0,
            speed_ramp_in: 0.0,
            speed_ramp_out: 0.0,
            ..busy_clip()
        }],
        vec![],
    );
    let mut after = before.clone();
    after.set_speed("c", speed(2.0)).unwrap();
    let zoom = &after.clip("c").unwrap().zooms[0];
    assert_eq!((zoom.start, zoom.end), (1.5, 3.0));
    let window = &after.clip("c").unwrap().effect_windows[0];
    assert_eq!((window.start, window.end), (2.0, 2.75));
}

#[test]
fn speed_rejects_bad_values_and_protects_transitions() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)], vec![]);
    crossfade(&mut t, "a", "b", 1.0);
    for bad in [0.0, 0.09, 20.1, f64::NAN, f64::INFINITY] {
        assert_eq!(t.set_speed("a", speed(bad)), Err(EditError::InvalidValue));
    }
    assert_eq!(
        t.set_speed("a", speed(4.0)),
        Err(EditError::TooShortForTransitions)
    );
    t.set_speed("a", speed(2.0)).unwrap();
    assert_eq!(spans(&t, 0), [(0.0, 2.0), (1.0, 5.0)]);
    assert_eq!(t.tracks[0].transitions.len(), 1);
}

#[test]
fn freeze_holds_the_frame_and_then_carries_on() {
    let source = Clip {
        speed_ramp_in: 0.0,
        speed_ramp_out: 0.0,
        ..busy_clip()
    };
    let next = clip("next", source.end(), 2.0);
    let before = timeline(vec![source.clone(), next], vec![sound("s", &source)]);
    let mut after = before.clone();
    let held = after.freeze_frame("c", 7.5, 3.0).unwrap();
    for t in [7.5, 9.0, 10.49] {
        same_look(&before, 7.5, &after, t);
    }
    same_look(&before, 7.0, &after, 7.0);
    same_look(&before, 8.0, &after, 11.0);
    near(
        after.clip("next").unwrap().start,
        before.clip("next").unwrap().start + 3.0,
    );
    assert!(after.clip(&held).unwrap().audio_muted);
    assert_eq!(spans(&after, 1), [(3.0, 7.5), (10.5, 14.0)]);
    // Stretching the still in either direction keeps the same picture.
    after.trim(&held, Edge::End, 20.0).unwrap();
    after.trim(&held, Edge::Start, 6.0).unwrap();
    let still = after.clip(&held).unwrap().clone();
    let alone = timeline(vec![still], vec![]);
    same_look(&before, 7.5, &alone, 6.0);
    same_look(&before, 7.5, &alone, 19.9);
}

#[test]
fn freeze_at_either_end_does_not_split() {
    let mut t = timeline(vec![clip("c", 1.0, 4.0)], vec![]);
    let held = t.freeze_frame("c", 5.0, 2.0).unwrap();
    assert_eq!(spans(&t, 0), [(1.0, 5.0), (5.0, 7.0)]);
    // The last of the 120 frames in four seconds.
    let frame = t.clip(&held).unwrap().freeze_at.unwrap();
    assert_eq!((frame * 30.0).floor(), 119.0);
    t.freeze_frame("c", 1.0, 2.0).unwrap();
    assert_eq!(spans(&t, 0), [(1.0, 3.0), (3.0, 7.0), (7.0, 9.0)]);
    assert_eq!(t.freeze_frame("c", 4.0, 0.0), Err(EditError::InvalidValue));
    let mut audio = timeline(vec![], vec![clip("s", 0.0, 4.0)]);
    assert_eq!(audio.freeze_frame("s", 1.0, 1.0), Err(EditError::NotVideo));
}

#[test]
fn duplicate_lands_after_the_clip_and_copies_its_sound() {
    let v = Clip {
        speed: 2.0,
        ..clip("v", 1.0, 8.0)
    };
    let mut t = timeline(vec![v.clone()], vec![sound("s", &v)]);
    let copy = t.duplicate(&["v".into()]).unwrap().remove(0);
    assert_eq!(spans(&t, 0), [(1.0, 5.0), (5.0, 9.0)]);
    assert_eq!(spans(&t, 1), [(1.0, 5.0), (5.0, 9.0)]);
    let copied = t.tracks[1].clips.iter().find(|c| c.start == 5.0).unwrap();
    assert_eq!(copied.leader(), Some(&copy));
}

#[test]
fn delete_takes_sound_and_transitions_but_leaves_the_gap() {
    let b = clip("b", 4.0, 4.0);
    let mut t = timeline(
        vec![clip("a", 0.0, 4.0), b.clone(), clip("c", 8.0, 4.0)],
        vec![sound("s", &b)],
    );
    crossfade(&mut t, "a", "b", 1.0);
    crossfade(&mut t, "b", "c", 1.0);
    let before = t.clone();
    assert_eq!(t.delete(&["b", "nope"]), Err(EditError::ClipNotFound));
    assert_eq!(t, before);
    t.delete(&["b"]).unwrap();
    assert_eq!(spans(&t, 0), [(0.0, 4.0), (6.0, 10.0)]);
    assert!(t.tracks[1].clips.is_empty() && t.tracks[0].transitions.is_empty());
}

#[test]
fn close_gaps_packs_clips_and_keeps_transitions() {
    let d = clip("d", 20.0, 2.0);
    let fast = Clip {
        speed: 2.0,
        ..clip("c", 9.0, 4.0)
    };
    let mut t = timeline(
        vec![d.clone(), clip("a", 1.0, 4.0), clip("b", 5.0, 4.0), fast],
        vec![sound("s", &d)],
    );
    crossfade(&mut t, "a", "b", 1.0);
    t.clip("c").unwrap();
    t.close_gaps("v", None).unwrap();
    assert_eq!(
        spans(&t, 0),
        [(1.0, 5.0), (4.0, 8.0), (8.0, 10.0), (10.0, 12.0)]
    );
    assert_eq!(spans(&t, 1), [(10.0, 12.0)]);
    assert_eq!(t.tracks[0].transitions.len(), 1);
    t.close_gaps("v", Some(0.0)).unwrap();
    assert_eq!(spans(&t, 0)[0], (0.0, 4.0));
    assert_eq!(t.close_gaps("nope", None), Err(EditError::TrackNotFound));

    let mut overlapping = timeline(vec![clip("a", 0.0, 4.0), clip("b", 2.0, 4.0)], vec![]);
    overlapping.close_gaps("v", None).unwrap();
    assert_eq!(spans(&overlapping, 0), [(0.0, 4.0), (4.0, 8.0)]);
}

#[test]
fn silence_is_padded_merged_and_kept_inside_the_clip() {
    let cuts = padded_cuts(
        &[(5.0, 6.0), (0.0, 2.0), (1.5, 3.0), (7.0, 7.25), (9.5, 20.0)],
        (1.0, 10.0),
        0.1,
    );
    let expected = [(1.0, 2.9), (5.1, 5.9), (9.6, 10.0)];
    assert_eq!(cuts.len(), expected.len(), "{cuts:?}");
    for (cut, expected) in cuts.iter().zip(expected) {
        near(cut.0, expected.0);
        near(cut.1, expected.1);
    }
}

#[test]
fn removing_silence_cuts_picture_and_sound_together() {
    let v = Clip {
        trim_start: 1.0,
        fade_in: 0.5,
        fade_out: 0.5,
        volume: 0.4,
        ..clip("v", 2.0, 11.0)
    };
    let mut t = timeline(
        vec![v.clone(), clip("next", 12.0, 2.0)],
        vec![sound("s", &v), clip("music", 12.0, 5.0)],
    );
    let how = Tighten {
        padding: 0.0,
        action: SilenceAction::Remove,
    };
    // Source seconds 3 to 5 and 8 to 9 are timeline seconds 4 to 6 and 9 to 10.
    let result = t.tighten_clip("v", &[(3.0, 5.0), (8.0, 9.0)], how).unwrap();
    assert_eq!(result.cuts, 2);
    near(result.seconds_saved, 3.0);
    let pieces = [(2.0, 4.0), (4.0, 7.0), (7.0, 9.0)];
    assert_eq!(spans(&t, 0)[..3], pieces);
    assert_eq!(spans(&t, 1)[..3], pieces);
    assert_eq!(spans(&t, 0)[3], (9.0, 11.0));
    for sound in t.tracks[1].clips.iter().filter(|c| c.id != "music") {
        let video = t.clip(sound.leader().unwrap()).unwrap();
        assert_eq!(
            (video.start, video.trim_start),
            (sound.start, sound.trim_start)
        );
    }
    let fades: Vec<_> = t.tracks[0].clips[..3]
        .iter()
        .map(|c| (c.fade_in, c.fade_out))
        .collect();
    assert_eq!(fades, [(0.5, 0.0), (0.0, 0.0), (0.0, 0.5)]);
    assert!(t.tracks[0].clips[..3].iter().all(|c| c.volume == 0.4));
}

#[test]
fn speeding_through_silence_keeps_every_second() {
    let mut t = timeline(vec![clip("v", 0.0, 10.0), clip("next", 10.0, 2.0)], vec![]);
    let action = SilenceAction::SpeedUp {
        speed: 4.0,
        preserve_pitch: true,
    };
    let result = t
        .tighten_clip(
            "v",
            &[(2.0, 6.0)],
            Tighten {
                padding: 0.0,
                action,
            },
        )
        .unwrap();
    near(result.seconds_saved, 3.0);
    assert_eq!(
        spans(&t, 0),
        [(0.0, 2.0), (2.0, 3.0), (3.0, 7.0), (7.0, 9.0)]
    );
    let slow = Tighten {
        padding: 0.0,
        action: SilenceAction::SpeedUp {
            speed: 1.0,
            preserve_pitch: true,
        },
    };
    assert_eq!(t.tighten_clip("v", &[], slow), Err(EditError::InvalidValue));
}

#[test]
fn track_silence_keeps_every_track_lined_up() {
    let talk = clip("talk", 0.0, 10.0);
    let synced = Clip {
        locked: true,
        ..clip("react", 10.0, 5.0)
    };
    let source = clip("source", 10.0, 5.0);
    let title = Overlay {
        id: "title".into(),
        start: 10.0,
        end: 12.0,
        ..Overlay::default()
    };
    let mut t = timeline(vec![talk, synced, clip("more", 15.0, 10.0)], vec![]);
    t.tracks
        .push(track("source", TrackKind::Video, vec![source]));
    t.tracks.push(Track {
        overlays: vec![title],
        ..track("g", TrackKind::Graphics, vec![])
    });
    let how = Tighten {
        padding: 0.0,
        action: SilenceAction::Remove,
    };
    assert_eq!(
        t.tighten_clip("talk", &[(2.0, 4.0)], how),
        Err(EditError::SyncedSegments)
    );

    let silences: HashMap<_, _> = ["talk", "react", "more"]
        .map(|id| (id.to_string(), vec![(2.0, 4.0)]))
        .into();
    let result = t.tighten_track("v", &silences, how).unwrap();
    assert_eq!(result.cuts, 2);
    near(t.clip("react").unwrap().start, 8.0);
    near(t.clip("react").unwrap().duration(), 5.0);
    near(t.clip("source").unwrap().start, 8.0);
    near(t.tracks[3].overlays[0].start, 8.0);
    near(t.tracks[3].overlays[0].end, 10.0);
    near(t.duration(), 21.0);
}

#[test]
fn silence_inside_a_transition_is_left_alone() {
    let mut t = timeline(vec![clip("a", 0.0, 5.0), clip("b", 5.0, 5.0)], vec![]);
    crossfade(&mut t, "a", "b", 1.0);
    let how = Tighten {
        padding: 0.0,
        action: SilenceAction::Remove,
    };
    t.tighten_clip("a", &[(1.0, 2.0), (3.5, 5.0)], how).unwrap();
    let join = &t.tracks[0].transitions[0];
    let (start, end) = join.span(&t.tracks[0]).unwrap();
    near(end - start, 1.0);
    // 1 s from the middle, and 3.5 to 3.9: a little stays beside the transition.
    near(t.duration(), 7.6);
}

/// Small repeatable random numbers, so failures can be reproduced by seed.
struct Random(u64);
impl Random {
    fn unit(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }
    fn pick(&mut self, n: usize) -> usize {
        (self.unit() * n as f64) as usize
    }
}

#[track_caller]
fn check_valid(t: &Timeline, context: &str) {
    for track in &t.tracks {
        for c in &track.clips {
            assert!(
                c.start >= 0.0 && c.start.is_finite(),
                "{context}: start {c:?}"
            );
            assert!(c.duration() > 0.0, "{context}: empty {c:?}");
            assert!(c.trim_start >= -1e-9, "{context}: trim {c:?}");
            assert!(
                c.freeze_at.is_some() || c.trim_end <= c.media_duration + 1e-9,
                "{context}: trim {c:?}"
            );
            if let Some(leader) = c.leader() {
                let video = t
                    .clip(leader)
                    .unwrap_or_else(|| panic!("{context}: {c:?} lost its video"));
                // Everything here starts in sync, so the same footage must stay lined up.
                let (a, b) = (
                    video.start - video.trim_start / video.speed,
                    c.start - c.trim_start / c.speed,
                );
                assert!((a - b).abs() < 1e-5, "{context}: out of sync by {}", a - b);
            }
        }
        for j in &track.transitions {
            let (from, to) = (track.clip(&j.from).unwrap(), track.clip(&j.to).unwrap());
            let (start, end) = j
                .span(track)
                .unwrap_or_else(|| panic!("{context}: {j:?} has no overlap"));
            assert!(
                from.start < to.start && from.end() <= to.end() + 1e-5,
                "{context}: {j:?} out of order"
            );
            let next = track
                .transitions
                .iter()
                .find(|n| n.from == j.to)
                .and_then(|n| n.span(track));
            assert!(
                next.is_none_or(|(s, _)| s >= end - 1e-5),
                "{context}: transitions collide at {start}"
            );
        }
    }
    let mut ids: Vec<_> = t
        .tracks
        .iter()
        .flat_map(|t| &t.clips)
        .map(|c| &c.id)
        .collect();
    let count = ids.len();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), count, "{context}: duplicate ids");
}

#[test]
fn random_edits_never_break_the_timeline() {
    let mut succeeded = [0; 12];
    for seed in 1..=400u64 {
        let mut r = Random(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let video: Vec<_> = (0..4)
            .map(|i| clip(&format!("v{i}"), i as f64 * 6.0, 6.0))
            .collect();
        let audio = video
            .iter()
            .map(|v| sound(&format!("s-{}", v.id), v))
            .collect();
        let mut t = timeline(video, audio);
        for step in 0..40 {
            let ids: Vec<String> = t.tracks[0].clips.iter().map(|c| c.id.clone()).collect();
            if ids.is_empty() {
                break;
            }
            let id = ids[r.pick(ids.len())].clone();
            let other = ids[r.pick(ids.len())].clone();
            let c = t.clip(&id).unwrap().clone();
            let inside = c.start + r.unit() * c.duration();
            let near_clip = c.start + (r.unit() - 0.3) * 12.0;
            let edge = if r.unit() < 0.5 {
                Edge::Start
            } else {
                Edge::End
            };
            let before = t.clone();
            let op = r.pick(12);
            let ok = match op {
                0 => t.split(&id, inside).is_ok(),
                1 => t.trim(&id, edge, near_clip).is_ok(),
                2 => t.move_clip(&id, near_clip, None, r.unit() < 0.5).is_ok(),
                3 => t.set_speed(&id, speed(0.5 + r.unit() * 2.5)).is_ok(),
                4 => t.freeze_frame(&id, inside, 1.0).is_ok(),
                5 => t.duplicate(std::slice::from_ref(&id)).is_ok(),
                6 => t.delete(&[&id]).is_ok(),
                7 => t.close_gaps("v", None).is_ok(),
                8 => t
                    .set_transition(
                        &id,
                        &other,
                        TransitionKind::Crossfade,
                        Easing::Linear,
                        r.unit() * 2.0,
                    )
                    .is_ok(),
                9 => t.duplicate(&[id.clone(), other]).is_ok(),
                10 => {
                    let copied = t.copy(&[id.clone(), other]).unwrap();
                    t.delete(&[&id]).unwrap();
                    t.paste(&copied, inside, InTheWay::Keep).is_ok()
                }
                _ => {
                    let a = c.trim_start + r.unit() * 3.0;
                    t.tighten_clip(&id, &[(a, a + 1.0)], Tighten::default())
                        .is_ok()
                }
            };
            succeeded[op] += ok as usize;
            let context = format!("seed {seed} step {step} op {op}");
            if !ok {
                assert_eq!(t, before, "{context}: a failed edit changed something");
            }
            check_valid(&t, &context);
        }
    }
    assert!(
        succeeded.iter().all(|n| *n > 50),
        "some edits were barely tried: {succeeded:?}"
    );
}

#[test]
fn media_goes_after_the_last_clip_on_a_track() {
    let mut t = Timeline::default();
    let video = t.add_track(TrackKind::Video, "Talk");
    let sound = t.add_track(TrackKind::Audio, "Music");
    let first = t.append_clip(&video, "a.mp4", 4.0).unwrap();
    t.move_clip(&first, 1.0, None, false).unwrap();
    let second = t.append_clip(&video, "b.mp4", 2.5).unwrap();
    let clip = t.clip(&second).unwrap();
    assert_eq!((clip.start, clip.end()), (5.0, 7.5));
    assert_eq!((clip.file.as_str(), clip.media_duration), ("b.mp4", 2.5));
    assert_eq!(t.tracks[0].name, "Talk");
    // New tracks go behind the ones already there.
    assert_eq!(t.tracks[1].id, sound);
    assert_eq!(t.duration(), 7.5);
}

#[test]
fn media_is_refused_where_it_cannot_go() {
    let mut t = Timeline::default();
    let video = t.add_track(TrackKind::Video, "Talk");
    let text = t.add_track(TrackKind::Graphics, "Titles");
    for length in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        assert_eq!(
            t.append_clip(&video, "a.mp4", length),
            Err(EditError::InvalidValue)
        );
    }
    assert_eq!(
        t.append_clip(&text, "a.mp4", 1.0),
        Err(EditError::WrongTrackKind)
    );
    assert_eq!(
        t.append_clip("x", "a.mp4", 1.0),
        Err(EditError::TrackNotFound)
    );
    t.tracks[0].locked = true;
    assert_eq!(
        t.append_clip(&video, "a.mp4", 1.0),
        Err(EditError::TrackLocked)
    );
    assert!(t.tracks[0].clips.is_empty());
}

#[test]
fn settings_are_checked_and_change_only_their_clip() {
    let before = timeline(
        vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)],
        vec![clip("s", 0.0, 4.0)],
    );
    let mut t = before.clone();
    t.set_clip("a", ClipSetting::Volume(0.5)).unwrap();
    t.set_clip("a", ClipSetting::FadeOut(1.0)).unwrap();
    t.set_clip("a", ClipSetting::Rotation(Rotation::Half))
        .unwrap();
    let a = t.clip("a").unwrap();
    near(a.gain_at(3.5), 0.25);
    assert_eq!(a.rotation, Rotation::Half);
    assert_eq!(t.clip("b"), before.clip("b"));

    let mut t = before.clone();
    let empty = Placement::FULL.scaled(0.0);
    for bad in [
        ClipSetting::Volume(2.5),
        ClipSetting::Volume(f64::NAN),
        ClipSetting::FadeIn(-1.0),
        ClipSetting::Placement(empty),
    ] {
        assert_eq!(t.set_clip("a", bad), Err(EditError::InvalidValue));
    }
    t.set_clip("s", ClipSetting::FadeIn(1.0)).unwrap();
    assert_eq!(
        t.set_clip("s", ClipSetting::FlipH(true)),
        Err(EditError::NotVideo)
    );
    t.tracks[0].locked = true;
    assert_eq!(
        t.set_clip("a", ClipSetting::Volume(1.0)),
        Err(EditError::TrackLocked)
    );
}

#[test]
fn zooms_stay_in_order_inside_the_clip_and_apart() {
    let mut t = timeline(vec![clip("a", 0.0, 10.0)], vec![]);
    let zoom = |time: f64, t: &Timeline| Zoom::around(time, t.clip("a").unwrap());
    let late = zoom(8.0, &t);
    assert_eq!((late.start, late.end), (7.5, 9.5));
    assert_eq!(t.add_zoom("a", late.clone()), Ok(0));
    assert_eq!(t.add_zoom("a", zoom(1.0, &t)), Ok(0));
    assert_eq!(t.add_zoom("a", zoom(7.0, &t)), Err(EditError::ZoomsOverlap));
    // Straight after another is fine, and moving one can change the order.
    let moved = Zoom {
        start: 9.5,
        end: 10.0,
        ..late.clone()
    };
    assert_eq!(t.set_zoom("a", 0, moved), Ok(1));
    let outside = Zoom { end: 10.5, ..late };
    assert_eq!(t.set_zoom("a", 0, outside), Err(EditError::OutsideClip));
    assert_eq!(t.clip("a").unwrap().zooms.len(), 2);
    t.remove_zoom("a", 0).unwrap();
    assert_eq!(t.clip("a").unwrap().zooms[0].start, 9.5);
    assert_eq!(t.remove_zoom("a", 1), Err(EditError::ZoomNotFound));

    // In a clip shorter than a zoom usually is, it takes the whole clip.
    let short = Zoom::around(0.9, &clip("b", 0.0, 1.0));
    assert_eq!((short.start, short.end), (0.0, 1.0));
}

#[test]
fn sizes_are_measured_against_the_picture_that_fits() {
    let (wide, frame) = ((1920.0, 1080.0), (1080, 1920));
    near(Placement::FULL.scale(wide, frame), 100.0);
    near(Placement::FULL.scaled(40.0).scale(wide, frame), 40.0);
    // A box the picture does not fill is as large as the picture in it.
    let tall_box = Placement {
        width: 50.0,
        ..Placement::FULL
    };
    near(tall_box.scale(wide, frame), 50.0);
    let filling = Placement::filling(wide, frame);
    assert!((316.0..316.3).contains(&filling.scale(wide, frame)));
    assert_eq!(Placement::filling(wide, (1280, 720)), Placement::FULL);
}

#[test]
fn effects_are_set_within_their_limits_on_video_only() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0)], vec![]);
    let owner = EffectOwner::Clip("a".into());
    t.set_effects(&owner, |e| {
        e.switch(EffectKind::Glitch, true);
        e.glitch.params.amount = 7.0;
        e.glitch.params.blocks = f32::NAN;
        e.posterize.params.levels = 1;
    })
    .unwrap();
    let (effects, windows) = owner.of(&t).unwrap();
    assert!(effects.is_on(EffectKind::Glitch) && !effects.is_on(EffectKind::Posterize));
    assert_eq!(effects.glitch.params.amount, 1.0);
    assert_eq!(effects.glitch.params.blocks, 0.5);
    assert_eq!(effects.posterize.params.levels, 2);
    assert!(windows.is_empty());

    let track = EffectOwner::Track(t.tracks[0].id.clone());
    t.set_effects(&track, |e| e.switch(EffectKind::Vhs, true))
        .unwrap();
    assert!(t.tracks[0].effects.vhs.enabled);
    t.tracks[0].locked = true;
    assert_eq!(t.set_effects(&track, |_| ()), Err(EditError::TrackLocked));
    t.tracks[0].locked = false;
    t.tracks[0].kind = TrackKind::Audio;
    assert_eq!(t.set_effects(&owner, |_| ()), Err(EditError::NotVideo));
    let gone = EffectOwner::Clip("gone".into());
    assert_eq!(t.set_effects(&gone, |_| ()), Err(EditError::ClipNotFound));
}

#[test]
fn effect_windows_can_be_added_changed_and_removed() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0)], vec![]);
    let owner = EffectOwner::Clip("a".into());
    t.add_effect_window(&owner, window(1.0, 2.0)).unwrap();
    t.set_effect_window(&owner, 0, window(1.0, 3.0)).unwrap();
    assert_eq!(owner.of(&t).unwrap().1, [window(1.0, 3.0)]);
    let wrong = [window(2.0, 2.0), window(-1.0, 2.0), window(0.0, f64::NAN)];
    for wrong in wrong {
        assert_eq!(
            t.set_effect_window(&owner, 0, wrong.clone()),
            Err(EditError::InvalidValue)
        );
        assert_eq!(
            t.add_effect_window(&owner, wrong),
            Err(EditError::InvalidValue)
        );
    }
    assert_eq!(
        t.set_effect_window(&owner, 1, window(0.0, 1.0)),
        Err(EditError::WindowNotFound)
    );
    t.remove_effect_window(&owner, 0).unwrap();
    assert_eq!(
        t.remove_effect_window(&owner, 0),
        Err(EditError::WindowNotFound)
    );
}

#[test]
fn a_clip_can_turn_down_an_effect_of_its_track() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0)], vec![]);
    let track = EffectOwner::Track(t.tracks[0].id.clone());
    let own = EffectOwner::Clip("a".into());
    let shake = |e: &mut Effects| e.switch(EffectKind::Motion, true);
    t.set_effects(&track, shake).unwrap();
    assert_eq!(look(&t, 1.0).unwrap().3, [(EffectKind::Motion, 1.0)]);
    t.set_effects(&own, |e| {
        shake(e);
        e.motion.params.shake = 0.0;
    })
    .unwrap();
    assert_eq!(look(&t, 1.0).unwrap().3, []);
}

#[test]
fn effects_keep_moving_while_a_frame_is_held() {
    let mut t = timeline(vec![clip("a", 0.0, 4.0)], vec![]);
    t.freeze_frame("a", 2.0, 3.0).unwrap();
    let time = |at: f64| match &PreparedTimeline::new(&t).frame_at(at).layers[0] {
        Layer::Picture(p) => p.effect_time,
        _ => unreachable!(),
    };
    assert!((time(4.0) - time(3.0) - 1.0).abs() < 1e-9);
}

#[test]
fn copies_stay_as_they_were_and_keep_their_links() {
    let (a, b) = (clip("a", 1.0, 4.0), clip("b", 5.0, 4.0));
    let mut t = timeline(vec![a.clone(), b], vec![sound("s", &a)]);
    t.set_transition("a", "b", TransitionKind::WipeUp, Easing::Linear, 1.0)
        .unwrap();
    let ids = |ids: &[&str]| -> Vec<String> { ids.iter().map(|s| s.to_string()).collect() };
    let copied = t.copy(&ids(&["b", "a"])).unwrap();
    t.delete(&["a", "b"]).unwrap();
    assert_eq!(t.duration(), 0.0);

    let pasted = t.paste(&copied, 10.0, InTheWay::Keep).unwrap();
    assert_eq!(pasted.len(), 3);
    assert_eq!(spans(&t, 0), [(10.0, 14.0), (13.0, 17.0)]);
    assert_eq!(spans(&t, 1), [(10.0, 14.0)]);
    let video = &t.tracks[0];
    assert_eq!(video.transitions[0].kind, TransitionKind::WipeUp);
    assert_eq!(t.tracks[1].clips[0].leader(), Some(&video.clips[0].id));

    // Sound copied by itself is its own clip.
    let sound = t.tracks[1].clips[0].id.clone();
    let alone = t.copy(&[sound]).unwrap();
    let pasted = t.paste(&alone, 0.0, InTheWay::Keep).unwrap();
    let clip = t.clip(&pasted[0]).unwrap();
    assert!(clip.linked_clip.is_none() && !clip.locked);
    assert!(t.copy(&ids(&["gone"])).is_none());
    let bad = t.paste(&copied, -1.0, InTheWay::Keep);
    assert_eq!(bad, Err(EditError::InvalidValue));
}

#[test]
fn copies_go_to_another_track_when_theirs_is_not_there() {
    let mut t = timeline(vec![clip("v", 0.0, 4.0)], vec![clip("m", 0.0, 4.0)]);
    let copied = t.copy(&["v".into(), "m".into()]).unwrap();
    // The audio track can take its clip, the video track cannot.
    t.tracks[0].locked = true;
    t.paste(&copied, 5.0, InTheWay::Keep).unwrap();
    assert_eq!(t.tracks.len(), 3);
    assert_eq!(t.tracks[2].kind, TrackKind::Video);
    assert_eq!(spans(&t, 2), [(5.0, 9.0)]);
    assert_eq!(spans(&t, 1), [(0.0, 4.0), (5.0, 9.0)]);
    // In another project nothing is known.
    let mut other = Timeline::default();
    other.paste(&copied, 0.0, InTheWay::Keep).unwrap();
    assert_eq!(other.tracks.len(), 2);
}

#[test]
fn duplicating_makes_room_for_the_copies() {
    let clips = vec![
        clip("a", 0.0, 4.0),
        clip("b", 4.0, 2.0),
        clip("c", 8.0, 2.0),
    ];
    let mut t = timeline(clips, vec![]);
    let copies = t.duplicate(&["a".into()]).unwrap();
    assert_eq!(t.clip(&copies[0]).unwrap().start, 4.0);
    // The gap before c stays.
    let start = |t: &Timeline, id: &str| t.clip(id).unwrap().start;
    assert_eq!((start(&t, "b"), start(&t, "c")), (8.0, 12.0));

    // With a transition the copy goes after both clips.
    t.set_transition("b", "c", TransitionKind::Push, Easing::Linear, 1.0)
        .unwrap();
    let end = t.clip("c").unwrap().end();
    let copies = t.duplicate(&["b".into()]).unwrap();
    assert_eq!(start(&t, &copies[0]), end);
    assert_eq!(t.tracks[0].transitions.len(), 1);

    t.tracks[0].locked = true;
    let refused = t.duplicate(&["b".into()]);
    assert_eq!(refused, Err(EditError::TrackLocked));
}

#[test]
fn a_file_made_again_takes_the_place_of_the_old_one() {
    let start = || {
        let of = |file: &str, clip: Clip| Clip {
            file: file.into(),
            ..clip
        };
        let whole = of("old", clip("whole", 0.0, 5.0));
        let part = Clip {
            trim_start: 3.0,
            trim_end: 4.5,
            ..of("old", clip("part", 8.0, 5.0))
        };
        let video = vec![whole.clone(), of("other", clip("other", 5.0, 3.0)), part];
        let mut locked = track(
            "locked",
            TrackKind::Video,
            vec![of("old", clip("l", 0.0, 5.0))],
        );
        locked.locked = true;
        Timeline {
            tracks: vec![
                track("v", TrackKind::Video, video),
                track("a", TrackKind::Audio, vec![sound("sound", &whole)]),
                locked,
            ],
            ..Timeline::default()
        }
    };
    let part = |t: &Timeline, id: &str| {
        let c = t.clip(id).unwrap();
        (c.file.clone(), c.start, c.trim_start, c.trim_end)
    };

    let mut longer = start();
    assert_eq!(longer.swap_footage("old", "new", 7.0, None), Ok(3));
    assert_eq!(part(&longer, "whole"), ("new".into(), 0.0, 0.0, 7.0));
    assert_eq!(part(&longer, "sound"), ("new".into(), 0.0, 0.0, 7.0));
    assert_eq!(part(&longer, "other"), ("other".into(), 7.0, 0.0, 3.0));
    assert_eq!(part(&longer, "part"), ("new".into(), 10.0, 3.0, 4.5));
    assert_eq!(part(&longer, "l").0, "old");

    // What is no longer in the file is taken from before it.
    let mut shorter = start();
    shorter.swap_footage("old", "new", 4.0, None).unwrap();
    assert_eq!(part(&shorter, "part"), ("new".into(), 7.0, 2.5, 4.0));

    let mut one = start();
    assert_eq!(one.swap_footage("old", "new", 5.0, Some("whole")), Ok(2));
    assert_eq!(part(&one, "part").0, "old");
    assert_eq!(part(&one, "sound").0, "new");
    let locked = one.swap_footage("old", "new", 5.0, Some("l"));
    assert_eq!(locked, Err(EditError::TrackLocked));
}

#[test]
fn several_clips_move_together() {
    let video = clip("b", 4.0, 2.0);
    let mut t = timeline(
        vec![clip("a", 1.0, 2.0), video.clone()],
        vec![sound("s", &video)],
    );
    t.tracks.push(Track {
        overlays: vec![Overlay {
            id: "title".into(),
            start: 3.0,
            end: 5.0,
            ..Overlay::default()
        }],
        ..track("g", TrackKind::Graphics, vec![])
    });
    let ids: Vec<String> = ["a", "b", "title", "s"].map(String::from).into();
    assert_eq!(t.move_together(&ids, 2.0), Ok(2.0));
    assert_eq!(spans(&t, 0), [(3.0, 5.0), (6.0, 8.0)]);
    // The sound does not move twice.
    assert_eq!(spans(&t, 1), [(6.0, 8.0)]);
    assert_eq!(t.span_of("title"), Some((5.0, 7.0)));
    // All stop when the first one is at the start.
    assert_eq!(t.move_together(&ids, -9.0), Ok(-3.0));
    assert_eq!(spans(&t, 0), [(0.0, 2.0), (3.0, 5.0)]);

    t.tracks[2].locked = true;
    let before = t.clone();
    assert_eq!(t.move_together(&ids, 1.0), Err(EditError::TrackLocked));
    assert_eq!(t, before);
}

#[test]
fn a_smaller_copy_changes_nothing_but_the_file() {
    let mut zoomed = clip("a", 0.0, 4.0);
    zoomed.file = "big.mp4".into();
    zoomed.trim_start = 1.0;
    zoomed.zooms = vec![Zoom::around(2.0, &zoomed)];
    let mut t = timeline(vec![zoomed, clip("b", 4.0, 2.0)], vec![]);
    let key = |t: &Timeline| {
        let clip = &t.tracks[0].clips[0];
        t.tracks[0].zoomed_part(clip, &clip.zooms[0]).unwrap().key
    };
    t.tracks[0].clips[0].sharp = vec![ave_core::sharp::SharpCopy {
        files: vec![],
        delay: 0.0,
        width: 10,
        height: 10,
        of: key(&t),
    }];
    let before = t.clone();
    assert_eq!(t.use_copy("big.mp4", "small.mp4", 3.95), 1);
    let now = &t.tracks[0].clips[0];
    assert_eq!((now.file.as_str(), now.media_duration), ("small.mp4", 4.0));
    assert_eq!(spans(&t, 0), spans(&before, 0));
    // The sharper copy of the zoom is still used.
    assert_eq!(now.sharp[0].of, key(&t));
    assert_ne!(now.sharp[0].of, before.tracks[0].clips[0].sharp[0].of);
}

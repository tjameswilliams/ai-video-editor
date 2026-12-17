//! Checks the port against values computed by the original app's own code.
//! See `tools/generate-fixtures.ts`.

use std::sync::LazyLock;

use ave_core::easing::Easing;
use ave_core::effects::{EffectKind, EffectWindow, effect_strength};
use ave_core::markers::USUAL_COLOR;
use ave_core::model::{Clip, Marker, Rotation, Timeline, Track, TransitionKind};
use ave_core::time::SpeedProfile;
use ave_core::zoom::{ObjectTrack, PreparedZoom, TrackPoint, Zoom, default_smoothing, view_at};
use serde_json::Value;

static LEGACY: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("fixtures/legacy.json")).unwrap());

fn cases(name: &str) -> impl Iterator<Item = (usize, &'static Value)> {
    LEGACY[name].as_array().unwrap().iter().enumerate()
}

fn num(v: &Value) -> f64 {
    v.as_f64()
        .unwrap_or_else(|| panic!("expected a number, got {v}"))
}

fn list(v: &Value) -> &Vec<Value> {
    v.as_array().unwrap()
}

#[track_caller]
fn assert_close(actual: f64, expected: f64, tolerance: f64, what: std::fmt::Arguments) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{what}: got {actual}, the original app gives {expected}"
    );
}

#[test]
fn speed_and_ramps() {
    for (i, case) in cases("speed") {
        let profile = SpeedProfile::new(
            num(&case["raw"]),
            num(&case["speed"]),
            num(&case["rampIn"]),
            num(&case["rampOut"]),
        );
        assert_close(
            profile.output_duration(),
            num(&case["effective"]),
            1e-6,
            format_args!("duration, case {i}"),
        );
        for s in list(&case["samples"]) {
            assert_close(
                profile.to_output(num(&s["source"])),
                num(&s["toOutput"]),
                1e-6,
                format_args!("to_output, case {i}"),
            );
            assert_close(
                profile.to_source(num(&s["output"])),
                num(&s["toSource"]),
                1e-5,
                format_args!("to_source, case {i}"),
            );
        }
    }
}

#[test]
fn zooms_fixed_and_tracked() {
    for (i, case) in cases("zooms") {
        let (timing, row) = (&case["timing"], &case["row"]);
        let flag = |name: &str| timing[name].as_bool().unwrap();
        let clip = Clip {
            trim_start: num(&timing["trimStart"]),
            trim_end: num(&timing["trimEnd"]),
            speed: num(&timing["speed"]),
            speed_ramp_in: num(&timing["speedRampIn"]),
            speed_ramp_out: num(&timing["speedRampOut"]),
            reverse: flag("reverse"),
            flip_h: flag("flipH"),
            flip_v: flag("flipV"),
            rotation: match timing["rotation"].as_i64().unwrap() {
                90 => Rotation::Clockwise90,
                180 => Rotation::Half,
                270 => Rotation::Clockwise270,
                _ => Rotation::None,
            },
            ..Clip::default()
        };
        let track = row["points"].as_array().map(|points| ObjectTrack {
            points: points
                .iter()
                .map(|p| TrackPoint {
                    time: num(&p[0]),
                    x: num(&p[1]),
                    y: num(&p[2]),
                    width: num(&p[3]),
                    height: num(&p[4]),
                })
                .collect(),
            fill: row["trackFill"].as_f64(),
            smoothing: row["trackSmoothing"]
                .as_f64()
                .unwrap_or_else(default_smoothing),
        });
        let zoom = Zoom {
            start: num(&row["startTime"]),
            end: num(&row["endTime"]),
            ramp_in: num(&row["transitionIn"]),
            ramp_out: num(&row["transitionOut"]),
            x: num(&row["targetX"]),
            y: num(&row["targetY"]),
            scale: num(&row["scale"]),
            easing: serde_json::from_value(row["easing"].clone()).unwrap(),
            track,
        };
        let zooms = [PreparedZoom::new(&zoom, &clip)];
        for s in list(&case["samples"]) {
            let t = num(&s["t"]);
            let view = view_at(&zooms, t);
            assert_close(
                view.scale,
                num(&s["scale"]),
                1e-6,
                format_args!("scale, case {i} at {t}"),
            );
            assert_close(
                view.x,
                num(&s["x"]),
                1e-6,
                format_args!("x, case {i} at {t}"),
            );
            assert_close(
                view.y,
                num(&s["y"]),
                1e-6,
                format_args!("y, case {i} at {t}"),
            );
        }
    }
}

#[test]
fn effect_windows() {
    for (i, case) in cases("windows") {
        let windows: Vec<EffectWindow> = list(&case["windows"])
            .iter()
            .map(|w| EffectWindow {
                effect: serde_json::from_value(w["effect"].clone()).unwrap(),
                start: num(&w["startTime"]),
                end: num(&w["endTime"]),
                ramp_in: w["transitionIn"].as_f64().unwrap_or(0.5),
                ramp_out: w["transitionOut"].as_f64().unwrap_or(0.5),
                easing: serde_json::from_value(w["easing"].clone()).unwrap(),
            })
            .collect();
        for s in list(&case["samples"]) {
            let strength = effect_strength(&windows, EffectKind::Glitch, num(&s["t"]));
            assert_close(
                strength,
                num(&s["strength"]),
                1e-9,
                format_args!("strength, case {i} at {}", s["t"]),
            );
        }
    }
}

/// The original app left the editor timeline alone and shifted everything at
/// export. Here the timeline itself moves, and must land in the same place.
#[test]
fn transitions_match_the_original_export() {
    for (i, case) in cases("transitions") {
        let mut start = 0.0;
        let clips = list(&case["durations"]).iter().enumerate().map(|(n, d)| {
            let clip = Clip {
                id: format!("c{n}"),
                start,
                trim_end: num(d),
                ..Clip::default()
            };
            start += num(d);
            clip
        });
        let clips: Vec<Clip> = clips.collect();
        let items = list(&case["items"]);
        let markers = items.iter().map(|m| Marker {
            id: String::new(),
            name: String::new(),
            time: num(&m["at"]),
            color: USUAL_COLOR,
        });
        let mut timeline = Timeline {
            markers: markers.collect(),
            tracks: vec![Track {
                clips,
                ..Track::default()
            }],
            ..Timeline::default()
        };
        for t in list(&case["transitions"]) {
            let n = t["after"].as_u64().unwrap();
            let wanted = num(&t["duration"]);
            let used = timeline
                .set_transition(
                    &format!("c{n}"),
                    &format!("c{}", n + 1),
                    TransitionKind::Crossfade,
                    Easing::Linear,
                    wanted,
                )
                .unwrap();
            assert_close(
                used,
                wanted,
                1e-9,
                format_args!("transition length, case {i}"),
            );
        }
        for (n, expected) in list(&case["clipStarts"]).iter().enumerate() {
            assert_close(
                timeline.tracks[0].clips[n].start,
                num(expected),
                1e-6,
                format_args!("clip {n}, case {i}"),
            );
        }
        for (n, item) in items.iter().enumerate() {
            assert_close(
                timeline.markers[n].time,
                num(&item["rendered"]),
                1e-6,
                format_args!("item {n}, case {i}"),
            );
        }
        assert_close(
            timeline.duration(),
            num(&case["total"]),
            1e-6,
            format_args!("total length, case {i}"),
        );
    }
}

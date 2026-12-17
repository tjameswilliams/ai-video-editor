//! Draws graphics over a frame and checks where they end up.

use std::sync::Arc;

use ave_core::model::{Overlay, Placement, Timeline, Track, TrackKind};
use ave_core::overlays::{Motion, MotionKind};
use ave_core::plan::PreparedTimeline;
use ave_media::nv12_frame;
use ave_render::{Pictures, Renderer, unsupported};
use serde_json::json;

const WIDTH: u32 = 320;
const HEIGHT: u32 = 180;

/// A red box in the middle, half as wide and high as the frame.
fn red_box() -> Overlay {
    shape(json!({"fillColor": "#ff0000", "strokeWidth": 0, "borderRadius": 0}))
}

fn shape(properties: serde_json::Value) -> Overlay {
    Overlay {
        id: "box".into(),
        component: "shape.rect".into(),
        properties: properties.as_object().unwrap().clone(),
        end: 10.0,
        placement: Placement {
            x: 50.0,
            y: 50.0,
            width: 50.0,
            height: 50.0,
        },
        ..Overlay::default()
    }
}

fn with(overlays: Vec<Overlay>) -> Timeline {
    Timeline {
        tracks: vec![Track {
            kind: TrackKind::Graphics,
            overlays,
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

/// Brightness from 0 to 1 at each of some places in the frame.
fn brightness(renderer: &mut Renderer, t: &Timeline, time: f64, at: &[(u32, u32)]) -> Vec<f64> {
    let prepared = PreparedTimeline::new(t);
    let pending = renderer.draw(&prepared.frame_at(time), &|_| None);
    let mut out = nv12_frame(WIDTH, HEIGHT);
    pending.read_into(&mut out).unwrap();
    let stride = out.stride(0);
    let luma = |(x, y): &(u32, u32)| out.data(0)[*y as usize * stride + *x as usize];
    let value = |p| (f64::from(luma(p)) - 16.0) / 219.0;
    at.iter().map(value).collect()
}

fn new_renderer() -> Renderer {
    Renderer::new(WIDTH, HEIGHT).unwrap()
}

#[track_caller]
fn near(found: &[f64], expected: &[f64]) {
    let close = found
        .iter()
        .zip(expected)
        .all(|(a, b)| (a - b).abs() < 0.01);
    assert!(close, "{found:?} is not {expected:?}");
}

const RED: f64 = 0.2126;

#[test]
fn a_graphic_has_sharp_edges_where_it_was_put() {
    let t = with(vec![red_box()]);
    let at = [
        (79, 90),
        (80, 90),
        (239, 90),
        (240, 90),
        (160, 44),
        (160, 45),
    ];
    let found = brightness(&mut new_renderer(), &t, 5.0, &at);
    near(&found, &[0.0, RED, RED, 0.0, 0.0, RED]);
}

#[test]
fn graphics_turn_fade_and_slide() {
    let mut renderer = new_renderer();
    // Turned a quarter, it is 90 wide and 160 high.
    let turned = with(vec![Overlay {
        rotation: 90.0,
        ..red_box()
    }]);
    let at = [(114, 90), (116, 90), (204, 90), (206, 90), (160, 12)];
    near(
        &brightness(&mut renderer, &turned, 5.0, &at),
        &[0.0, RED, RED, 0.0, RED],
    );

    let half = with(vec![Overlay {
        opacity: 0.5,
        ..red_box()
    }]);
    near(
        &brightness(&mut renderer, &half, 5.0, &[(160, 90)]),
        &[RED / 2.0],
    );

    // Half way in, it is a quarter of 30% of its width to the left: 12 pixels.
    let arriving = with(vec![Overlay {
        enter: Motion {
            kind: MotionKind::Left,
            seconds: 1.0,
        },
        ..red_box()
    }]);
    let at = [(66, 90), (70, 90), (225, 90), (230, 90)];
    let faded = RED / 2.0;
    near(
        &brightness(&mut renderer, &arriving, 0.5, &at),
        &[0.0, faded, faded, 0.0],
    );
    assert_eq!(brightness(&mut renderer, &arriving, 0.0, &at), [0.0; 4]);
}

#[test]
fn later_graphics_are_in_front_and_changes_show() {
    let mut renderer = new_renderer();
    let white = Overlay {
        id: "white".into(),
        ..shape(json!({"fillColor": "#ffffff", "strokeWidth": 0, "borderRadius": 0}))
    };
    let mut t = with(vec![red_box(), white]);
    near(&brightness(&mut renderer, &t, 5.0, &[(160, 90)]), &[1.0]);
    t.tracks[0].overlays.swap(0, 1);
    near(&brightness(&mut renderer, &t, 5.0, &[(160, 90)]), &[RED]);
    // The same graphic with another color is drawn again.
    t.tracks[0].overlays[1]
        .properties
        .insert("fillColor".into(), json!("#00ff00"));
    near(&brightness(&mut renderer, &t, 5.0, &[(160, 90)]), &[0.7152]);
    t.tracks[0].overlays.clear();
    near(&brightness(&mut renderer, &t, 5.0, &[(160, 90)]), &[0.0]);
}

#[test]
fn picture_files_come_from_the_project() {
    let folder = tempfile::tempdir().unwrap();
    // One gray pixel, as plain as a file can be.
    let mut bmp =
        b"BM\x3a\0\0\0\0\0\0\0\x36\0\0\0\x28\0\0\0\x01\0\0\0\x01\0\0\0\x01\0\x18\0".to_vec();
    bmp.resize(54, 0);
    bmp.extend([128, 128, 128, 0]);
    std::fs::write(folder.path().join("gray.bmp"), bmp).unwrap();
    let picture = Overlay {
        component: "image.basic".into(),
        ..shape(json!({"src": "gray.bmp", "fit": "fill"}))
    };
    let t = with(vec![picture]);
    let mut renderer = new_renderer();
    near(&brightness(&mut renderer, &t, 5.0, &[(160, 90)]), &[0.0]);
    let root = folder.path().to_path_buf();
    renderer.use_pictures(Pictures::new(Arc::new(move |file| root.join(file))));
    let found = brightness(&mut renderer, &t, 5.0, &[(160, 90), (10, 10)]);
    near(&found, &[128.0 / 255.0, 0.0]);
}

#[test]
fn only_unknown_graphics_are_reported() {
    let mut odd = red_box();
    odd.component = "my.own".into();
    let mut t = with(vec![red_box(), odd.clone(), odd]);
    assert_eq!(unsupported(&t), ["the graphic \u{201c}my.own\u{201d}"]);
    // It is left out, and the rest is drawn.
    let found = brightness(&mut new_renderer(), &t, 5.0, &[(160, 90)]);
    near(&found, &[RED]);
    t.tracks[0].visible = false;
    assert!(unsupported(&t).is_empty());
}

fn scripted(source: &str) -> Overlay {
    Overlay {
        id: "script".into(),
        component: "script".into(),
        ..shape(json!({"$script": source, "$name": "Intro"}))
    }
}

#[test]
fn scripts_are_drawn_and_move() {
    let source = r##"
        const SETTINGS = [#{ key: "color", type: "color", value: "#ff0000" }];
        fn render(ctx) {
            row(#{ width: ctx.width * ctx.progress, height: "100%", background: ctx.settings.color })
        }"##;
    let mut t = with(vec![scripted(source)]);
    assert!(unsupported(&t).is_empty());
    let mut renderer = new_renderer();
    // It covers the middle half, so a quarter of the way in it reaches 120.
    let places = [(100, 90), (140, 90), (220, 90), (300, 90)];
    let found = brightness(&mut renderer, &t, 2.5, &places);
    near(&found, &[RED, 0.0, 0.0, 0.0]);
    let found = brightness(&mut renderer, &t, 5.0, &places);
    near(&found, &[RED, RED, 0.0, 0.0]);
    let properties = &mut t.tracks[0].overlays[0].properties;
    properties.insert("color".into(), "#ffffff".into());
    near(
        &brightness(&mut renderer, &t, 9.99, &places),
        &[1.0, 1.0, 1.0, 0.0],
    );
}

#[test]
fn broken_scripts_are_reported_and_left_out() {
    let late = "fn render(ctx) {\nif ctx.time > 6 { oops() } else { [] }\n}";
    for (source, line) in [
        ("fn render(ctx) {\noops()\n}", 2),
        (late, 2),
        ("fn render(", 1),
    ] {
        let t = with(vec![red_box(), scripted(source)]);
        let problems = unsupported(&t);
        assert_eq!(problems.len(), 1);
        let start = format!("the graphic \u{201c}Intro\u{201d} (Line {line}: ");
        assert!(problems[0].starts_with(&start), "{problems:?}");
        near(
            &brightness(&mut new_renderer(), &t, 9.0, &[(160, 90)]),
            &[RED],
        );
    }
}

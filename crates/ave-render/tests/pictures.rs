//! Draws small frames on the GPU and checks them against known pictures.

use std::path::PathBuf;
use std::sync::Arc;

use ave_core::easing::Easing;
use ave_core::model::{Clip, Placement, Rotation, Timeline, Track, Transition, TransitionKind};
use ave_core::plan::PreparedTimeline;
use ave_core::zoom::Zoom;
use ave_media::{FrameReader, RawFrame, VideoFrame, nv12_frame};
use ave_render::Renderer;

const WIDTH: usize = 64;
const HEIGHT: usize = 36;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn load(name: &str) -> Arc<VideoFrame> {
    let mut reader = FrameReader::open(&fixture(name)).unwrap();
    reader.frame_at(0.0).unwrap()
}

/// Brightness, then the two colors, without padding.
#[derive(Clone, PartialEq)]
struct Planes([Vec<u8>; 3]);

impl Planes {
    fn of_source(frame: &VideoFrame) -> Self {
        Self(
            [
                (0, WIDTH, HEIGHT),
                (1, WIDTH / 2, HEIGHT / 2),
                (2, WIDTH / 2, HEIGHT / 2),
            ]
            .map(|(plane, width, height)| {
                let (data, stride) = frame.plane(plane);
                let rows = (0..height).flat_map(|y| &data[y * stride..][..width]);
                rows.copied().collect()
            }),
        )
    }

    fn of_output(frame: &RawFrame) -> Self {
        let rows = |plane: usize, height: usize| {
            let stride = frame.stride(plane);
            let rows = (0..height).flat_map(move |y| &frame.data(plane)[y * stride..][..WIDTH]);
            rows.copied().collect::<Vec<u8>>()
        };
        let colors = rows(1, HEIGHT / 2);
        let color = |i: usize| colors.iter().skip(i).step_by(2).copied().collect();
        Self([rows(0, HEIGHT), color(0), color(1)])
    }

    fn of_raw(data: &[u8]) -> Self {
        let (luma, colors) = data.split_at(WIDTH * HEIGHT);
        let (u, v) = colors.split_at(WIDTH * HEIGHT / 4);
        Self([luma.into(), u.into(), v.into()])
    }

    fn luma(&self, x: usize, y: usize) -> u8 {
        self.0[0][y * WIDTH + x]
    }

    /// Largest and average difference in one plane.
    fn difference(&self, other: &Self, plane: usize) -> (u8, f64) {
        let pairs = self.0[plane].iter().zip(&other.0[plane]);
        let gaps: Vec<u8> = pairs.map(|(a, b)| a.abs_diff(*b)).collect();
        let sum: f64 = gaps.iter().map(|g| f64::from(*g)).sum();
        (*gaps.iter().max().unwrap(), sum / gaps.len() as f64)
    }
}

fn clip(id: &str, start: f64) -> Clip {
    Clip {
        id: id.into(),
        file: format!("{id}.mkv"),
        start,
        media_duration: 1.0,
        trim_end: 1.0,
        ..Clip::default()
    }
}

fn track(clips: Vec<Clip>) -> Track {
    Track {
        clips,
        ..Track::default()
    }
}

fn draw(tracks: Vec<Track>, time: f64) -> Planes {
    let timeline = Timeline {
        tracks,
        ..Timeline::default()
    };
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let plan = PreparedTimeline::new(&timeline);
    let pending = renderer.draw(&plan.frame_at(time), &|p| Some(load(&p.clip.file)));
    let mut out = nv12_frame(WIDTH as u32, HEIGHT as u32);
    pending.read_into(&mut out).unwrap();
    Planes::of_output(&out)
}

#[test]
fn a_full_size_clip_comes_out_unchanged() {
    for id in ["a", "b"] {
        let drawn = draw(vec![track(vec![clip(id, 0.0)])], 0.5);
        let source = Planes::of_source(&load(&format!("{id}.mkv")));
        let gaps = [0, 1, 2].map(|p| drawn.difference(&source, p));
        println!("{id}: {gaps:?}");
        assert!(gaps[0].0 <= 1, "brightness changed: {gaps:?}");
        assert!(
            gaps[1].1 < 4.0 && gaps[2].1 < 4.0,
            "colors changed: {gaps:?}"
        );
    }
}

#[test]
fn transitions_match_the_original_export() {
    use TransitionKind::*;
    let kinds = [
        Crossfade, FadeBlack, WipeLeft, WipeRight, WipeUp, WipeDown, SlideLeft, SlideRight,
        SlideUp, SlideDown, ZoomIn, Push,
    ];
    let expected = std::fs::read(fixture("transitions.yuv")).unwrap();
    let mut expected = expected.chunks(WIDTH * HEIGHT * 3 / 2).map(Planes::of_raw);
    let mut wrong = vec![];
    for kind in kinds {
        for progress in [0.1, 0.3, 0.6, 0.9] {
            // The second clip starts as the first does, so they overlap fully.
            let mut joined = track(vec![clip("a", 0.0), clip("b", 0.0)]);
            joined.transitions.push(Transition {
                from: "a".into(),
                to: "b".into(),
                kind,
                easing: Easing::Linear,
            });
            let drawn = draw(vec![joined], progress);
            let reference = expected.next().unwrap();
            let gaps = [0, 1, 2].map(|p| drawn.difference(&reference, p));
            let brightness_ok = match kind {
                // FFmpeg's black here is darker than video black (0, not 16).
                // Screens show both the same, so only the rest has to match.
                ZoomIn => {
                    let shown = |p: &Planes| p.0[0].iter().map(|y| *y.max(&16)).collect::<Vec<_>>();
                    shown(&drawn) == shown(&reference)
                }
                FadeBlack => {
                    let pairs = || drawn.0[0].iter().zip(&reference.0[0]);
                    let gap = || pairs().map(|(a, b)| i16::from(*a) - i16::from(*b));
                    let (low, high) = (gap().min().unwrap(), gap().max().unwrap());
                    low >= 0 && high <= 16 && high - low <= 2
                }
                _ => gaps[0].0 <= 1,
            };
            if !brightness_ok || gaps[1].1 > 2.5 || gaps[2].1 > 2.5 {
                wrong.push(format!("{kind:?} at {progress}: {gaps:?}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

#[test]
fn scaling_is_as_sharp_as_the_original_export() {
    let expected = std::fs::read(fixture("scaled.gray")).unwrap();
    let (small, large) = expected.split_at(2 * 32 * 18);
    let average = |pairs: &mut dyn Iterator<Item = (u8, u8)>| {
        let gaps: Vec<f64> = pairs.map(|(a, b)| f64::from(a.abs_diff(b))).collect();
        gaps.iter().sum::<f64>() / gaps.len() as f64
    };
    for (i, id) in ["a", "b"].into_iter().enumerate() {
        let corner = Clip {
            placement: Placement {
                x: 25.0,
                y: 25.0,
                width: 50.0,
                height: 50.0,
            },
            ..clip(id, 0.0)
        };
        let drawn = draw(vec![track(vec![corner])], 0.0);
        let wanted = &small[i * 32 * 18..][..32 * 18];
        let mut pairs = (0..32 * 18).map(|n| (drawn.luma(n % 32, n / 32), wanted[n]));
        let gap = average(&mut pairs);
        assert!(gap < 1.0, "{id} at half size: {gap}");

        let zoomed = Clip {
            zooms: vec![Zoom {
                start: 0.0,
                end: 1.0,
                ramp_in: 0.0,
                ramp_out: 0.0,
                x: 50.0,
                y: 50.0,
                scale: 2.0,
                easing: Easing::Linear,
                track: None,
            }],
            ..clip(id, 0.0)
        };
        let drawn = draw(vec![track(vec![zoomed])], 0.5);
        // The edges differ: FFmpeg crops first and cannot see past them.
        let inside = (6..30).flat_map(|y| (6..58).map(move |x| (x, y)));
        let wanted = &large[i * WIDTH * HEIGHT..];
        let mut pairs = inside.map(|(x, y)| (drawn.luma(x, y), wanted[y * WIDTH + x]));
        let gap = average(&mut pairs);
        assert!(gap < 1.0, "{id} enlarged: {gap}");
    }
}

#[test]
fn flips_and_turns_move_the_corners() {
    let source = Planes::of_source(&load("a.mkv"));
    let flipped = Clip {
        flip_h: true,
        rotation: Rotation::Half,
        ..clip("a", 0.0)
    };
    // Flipped left to right, then turned half way round: upside down.
    let drawn = draw(vec![track(vec![flipped])], 0.0);
    for (x, y) in [(0, 0), (63, 0), (10, 30), (40, 7)] {
        assert!(drawn.luma(x, y).abs_diff(source.luma(x, 35 - y)) <= 1);
    }
    // Sideways, the picture is 36 x 64 and shrinks to fit the height.
    let turned = Clip {
        rotation: Rotation::Clockwise90,
        ..clip("a", 0.0)
    };
    let drawn = draw(vec![track(vec![turned])], 0.0);
    assert_eq!(drawn.luma(5, 18), 16, "black beside the picture");
    assert_ne!(drawn.luma(32, 18), 16);
}

#[test]
fn front_tracks_cover_back_tracks_only_where_they_have_picture() {
    let corner = Clip {
        placement: Placement {
            x: 25.0,
            y: 25.0,
            width: 50.0,
            height: 50.0,
        },
        ..clip("b", 0.0)
    };
    let back = Planes::of_source(&load("a.mkv"));
    let drawn = draw(vec![track(vec![corner]), track(vec![clip("a", 0.0)])], 0.0);
    let same = |x, y| drawn.luma(x, y).abs_diff(back.luma(x, y)) <= 1;
    let region = |x0: usize, y0: usize| (y0..y0 + 18).all(|y| (x0..x0 + 32).all(|x| same(x, y)));
    assert!(!region(0, 0));
    assert!(region(32, 0) && region(0, 18) && region(32, 18));
}

#[test]
fn fades_go_to_black_alone_and_show_the_track_behind() {
    let fading = || Clip {
        fade_in: 1.0,
        ..clip("a", 0.0)
    };
    let alone = draw(vec![track(vec![fading()])], 0.0);
    assert!(alone.0[0].iter().all(|y| *y == 16));
    let behind = Planes::of_source(&load("b.mkv"));
    let over = draw(
        vec![track(vec![fading()]), track(vec![clip("b", 0.0)])],
        0.0,
    );
    assert!(over.difference(&behind, 0).0 <= 1);
}

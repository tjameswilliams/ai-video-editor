//! Compares effects with pictures made by the original app's own shaders. See
//! `tools/generate-effect-fixtures.ts`.

use std::path::PathBuf;
use std::sync::Arc;

use ave_core::easing::Easing;
use ave_core::effects::*;
use ave_core::model::{Clip, Rotation, Timeline, Track};
use ave_core::plan::{Layer, PreparedTimeline};
use ave_media::{FrameReader, RawFrame, VideoFrame, nv12_frame};
use ave_render::Renderer;

const WIDTH: usize = 128;
const HEIGHT: usize = 72;

fn fixture(name: &str) -> PathBuf {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    folder.join(name)
}

/// Every picture in a file that holds 10 a second.
fn load(name: &str, count: usize) -> Vec<Arc<VideoFrame>> {
    let mut reader = FrameReader::open(&fixture(name)).unwrap();
    let frames = (0..count).map(|i| reader.frame_at(i as f64 / 10.0 + 0.05).unwrap());
    frames.collect()
}

/// A clip whose effects run at `time`.
fn clip(time: f64, effects: Effects) -> Clip {
    Clip {
        freeze_at: Some(time),
        trim_end: 1.0,
        effects,
        ..Clip::default()
    }
}

fn draw(renderer: &mut Renderer, clips: Vec<Clip>, pictures: &[&Arc<VideoFrame>]) -> RawFrame {
    let tracks = clips.into_iter().map(|clip| Track {
        clips: vec![clip],
        ..Track::default()
    });
    let timeline = Timeline {
        tracks: tracks.collect(),
        ..Timeline::default()
    };
    let prepared = PreparedTimeline::new(&timeline);
    let pending = renderer.draw(&prepared.frame_at(0.0), &|picture| {
        let mut tracks = timeline.tracks.iter();
        let track = tracks.position(|t| t.clips[0].id == picture.clip.id);
        Some(pictures[track.unwrap()].clone())
    });
    let (width, height) = renderer.size();
    let mut out = nv12_frame(width, height);
    pending.read_into(&mut out).unwrap();
    out
}

/// Brightness and color of a frame, without padding.
fn planes(frame: &RawFrame) -> [Vec<u8>; 2] {
    let (width, height) = (frame.width() as usize, frame.height() as usize);
    [(0, height), (1, height / 2)].map(|(plane, rows)| {
        let stride = frame.stride(plane);
        let rows = (0..rows).flat_map(|y| &frame.data(plane)[y * stride..][..width]);
        rows.copied().collect()
    })
}

/// The average difference of each plane, and the share of pixels that differ
/// in brightness by more than 4.
fn difference(a: &RawFrame, b: &RawFrame) -> (f64, f64, f64) {
    let (a, b) = (planes(a), planes(b));
    let gaps = |i: usize| a[i].iter().zip(&b[i]).map(|(a, b)| a.abs_diff(*b));
    let average = |i: usize| gaps(i).map(f64::from).sum::<f64>() / a[i].len() as f64;
    let far = gaps(0).filter(|gap| *gap > 4).count() as f64 / a[0].len() as f64;
    (average(0), average(1), far)
}

fn cases() -> Vec<(&'static str, f64, f64, Effects)> {
    let mut all = vec![];
    let mut case = |name, time, strength, set: &dyn Fn(&mut Effects)| {
        let mut effects = Effects::default();
        set(&mut effects);
        all.push((name, time, strength, effects));
    };
    case("color correction", 0.51, 1.0, &|e| {
        e.color_correction = Effect::on(ColorCorrection {
            exposure: 0.2,
            contrast: 0.3,
            saturation: -0.4,
            temperature: 0.5,
            tint: -0.6,
            vignette: 0.7,
        });
    });
    for (name, preset, strength) in [
        ("teal and orange", LookPreset::TealOrange, 1.0),
        ("vintage", LookPreset::Vintage, 1.0),
        ("faded", LookPreset::Faded, 0.6),
        ("black and white", LookPreset::BwContrast, 1.0),
        ("cinematic", LookPreset::Cinematic, 1.0),
    ] {
        case(name, 0.51, 1.0, &|e| {
            e.look = Effect::on(Look { preset, strength });
        });
    }
    let duotone = |e: &mut Effects| e.duotone = Effect::on(Duotone::default());
    case("duotone", 0.51, 1.0, &duotone);
    case("posterize", 0.51, 1.0, &|e| {
        e.posterize = Effect::on(Posterize { levels: 4 });
    });
    case("halftone", 0.51, 1.0, &|e| {
        e.halftone = Effect::on(Halftone { size: 1.0 });
    });
    for (name, mode) in [
        ("pixelate", RegionMode::Pixelate),
        ("blur", RegionMode::Blur),
    ] {
        case(name, 0.51, 1.0, &|e| {
            e.region = Effect::on(Region {
                mode,
                x: 10.0,
                y: 20.0,
                width: 50.0,
                height: 60.0,
                amount: 0.1,
            });
        });
    }
    case("compression", 0.51, 1.0, &|e| {
        e.compression = Effect::on(Compression {
            amount: 0.6,
            block_size: 1.0,
        });
    });
    for (name, time) in [("glitch", 0.51), ("glitch, later", 1.31)] {
        case(name, time, 1.0, &|e| {
            e.glitch = Effect::on(Glitch {
                amount: 0.8,
                blocks: 0.9,
            });
        });
    }
    let split = |e: &mut Effects| {
        e.chromatic_aberration = Effect::on(ChromaticAberration {
            amount: 1.0,
            angle: 30.0,
        });
    };
    case("chromatic aberration", 0.51, 1.0, &split);
    case("vhs", 2.01, 1.0, &|e| {
        e.vhs = Effect::on(Vhs {
            tracking: 0.8,
            ..Vhs::default()
        });
    });
    case("film", 0.51, 1.0, &|e| {
        e.film = Effect::on(Film {
            scratches: 1.0,
            jitter: 1.0,
            ..Film::default()
        });
    });
    case("crt", 0.51, 1.0, &|e| e.crt = Effect::on(Crt::default()));
    case("motion", 0.61, 1.0, &|e| {
        e.motion = Effect::on(Motion {
            shake: 1.0,
            pulse: 1.0,
            ..Motion::default()
        });
    });
    for (name, ratio) in [("wide letterbox", 2.35), ("square letterbox", 1.0)] {
        case(name, 0.51, 1.0, &|e| {
            e.letterbox = Effect::on(Letterbox { ratio });
        });
    }
    case("duotone, fading in", 0.51, 0.25, &duotone);
    case("chromatic aberration, fading in", 0.51, 0.5, &split);
    case("four together", 0.61, 1.0, &|e| {
        e.look = Effect::on(Look {
            preset: LookPreset::Vintage,
            strength: 1.0,
        });
        e.posterize = Effect::on(Posterize { levels: 5 });
        e.letterbox = Effect::on(Letterbox { ratio: 2.35 });
        e.motion = Effect::on(Motion {
            shake: 1.0,
            ..Motion::default()
        });
    });
    all
}

#[test]
fn effects_match_the_original_shaders() {
    let cases = cases();
    let pictures = load("effects.mkv", cases.len() + 1);
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let mut wrong = vec![];
    for ((name, time, strength, effects), expected) in cases.into_iter().zip(&pictures[1..]) {
        // A window that has just reached the wanted strength.
        let windows = EffectKind::ALL.iter().map(|&effect| EffectWindow {
            effect,
            start: 0.0,
            end: 1.0,
            ramp_in: 1.0,
            ramp_out: 0.0,
            easing: Easing::Linear,
        });
        let mut moving = clip(time, effects);
        if strength < 1.0 {
            moving.effect_windows = windows.collect();
            moving.start = -strength;
            moving.freeze_at = Some(time - strength);
            moving.trim_end = 2.0;
        }
        let drawn = draw(&mut renderer, vec![moving], &[&pictures[0]]);
        let plain = clip(0.0, Effects::default());
        let wanted = draw(&mut renderer, vec![plain], &[expected]);
        let gap = difference(&drawn, &wanted);
        println!("{name}: {gap:.3?}");
        if gap.0 > 0.6 || gap.1 > 0.6 || gap.2 > 0.005 {
            wrong.push((name, gap));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// Follows the CSS filters of the original app.
#[test]
fn backdrops_calm_the_picture() {
    let picture = |color: [u8; 2], shade: &dyn Fn(usize) -> u8| {
        let mut frame = nv12_frame(WIDTH as u32, HEIGHT as u32);
        let stride = frame.stride(0);
        for row in frame.data_mut(0).chunks_mut(stride) {
            for (x, pixel) in row.iter_mut().enumerate() {
                *pixel = shade(x);
            }
        }
        for pair in frame.data_mut(1).chunks_mut(2) {
            pair.copy_from_slice(&color);
        }
        Arc::new(VideoFrame::new(frame))
    };
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let mut drawn = |picture: &Arc<VideoFrame>, mode, amount, color| {
        let backdrop = Effect::on(Backdrop {
            mode,
            amount,
            color,
        });
        let effects = Effects {
            backdrop,
            ..Effects::default()
        };
        planes(&draw(&mut renderer, vec![clip(0.0, effects)], &[picture]))
    };
    let flat = picture([100, 160], &|_| 120);
    // In the middle: how bright, and how far from gray both color planes are.
    let middle = |[y, uv]: [Vec<u8>; 2]| {
        let at = HEIGHT / 2 * WIDTH + WIDTH / 2;
        let pair = HEIGHT / 4 * WIDTH + WIDTH / 2;
        [
            f64::from(y[at]) - 16.0,
            f64::from(uv[pair]) - 128.0,
            f64::from(uv[pair + 1]) - 128.0,
        ]
    };
    let black = Rgb(0, 0, 0);
    let [y, u, v] = middle(drawn(&flat, BackdropMode::Dim, 0.0, black));
    for (mode, amount, light, color) in [
        (BackdropMode::Dim, 0.5, 0.65, 0.65),
        (BackdropMode::Mute, 1.0, 0.65, 0.3 * 0.65),
        (BackdropMode::Mono, 1.0, 1.0, 0.0),
        (BackdropMode::Tint, 1.0, 0.4, 0.4),
        (BackdropMode::Blur, 1.0, 1.0, 1.0),
    ] {
        let found = middle(drawn(&flat, mode, amount, black));
        let wanted = [y * light, u * color, v * color];
        let gaps = found.iter().zip(wanted).map(|(a, b)| (a - b).abs());
        assert!(
            gaps.fold(0.0, f64::max) < 1.6,
            "{mode:?}: {found:?}, not {wanted:?}"
        );
    }
    // An edge becomes a slope that is as wide as the blur.
    let edge = picture([128, 128], &|x| if x < WIDTH / 2 { 16 } else { 216 });
    let [row, _] = drawn(&edge, BackdropMode::Blur, 1.0, black);
    let at = |x: usize| f64::from(row[HEIGHT / 2 * WIDTH + x]);
    let reach = 16.0 * HEIGHT as f64 / 1080.0;
    let near = (reach.round() as usize).max(1);
    assert!((at(WIDTH / 2 - 1) + at(WIDTH / 2) - 232.0).abs() < 4.0);
    assert!(at(WIDTH / 2 - near) > 30.0 && at(WIDTH / 2 + near) < 202.0);
    assert!(at(4) < 20.0 && at(WIDTH - 4) > 210.0);
}

#[test]
fn the_green_screen_removes_what_the_original_export_did() {
    let screen = load("screen.mkv", 1).remove(0);
    let alpha = std::fs::read(fixture("keyed.gray")).unwrap();
    let key = |similarity, blend| Effects {
        chroma_key: Effect::on(ChromaKey {
            color: Rgb(0, 255, 0),
            similarity,
            blend,
        }),
        ..Effects::default()
    };
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let mut luma = |effects| {
        let drawn = draw(&mut renderer, vec![clip(0.0, effects)], &[&screen]);
        planes(&drawn)[0].clone()
    };
    let (plain, keyed) = (luma(Effects::default()), luma(key(0.15, 0.1)));
    // FFmpeg counts what is outside the picture as green, so it also removes
    // some of the edges. That is not worth copying.
    let inside = (2..HEIGHT - 2).flat_map(|y| (2..WIDTH - 2).map(move |x| y * WIDTH + x));
    let gaps = inside.map(|i| {
        let kept = f64::from(plain[i] - 16) * f64::from(alpha[i]) / 255.0;
        (f64::from(keyed[i]) - 16.0 - kept).abs()
    });
    let gaps: Vec<f64> = gaps.collect();
    let average = gaps.iter().sum::<f64>() / gaps.len() as f64;
    let most = gaps.iter().copied().fold(0.0, f64::max);
    println!("average {average:.2}, most {most:.1}");
    // With FFmpeg's idea of the key these would be about half. See the shader.
    assert!(
        average < 1.0 && most < 24.0,
        "average {average}, most {most}"
    );

    // The chosen color itself goes away even with almost no tolerance.
    assert_eq!(luma(key(0.01, 0.0))[40 * WIDTH + 124], 16);
}

/// Keyed, flipped, turned and placed: the order is the same as without effects.
#[test]
fn effects_come_before_flips_turns_and_the_tracks_behind() {
    let picture = load("effects.mkv", 1).remove(0);
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let turned = |effects: Effects| Clip {
        flip_h: true,
        rotation: Rotation::Clockwise90,
        ..clip(0.0, effects)
    };
    let nothing = Effects {
        color_correction: Effect::on(ColorCorrection::default()),
        ..Effects::default()
    };
    let plain = draw(&mut renderer, vec![turned(Effects::default())], &[&picture]);
    let same = draw(&mut renderer, vec![turned(nothing)], &[&picture]);
    let gap = difference(&plain, &same);
    assert!(gap.0 < 0.3 && gap.1 < 0.6, "{gap:?}");

    // Bars above and below stand upright once the picture is turned.
    let bars = Effects {
        letterbox: Effect::on(Letterbox { ratio: 4.0 }),
        ..Effects::default()
    };
    let drawn = draw(&mut renderer, vec![turned(bars)], &[&picture]);
    let luma = &planes(&drawn)[0];
    let shown = (0..WIDTH).filter(|x| (0..HEIGHT).any(|y| luma[y * WIDTH + x] > 20));
    assert!(
        (16..24).contains(&shown.count()),
        "bars are not at the sides"
    );

    // What the green screen removes shows the track behind.
    let keyed = Effects {
        chroma_key: Effect::on(ChromaKey {
            similarity: 1.0,
            ..ChromaKey::default()
        }),
        ..Effects::default()
    };
    let tracks = vec![clip(0.0, keyed), clip(0.0, Effects::default())];
    let both = draw(&mut renderer, tracks, &[&picture, &picture]);
    let behind = draw(
        &mut renderer,
        vec![clip(0.0, Effects::default())],
        &[&picture],
    );
    assert_eq!(difference(&both, &behind), (0.0, 0.0, 0.0));
}

/// White at half strength, stored as files store it: not multiplied.
#[test]
fn half_transparent_files_let_the_track_behind_through() {
    let half = load("half.mkv", 1).remove(0);
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let still = Effects {
        color_correction: Effect::on(ColorCorrection::default()),
        ..Effects::default()
    };
    for effects in [Effects::default(), still] {
        let drawn = draw(&mut renderer, vec![clip(0.0, effects)], &[&half]);
        let middle = planes(&drawn)[0][36 * WIDTH + 64];
        // Halfway between black (16) and white (235).
        assert!(middle.abs_diff(126) <= 1, "{middle}");
    }
}

#[test]
fn every_effect_draws_the_same_twice_and_changes_the_picture() {
    let picture = load("effects.mkv", 1).remove(0);
    let mut renderer = Renderer::new(WIDTH as u32, HEIGHT as u32).unwrap();
    let plain = draw(
        &mut renderer,
        vec![clip(0.5, Effects::default())],
        &[&picture],
    );
    for &kind in EffectKind::ALL {
        let mut effects = Effects::default();
        effects.switch(kind, true);
        // This one starts without changing anything.
        effects.color_correction.params.exposure = 0.5;
        let one = clip(0.5, effects);
        let timeline = Timeline {
            tracks: vec![Track {
                clips: vec![one.clone()],
                ..Track::default()
            }],
            ..Timeline::default()
        };
        let prepared = PreparedTimeline::new(&timeline);
        let plan = prepared.frame_at(0.0);
        assert!(matches!(&plan.layers[0], Layer::Picture(p) if p.active_effects == [(kind, 1.0)]));
        let first = draw(&mut renderer, vec![one.clone()], &[&picture]);
        let again = draw(&mut renderer, vec![one], &[&picture]);
        assert_eq!(difference(&first, &again), (0.0, 0.0, 0.0), "{kind:?}");
        assert!(difference(&first, &plain).0 > 0.1, "{kind:?} does nothing");
    }
}

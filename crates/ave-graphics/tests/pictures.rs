//! Compares the graphics with pictures of the original app's, which
//! `tools/generate-graphic-fixtures.ts` made. They need the fonts of macOS.
#![cfg(target_os = "macos")]

use ave_graphics::{Moment, Painter, Properties, find};
use image::RgbaImage;
use serde_json::json;

const SIZE: (u32, u32) = (640, 360);

fn cases() -> Vec<(String, f64, Properties)> {
    let cases = include_str!("fixtures/graphics.json");
    let cases: Vec<(String, f64, Properties)> = serde_json::from_str(cases).unwrap();
    let samples = find("audiogram.bars").unwrap().start()["samples"].clone();
    let with_sound = cases.into_iter().map(|(id, time, mut properties)| {
        if id == "audiogram.bars" {
            properties.insert("samples".into(), samples.clone());
        }
        (id, time, properties)
    });
    with_sound.collect()
}

/// Laid over gray, as rows of red, green and blue.
fn over_gray(pixels: impl Iterator<Item = [u8; 4]>, multiplied: bool) -> Vec<[f64; 3]> {
    let pixel = |[r, g, b, a]: [u8; 4]| {
        let a = f64::from(a) / 255.0;
        let part = if multiplied { 1.0 } else { a };
        [r, g, b].map(|c| f64::from(c) * part + 128.0 * (1.0 - a))
    };
    pixels.map(pixel).collect()
}

#[test]
fn graphics_look_like_the_original() {
    let reference = include_bytes!("fixtures/graphics.png");
    let reference = image::load_from_memory(reference).unwrap().into_rgba8();
    let (width, height) = SIZE;
    let mut painter = Painter::new();
    let cases = cases();
    let mut sheet = RgbaImage::new(width * 2, height * cases.len() as u32);
    let mut bad = vec![];
    for (i, (id, time, properties)) in cases.iter().enumerate() {
        let moment = Moment {
            time: *time,
            duration: 4.0,
            width: width as f32,
            height: height as f32,
        };
        let node = find(id).unwrap().draw(properties, &moment);
        let page = (moment.width, moment.height);
        let mine = painter.paint(&node, page, (width as u16, height as u16), None);
        let mine = over_gray(mine.as_chunks().0.iter().copied(), true);
        let top = height * i as u32;
        let wanted = image::imageops::crop_imm(&reference, 0, top, width, height).to_image();
        let wanted = over_gray(wanted.pixels().map(|p| p.0), false);

        // Letters have softer edges here than in a browser, so compare what is
        // left when looking from a little further away.
        let (mine_far, wanted_far) = (from_afar(&mine), from_afar(&wanted));
        let far = mine_far.iter().flatten().zip(wanted_far.iter().flatten());
        let apart: Vec<f64> = far.map(|(a, b)| (a - b).abs()).collect();
        let mean = apart.iter().sum::<f64>() / apart.len() as f64;
        let most = apart.iter().copied().fold(0.0, f64::max);
        println!("{i:2} {id:22} {time:5} mean {mean:6.3} most {most:6.1}");
        // Cut off labels line up on the other side in a browser, and words in
        // code are not told apart in quite the same way.
        let small_parts_differ = ["dataViz.barChart", "code.reveal"].contains(&id.as_str());
        if mean > 0.7 || (most > 40.0 && !small_parts_differ) {
            bad.push(format!("{i} {id}"));
        }
        for (x0, pixels) in [(0, &wanted), (width, &mine)] {
            for (at, pixel) in (0..).zip(pixels) {
                let [r, g, b] = pixel.map(|c| c.round().clamp(0.0, 255.0) as u8);
                let (x, y) = (x0 + at % width, top + at / width);
                sheet.put_pixel(x, y, image::Rgba([r, g, b, 255]));
            }
        }
    }
    // To look at them next to each other, the original on the left.
    if let Ok(path) = std::env::var("AVE_GRAPHICS_SHEET") {
        sheet.save(path).unwrap();
    }
    assert!(bad.is_empty(), "these look different: {bad:?}");
}

/// The mean of every 4 by 4 pixels.
fn from_afar(pixels: &[[f64; 3]]) -> Vec<[f64; 3]> {
    let (width, height) = (SIZE.0 as usize, SIZE.1 as usize);
    let mut out = vec![];
    for y in (0..height).step_by(4) {
        for x in (0..width).step_by(4) {
            let mut sum = [0.0; 3];
            for row in 0..4 {
                for pixel in &pixels[(y + row) * width + x..][..4] {
                    for (total, c) in sum.iter_mut().zip(pixel) {
                        *total += c / 16.0;
                    }
                }
            }
            out.push(sum);
        }
    }
    out
}

#[test]
fn larger_output_shows_the_same() {
    let moment = Moment {
        time: 2.0,
        duration: 4.0,
        width: 640.0,
        height: 360.0,
    };
    let given = json!({ "subtitle": "A subtitle", "titleSize": 90 });
    let node = find("titleCard.fullscreen").unwrap();
    let node = node.draw(given.as_object().unwrap(), &moment);
    let mut painter = Painter::new();
    let small = painter.paint(&node, (640.0, 360.0), (640, 360), None);
    let small = over_gray(small.as_chunks().0.iter().copied(), true);
    let large = painter.paint(&node, (640.0, 360.0), (1280, 720), None);
    let large = over_gray(large.as_chunks().0.iter().copied(), true);
    let mut apart = 0.0;
    for (i, pixel) in small.iter().enumerate() {
        let (x, y) = (i % 640 * 2, i / 640 * 2);
        let at = |dx: usize, dy: usize| large[(y + dy) * 1280 + x + dx][0];
        let mean = (at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4.0;
        apart += (mean - pixel[0]).abs();
    }
    assert!(apart / (small.len() as f64) < 0.3, "{apart}");
}

//! Turns SVG files, such as logos, into pictures that can be used anywhere.

use std::sync::Arc;

use resvg::tiny_skia::{Pixmap, Transform};
use resvg::usvg::{ImageHrefResolver, Options, Tree};

/// The longest side of the picture. Logos are often drawn tiny, and have to
/// look sharp when they fill a 4K frame.
const SIDE: f32 = 2048.0;
/// For those that say that they are larger.
const MOST: f32 = 4096.0;

/// Draws an SVG file as a PNG file. Nothing if it is not an SVG, or is empty.
pub fn svg_to_png(svg: &[u8]) -> Option<Vec<u8>> {
    let mut options = Options {
        image_href_resolver: ImageHrefResolver {
            // Pictures inside the file are fine, but not others of this computer.
            resolve_string: Box::new(|_, _| None),
            ..ImageHrefResolver::default()
        },
        ..Options::default()
    };
    // Reading all fonts takes a while.
    if svg.windows(5).any(|w| w == b"<text") {
        Arc::make_mut(&mut options.fontdb).load_system_fonts();
    }
    let tree = Tree::from_data(svg, &options).ok()?;
    let size = tree.size();
    let longest = size.width().max(size.height());
    let scale = longest.clamp(SIDE, MOST) / longest;
    let side = |length: f32| (length * scale).round().max(1.0) as u32;
    let mut picture = Pixmap::new(side(size.width()), side(size.height()))?;
    resvg::render(
        &tree,
        Transform::from_scale(scale, scale),
        &mut picture.as_mut(),
    );
    picture.encode_png().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drawn(svg: &str) -> Option<image::RgbaImage> {
        let png = svg_to_png(svg.as_bytes())?;
        Some(image::load_from_memory(&png).unwrap().into_rgba8())
    }

    #[test]
    fn logos_are_drawn_large() {
        let head = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10">"#;
        let logo = drawn(&format!(
            r#"{head}<rect width="10" height="10" fill="red"/></svg>"#
        ));
        let logo = logo.unwrap();
        assert_eq!(logo.dimensions(), (2048, 1024));
        assert_eq!(logo.get_pixel(500, 500).0, [255, 0, 0, 255]);
        assert_eq!(logo.get_pixel(1500, 500).0, [0; 4], "it stays transparent");
        let text = format!(r#"{head}<text y="9" font-family="Arial">M</text></svg>"#);
        assert!(drawn(&text).unwrap().pixels().any(|p| p.0[3] > 0));
        assert!(drawn("<svg").is_none() && drawn("a text").is_none());
    }

    #[test]
    fn other_files_stay_out() {
        let folder = tempfile::tempdir().unwrap();
        let secret = folder.path().join("secret.png");
        image::RgbaImage::from_pixel(4, 4, image::Rgba([9, 9, 9, 255]))
            .save(&secret)
            .unwrap();
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="{}" width="4" height="4"/></svg>"#,
            secret.display()
        );
        assert!(drawn(&svg).unwrap().pixels().all(|p| p.0 == [0; 4]));
    }
}

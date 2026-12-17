//! Bringing files into the library.

use std::io::Write;
use std::path::Path;

use ave_graphics::svg_to_png;
use ave_store::{Importer, Incoming, MediaKind, MediaSize};
use tempfile::NamedTempFile;

const PICTURES: [&str; 13] = [
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "ico", "psd",
];

/// The slow part of an import, for any thread: copies a file and measures it.
pub fn bring_in(
    importer: &Importer,
    path: &Path,
) -> Result<(Incoming, MediaKind, MediaSize), String> {
    let extension = path.extension().unwrap_or_default().to_string_lossy();
    if extension.eq_ignore_ascii_case("svg") {
        return bring_in(importer, drawn(path)?.path());
    }
    let incoming = importer.copy(path).map_err(|e| e.to_string())?;
    if PICTURES.contains(&extension.to_lowercase().as_str()) {
        let Some((width, height)) = ave_graphics::picture_size(incoming.path()) else {
            let kinds = "PNG, JPEG, WebP, GIF, TIFF, BMP and SVG";
            return Err(format!(
                "this picture cannot be opened. These work: {kinds}"
            ));
        };
        let size = MediaSize {
            width: Some(width),
            height: Some(height),
            ..MediaSize::default()
        };
        return Ok((incoming, MediaKind::Image, size));
    }
    let Ok(info) = ave_media::probe(incoming.path()) else {
        return Err("this is not a video or sound file".into());
    };
    let kind = match (&info.video, &info.audio) {
        (Some(_), _) => MediaKind::Video,
        (None, Some(_)) => MediaKind::Audio,
        (None, None) => return Err("this file has no picture or sound".into()),
    };
    if info.duration <= 0.0 {
        return Err("this file has no length".into());
    }
    let size = MediaSize {
        duration: Some(info.duration),
        width: info.video.as_ref().map(|v| v.shown_size().0),
        height: info.video.as_ref().map(|v| v.shown_size().1),
    };
    Ok((incoming, kind, size))
}

/// An SVG file as a picture.
fn drawn(path: &Path) -> Result<NamedTempFile, String> {
    let svg = std::fs::read(path).map_err(|e| e.to_string())?;
    let png = svg_to_png(&svg).ok_or("this SVG cannot be drawn")?;
    let file = tempfile::Builder::new().suffix(".png").tempfile();
    let mut file = file.map_err(|e| e.to_string())?;
    file.write_all(&png).map_err(|e| e.to_string())?;
    Ok(file)
}

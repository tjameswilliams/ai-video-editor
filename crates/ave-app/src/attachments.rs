//! Files that people add to what they ask the AI.

use std::fs;
use std::io::Cursor;
use std::path::Path;

use ave_ai::{Document, Picture};
use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, ImageDecoder, ImageReader, Rgb, RgbImage};

/// Services make larger pictures smaller themselves, after charging for them.
const LONGEST_SIDE: u32 = 1568;
const QUALITY: u8 = 85;
/// Letters of a document. More would fill most models on its own.
const MOST_LETTERS: usize = 100_000;
const LARGEST_FILE: u64 = 100 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum Attachment {
    Picture { name: String, picture: Picture },
    Document(Document),
}

impl Attachment {
    pub fn name(&self) -> &str {
        match self {
            Self::Picture { name, .. } => name,
            Self::Document(document) => &document.name,
        }
    }
}

/// Reads a file. This can take a moment.
pub fn read(path: &Path) -> Result<Attachment, String> {
    let name = path.file_name().unwrap_or_default();
    let name = name.to_string_lossy().into_owned();
    let failed = |e: std::io::Error| format!("{name} could not be read: {e}");
    let size = fs::metadata(path).map_err(failed)?.len();
    if size > LARGEST_FILE {
        return Err(format!("{name} is too large"));
    }
    let bytes = fs::read(path).map_err(failed)?;
    if let Some(picture) = picture(&bytes) {
        return Ok(Attachment::Picture { name, picture });
    }
    let text = if bytes.starts_with(b"%PDF") {
        let text = text_of_pdf(&bytes);
        text.ok_or_else(|| format!("There is no text in {name} that can be read"))?
    } else {
        String::from_utf8(bytes)
            .ok()
            .filter(|text| !text.contains('\0'))
            .ok_or_else(|| {
                format!(
                    "{name} cannot go with a message. Pictures, PDF files and text can. Videos \
                     and sound go on the timeline"
                )
            })?
    };
    let text = match text.char_indices().nth(MOST_LETTERS) {
        Some((end, _)) => format!("{}\n(The rest was left out.)", &text[..end]),
        None => text,
    };
    Ok(Attachment::Document(Document { name, text }))
}

/// Makes a picture fit for a model. Nothing if it is not one.
pub fn picture(bytes: &[u8]) -> Option<Picture> {
    let reader = ImageReader::new(Cursor::new(bytes));
    let mut decoder = reader.with_guessed_format().ok()?.into_decoder().ok()?;
    let turned = decoder.orientation().ok();
    let mut picture = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(turned) = turned {
        picture.apply_orientation(turned);
    }
    if picture.width().max(picture.height()) > LONGEST_SIDE {
        let filter = image::imageops::FilterType::CatmullRom;
        picture = picture.resize(LONGEST_SIDE, LONGEST_SIDE, filter);
    }
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, QUALITY)
        .encode_image(&on_white(&picture))
        .ok()?;
    Some(jpeg.into())
}

/// JPEG has no transparency. Without this, see-through parts turn black.
fn on_white(picture: &DynamicImage) -> RgbImage {
    let picture = picture.to_rgba8();
    let (width, height) = picture.dimensions();
    RgbImage::from_fn(width, height, |x, y| {
        let [r, g, b, alpha] = picture.get_pixel(x, y).0.map(u32::from);
        let mix = |color: u32| ((color * alpha + 255 * (255 - alpha)) / 255) as u8;
        Rgb([mix(r), mix(g), mix(b)])
    })
}

#[cfg(target_os = "macos")]
fn text_of_pdf(bytes: &[u8]) -> Option<String> {
    use objc2::AnyThread;
    use objc2_foundation::NSData;
    use objc2_pdf_kit::PDFDocument;

    let data = NSData::with_bytes(bytes);
    // SAFETY: both only read the data, which is theirs.
    let text = unsafe { PDFDocument::initWithData(PDFDocument::alloc(), &data)?.string()? };
    let text = text.to_string();
    (!text.trim().is_empty()).then_some(text)
}

#[cfg(not(target_os = "macos"))]
fn text_of_pdf(_: &[u8]) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_become_what_models_can_read() {
        let folder = tempfile::tempdir().unwrap();
        let path = |name: &str| folder.path().join(name);
        let clear = image::RgbaImage::from_pixel(3000, 30, image::Rgba([0, 0, 0, 0]));
        clear.save(path("wide.png")).unwrap();
        let Ok(Attachment::Picture { name, picture }) = read(&path("wide.png")) else {
            panic!("not a picture");
        };
        assert_eq!(name, "wide.png");
        let shown = image::load_from_memory(&picture.jpeg).unwrap().to_rgb8();
        assert_eq!(shown.dimensions(), (1568, 16));
        assert!(shown.get_pixel(5, 5).0.iter().all(|c| *c > 250), "white");

        fs::write(path("notes.md"), "# Intro\nCafé").unwrap();
        let notes = read(&path("notes.md")).unwrap();
        let text = "# Intro\nCafé".to_string();
        let name = "notes.md".to_string();
        assert_eq!(notes, Attachment::Document(Document { name, text }));

        fs::write(path("long.txt"), "é".repeat(MOST_LETTERS + 1)).unwrap();
        let Ok(Attachment::Document(long)) = read(&path("long.txt")) else {
            panic!("not a document");
        };
        assert!(long.text.ends_with("é\n(The rest was left out.)"));

        fs::write(path("film.mp4"), [0, 0, 0, 24, 255]).unwrap();
        let error = read(&path("film.mp4")).unwrap_err();
        assert!(error.contains("timeline"), "{error}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn text_is_read_from_pdf_files() {
        let words = "BT /F1 24 Tf 20 100 Td (Hello script) Tj ET";
        let pdf = format!(
            "%PDF-1.4\n\
             1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n\
             2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n\
             3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R\
             /Resources<</Font<</F1 5 0 R>>>>>>endobj\n\
             4 0 obj<</Length {}>>stream\n{words}\nendstream endobj\n\
             5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n\
             trailer<</Root 1 0 R>>\n%%EOF",
            words.len()
        );
        let text = text_of_pdf(pdf.as_bytes());
        assert_eq!(text.as_deref().map(str::trim), Some("Hello script"));
        assert_eq!(text_of_pdf(b"%PDF-nonsense"), None);
    }
}

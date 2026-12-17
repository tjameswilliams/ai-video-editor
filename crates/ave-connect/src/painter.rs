//! Makes and changes pictures with Google's models, which are called Nano
//! Banana.

use std::io::Cursor;
use std::path::Path;
use std::time::Duration;

use ave_ai::Cancel;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use reqwest::redirect::Policy;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use crate::web::{failed, until};

const ADDRESS: &str = "https://generativelanguage.googleapis.com";
pub const PAINTING_MODEL: &str = "gemini-nano-banana-3";
/// Large pictures take minutes.
const LONGEST: Duration = Duration::from_secs(600);
const CONNECTING: Duration = Duration::from_secs(15);
/// Pictures are sent no larger than this. The models see no more.
const LARGEST_SIDE: u32 = 2048;
const QUALITY: u8 = 92;
/// More than that is no message for people.
const LONGEST_MESSAGE: usize = 600;

/// Widths and heights that pictures can have.
pub const SHAPES: [&str; 14] = [
    "16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5", "21:9", "4:1", "1:4", "8:1",
    "1:8",
];
pub const SIZES: [&str; 4] = ["1K", "2K", "4K", "8K"];

#[derive(Clone)]
pub struct Painter {
    pub key: String,
    pub model: String,
    /// Another address, for tests.
    pub address: Option<String>,
}

/// What to paint.
#[derive(Debug, Clone, Default)]
pub struct Painting<'a> {
    pub prompt: &'a str,
    /// Pictures to change or to take things from.
    pub pictures: Vec<&'a Path>,
    /// One of [`SHAPES`]. Without it, the shape of the first picture.
    pub shape: Option<&'a str>,
    /// One of [`SIZES`].
    pub size: Option<&'a str>,
    pub is_transparent: bool,
}

/// A picture, and what its file should be called at the end.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Painted {
    pub file: Vec<u8>,
    pub extension: &'static str,
}

impl Painter {
    fn address(&self, path: &str) -> String {
        let base = self.address.as_deref().unwrap_or(ADDRESS);
        format!("{}/v1beta/{path}", base.trim_end_matches('/'))
    }

    pub fn paint(&self, wish: &Painting, cancel: &Cancel) -> Result<Painted, String> {
        let mut input = vec![json!({"type": "text", "text": wish.prompt})];
        for picture in &wish.pictures {
            let (kind, data) = to_send(picture)?;
            input.push(json!({"type": "image", "mime_type": kind, "data": STANDARD.encode(data)}));
        }
        let mut format = json!({"type": "image"});
        if let Some(shape) = wish.shape {
            format["aspect_ratio"] = shape.into();
        }
        if let Some(size) = wish.size {
            format["image_size"] = size.into();
        }
        if wish.is_transparent {
            format["background"] = "transparent".into();
            format["mime_type"] = "image/png".into();
        }
        // Nothing has to be kept there, as every request is complete.
        let body = json!({
            "model": self.model,
            "input": input,
            "response_format": format,
            "store": false,
        });
        let request = client()?.post(self.address("interactions")).json(&body);
        until(cancel, async { read(&self.ask(request).await?) })
    }

    /// Looks whether the key is accepted and the model exists. This is free.
    pub fn check(&self, cancel: &Cancel) -> Result<(), String> {
        let request = client()?.get(self.address(&format!("models/{}", self.model)));
        until(cancel, async { self.ask(request).await.map(|_| ()) })
    }

    async fn ask(&self, request: RequestBuilder) -> Result<Value, String> {
        let answer = request.header("x-goog-api-key", &self.key).send().await;
        let answer = answer.map_err(|e| failed(&e))?;
        let status = answer.status();
        let text = answer.text().await.map_err(|e| failed(&e))?;
        let body: Value = serde_json::from_str(&text).unwrap_or_default();
        if status.is_success() && body.is_object() {
            return Ok(body);
        }
        let why = complaint(&body).map(|why| format!(": {why}"));
        Err(format!(
            "Google answered with {status}{}",
            why.unwrap_or_default()
        ))
    }
}

fn client() -> Result<Client, String> {
    Client::builder()
        .connect_timeout(CONNECTING)
        .timeout(LONGEST)
        // The key must not go anywhere else.
        .redirect(Policy::none())
        .build()
        .map_err(|e| e.to_string())
}

/// Why something did not work, wherever the answer says so.
fn complaint(body: &Value) -> Option<String> {
    let body = body.get(0).unwrap_or(body);
    let places = ["/error/message", "/errors/0/message"];
    let mut why = places.iter().filter_map(|p| body.pointer(p)?.as_str());
    why.find(|why| !why.trim().is_empty()).map(short)
}

fn short(text: &str) -> String {
    text.trim().chars().take(LONGEST_MESSAGE).collect()
}

/// Finds the picture in an answer. Thoughts can have pictures too, which are
/// only drafts.
fn read(answer: &Value) -> Result<Painted, String> {
    let steps = answer["steps"].as_array().into_iter().flatten();
    let steps = steps.filter(|step| step["type"] == "model_output");
    let parts: Vec<&Value> = steps
        .flat_map(|step| step["content"].as_array().into_iter().flatten())
        .collect();
    let is = |kind: &'static str| move |part: &&&Value| part["type"] == kind;
    let Some(picture) = parts.iter().rfind(is("image")) else {
        let said = parts.iter().filter(is("text"));
        let said: Vec<&str> = said.filter_map(|part| part["text"].as_str()).collect();
        let said = short(&said.join("\n"));
        let why = complaint(answer).or(Some(said).filter(|said| !said.is_empty()));
        return Err(match why {
            Some(why) => format!("Google made no picture, and says: {why}"),
            None => "Google made no picture and does not say why. This often means that its rules do not allow it. Other words can help".into(),
        });
    };
    let file = STANDARD.decode(picture["data"].as_str().unwrap_or_default());
    let file = file.unwrap_or_default();
    let extension = match image::guess_format(&file) {
        Ok(ImageFormat::Png) => "png",
        Ok(ImageFormat::Jpeg) => "jpg",
        Ok(ImageFormat::WebP) => "webp",
        _ => return Err("Google sent something that is no picture".into()),
    };
    Ok(Painted { file, extension })
}

/// A picture as it is sent: upright and not too large.
fn to_send(path: &Path) -> Result<(&'static str, Vec<u8>), String> {
    let read = || -> image::ImageResult<DynamicImage> {
        let mut decoder = ImageReader::open(path)?
            .with_guessed_format()?
            .into_decoder()?;
        let turned = decoder.orientation()?;
        let mut picture = DynamicImage::from_decoder(decoder)?;
        picture.apply_orientation(turned);
        Ok(picture)
    };
    let mut picture = read().map_err(|e| format!("A picture cannot be read: {e}"))?;
    if picture.width().max(picture.height()) > LARGEST_SIDE {
        picture = picture.resize(LARGEST_SIDE, LARGEST_SIDE, FilterType::Lanczos3);
    }
    let mut file = vec![];
    let is_solid =
        !picture.color().has_alpha() || picture.to_rgba8().pixels().all(|p| p.0[3] == 255);
    let (kind, written) = if is_solid {
        let encoder = JpegEncoder::new_with_quality(&mut file, QUALITY);
        let written = picture.to_rgb8().write_with_encoder(encoder);
        ("image/jpeg", written)
    } else {
        let written = picture.write_to(&mut Cursor::new(&mut file), ImageFormat::Png);
        ("image/png", written)
    };
    written.map_err(|e| e.to_string())?;
    Ok((kind, file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_are_found_in_answers() {
        let mut png = vec![];
        let picture = DynamicImage::new_rgba8(2, 2);
        picture
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .unwrap();
        let data = STANDARD.encode(&png);
        let answer = json!({"status": "completed", "steps": [
            {"type": "thought", "summary": [{"type": "image", "data": "AAAA"}]},
            {"type": "model_output", "content": [
                {"type": "text", "text": "Here"},
                {"type": "image", "mime_type": "image/png", "data": data},
            ]},
        ]});
        let found = read(&answer).unwrap();
        assert_eq!((found.file, found.extension), (png, "png"));

        let said = json!({"type": "text", "text": "I cannot draw that."});
        let answer = json!({"steps": [{"type": "model_output", "content": [said]}]});
        assert!(read(&answer).unwrap_err().ends_with("I cannot draw that."));
        let answer = json!({"status": "failed", "errors": [{"message": "Too busy"}]});
        assert!(read(&answer).unwrap_err().ends_with("Too busy"));
        assert!(read(&json!({})).unwrap_err().contains("does not say why"));
    }

    #[test]
    fn large_pictures_are_sent_smaller() {
        let folder = tempfile::tempdir().unwrap();
        let solid = folder.path().join("solid.png");
        DynamicImage::new_rgb8(4096, 1024).save(&solid).unwrap();
        let (kind, file) = to_send(&solid).unwrap();
        let picture = image::load_from_memory(&file).unwrap();
        assert_eq!(
            (kind, picture.width(), picture.height()),
            ("image/jpeg", 2048, 512)
        );
        let clear = folder.path().join("clear.png");
        DynamicImage::new_rgba8(8, 8).save(&clear).unwrap();
        assert_eq!(to_send(&clear).unwrap().0, "image/png");
    }
}

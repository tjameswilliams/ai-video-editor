//! Single frames of a timeline, as pictures.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use ave_core::model::{Id, Timeline};
use ave_core::plan::{Layer, Picture, PreparedTimeline};
use ave_core::time::FrameRate;
use ave_media::{FrameReader, MediaError, RawFrame, VideoFrame, nv12_frame};
use ave_render::{Pictures, Renderer};

use crate::ExportError;

/// A picture with three bytes a pixel: red, green and blue.
#[derive(Debug, Clone, PartialEq)]
pub struct Still {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

impl Still {
    /// Writes a PNG file.
    pub fn save(&self, to: &Path) -> Result<(), ExportError> {
        let color = image::ExtendedColorType::Rgb8;
        let format = image::ImageFormat::Png;
        image::save_buffer_with_format(to, &self.pixels, self.width, self.height, color, format)
            .map_err(|e| MediaError::Io(std::io::Error::other(e)).into())
    }
}

/// The frames on screen at `times`, exactly as in an export. Their longest side
/// is at most `longest` pixels.
pub fn stills(
    timeline: &Timeline,
    locate: impl Fn(&str) -> PathBuf + Send + Sync + 'static,
    times: &[f64],
    longest: u32,
) -> Result<Vec<Still>, ExportError> {
    let (width, height) = (f64::from(timeline.width), f64::from(timeline.height));
    let scale = (f64::from(longest) / width.max(height)).min(1.0);
    // Frames of a video always have even sides.
    let side = |length: f64| ((length * scale / 2.0).round() as u32).max(1) * 2;
    let size = (side(width), side(height));

    let locate = Arc::new(locate);
    let mut renderer = Renderer::new(size.0, size.1)?;
    renderer.use_pictures(Pictures::new(locate.clone()));
    let prepared = PreparedTimeline::new(timeline);
    let rate = FrameRate::new(timeline.frame_rate);
    let mut readers: HashMap<Id, FrameReader> = HashMap::new();
    let mut stills = vec![];
    for time in times {
        let time = rate.time_of(rate.frame_at(time.max(0.0)));
        let plan = prepared.frame_at(time);
        let mut frames: HashMap<Id, Arc<VideoFrame>> = HashMap::new();
        let mut read = |picture: &Picture| -> Result<(), ExportError> {
            let clip = picture.reel();
            if !readers.contains_key(&clip.id) {
                let reader = FrameReader::open(&locate(&clip.file))?;
                readers.insert(clip.id.clone(), reader);
            }
            let reader = readers.get_mut(&clip.id).expect("just added");
            let frame = reader.frame_at(picture.source_time)?;
            frames.insert(clip.id.clone(), frame);
            Ok(())
        };
        for layer in &plan.layers {
            match layer {
                Layer::Picture(picture) => read(picture)?,
                Layer::Transition { from, to, .. } => {
                    read(from)?;
                    read(to)?;
                }
                Layer::Graphic(_) => {}
            }
        }
        let pending = renderer.draw(&plan, &|p| frames.get(&p.reel().id).cloned());
        let mut frame = nv12_frame(size.0, size.1);
        pending.read_into(&mut frame)?;
        stills.push(in_rgb(&frame));
    }
    Ok(stills)
}

/// Undoes the colors of a video file: BT.709, 16 to 235.
fn in_rgb(frame: &RawFrame) -> Still {
    let (width, height) = (frame.width(), frame.height());
    let mut pixels = Vec::with_capacity((width * height * 3) as usize);
    for y in 0..height as usize {
        let light = &frame.data(0)[y * frame.stride(0)..];
        let color = &frame.data(1)[y / 2 * frame.stride(1)..];
        for x in 0..width as usize {
            let luma = (f32::from(light[x]) - 16.0) * 255.0 / 219.0;
            let chroma = |at: usize| (f32::from(color[x / 2 * 2 + at]) - 128.0) * 255.0 / 224.0;
            let (blue, red) = (chroma(0), chroma(1));
            let rgb = [
                luma + 1.5748 * red,
                luma - 0.1873 * blue - 0.4681 * red,
                luma + 1.8556 * blue,
            ];
            // Converting also limits to 0 and 255.
            pixels.extend(rgb.map(|v| v.round() as u8));
        }
    }
    Still {
        width,
        height,
        pixels,
    }
}

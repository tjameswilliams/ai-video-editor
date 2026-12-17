//! Draws a [`FramePlan`](ave_core::plan::FramePlan) on the GPU.

mod effects;
mod geometry;
mod graphics;
mod renderer;
#[cfg(target_os = "macos")]
mod screen;
mod textures;

use ave_core::model::{Overlay, Timeline, Track, TrackKind};
use ave_graphics::script::{self, SCRIPT};

pub use ave_graphics::Pictures;
pub use geometry::PictureMap;
pub use renderer::{PendingFrame, RenderError, Renderer};
#[cfg(target_os = "macos")]
pub use screen::ScreenFrame;

/// What a timeline uses that cannot be drawn, for people to read. Anything
/// listed would be missing from the picture.
pub fn unsupported(timeline: &Timeline) -> Vec<String> {
    let drawn = |t: &&Track| t.visible && t.kind != TrackKind::Audio;
    let overlays = timeline
        .tracks
        .iter()
        .filter(drawn)
        .flat_map(|t| &t.overlays);
    let size = (f64::from(timeline.width), f64::from(timeline.height));
    let mut unknown: Vec<String> = overlays.filter_map(|o| problem(o, size)).collect();
    unknown.sort();
    unknown.dedup();
    unknown
}

fn problem(overlay: &Overlay, (width, height): (f64, f64)) -> Option<String> {
    if overlay.component != SCRIPT {
        let is_known = ave_graphics::find(&overlay.component).is_some();
        return (!is_known).then(|| format!("the graphic \u{201c}{}\u{201d}", overlay.component));
    }
    let get = |key: &str| overlay.properties.get(key).and_then(|v| v.as_str());
    let place = overlay.first_spot().placement;
    let size = (
        (width * place.width / 100.0) as f32,
        (height * place.height / 100.0) as f32,
    );
    let source = get(script::SOURCE).unwrap_or_default();
    let checked = script::check(source, &overlay.properties, overlay.whole(), size);
    let name = get(script::NAME).unwrap_or("AI graphic");
    let error = checked.err()?;
    Some(format!("the graphic \u{201c}{name}\u{201d} ({error})"))
}

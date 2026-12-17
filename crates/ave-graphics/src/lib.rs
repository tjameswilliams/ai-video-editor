//! Titles, shapes, charts and the other graphics.
//!
//! A graphic is a function from its settings and the time to a tree of
//! [`Node`]s: boxes, text, pictures and drawings. [`Painter`] lays the tree
//! out and draws it. Nothing here knows about the timeline or the video.

mod css;
mod fill;
mod graphics;
mod library;
mod motion;
mod node;
mod paint;
mod pictures;
pub mod script;
mod settings;
mod svg;
mod syntax;
mod text;

pub use css::{Color, Shadow};
pub use graphics::audiogram::{HEARD, RATE};
pub use library::{Category, Graphic, LIBRARY, find, graphic_of};
pub use node::Node;
pub use paint::Painter;
pub use pictures::{Locate, Pictures, picture_size, small_picture};
pub use settings::{Field, Kind, Properties, Settings};
pub use svg::svg_to_png;
pub use text::{font_names, warm_up};

/// The moment a graphic is drawn for, and the box it fills.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Moment {
    /// Seconds since it appeared.
    pub time: f64,
    /// Seconds it stays on screen.
    pub duration: f64,
    /// In project pixels, whatever size the video is drawn at.
    pub width: f32,
    pub height: f32,
}

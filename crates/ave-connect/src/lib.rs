//! Connects the editor with what is outside of it: ComfyUI, which generates
//! media, agents and tools that speak MCP, and the web.

mod brand;
mod comfy;
mod far;
mod fill;
mod graph;
mod guess;
mod identity;
mod links;
mod nodes;
mod outside;
mod painter;
#[cfg(feature = "pretend")]
pub mod pretend;
mod programs;
mod subtitles;
mod tracker;
mod updates;
mod videos;
mod web;
mod workflow;

pub use brand::{Brand, Mark, read_brand};
pub use comfy::{Comfy, Error, Made, Progress, USUAL_ADDRESS};
pub use far::Far;
pub use fill::{Filled, Given, changes, fill, oversized, trial};
pub use graph::{Graph, Node, Spot, shortened, source};
pub use guess::{describe, key};
pub use identity::identity;
pub use links::Links;
pub use nodes::{explain, refine, search};
pub use outside::{Caller, Outside, Reach, Server, addresses, bridge};
pub use painter::{PAINTING_MODEL, Painted, Painter, Painting, SHAPES, SIZES};
pub use programs::{OutsideTool, Program, Programs};
pub use subtitles::Line;
pub use tracker::{
    Following, Seen, TRACKING_MODEL, TRACKING_SETUP, TRACKING_SIDE, Target, Tracker,
};
pub use updates::{FEED, Update, newer};
pub use videos::{Downloader, Film, RELEASES, Subtitles, runs_scripts};
pub use web::{Fetched, Page, Picture, Place, Searcher, download, read_page};
pub use workflow::{Field, Issue, Kind, Loader, Makes, Role, Takes, Workflow, file_input, loader};

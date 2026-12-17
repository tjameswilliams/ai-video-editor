//! Timeline model and the math behind it: pure logic with no files, GPU or clock.
//!
//! Preview and export both ask for a [`plan::FramePlan`] and draw exactly that,
//! which is what keeps them identical.

pub mod clipboard;
pub mod easing;
pub mod edit;
pub mod effects;
pub mod hotspots;
pub mod joining;
pub mod keyframes;
pub mod linked;
pub mod markers;
pub mod model;
pub mod overlays;
pub mod plan;
pub mod reaction;
pub mod scenes;
pub mod settings;
pub mod sharp;
pub mod silence;
pub mod time;
pub mod tracks;
pub mod transcript;
pub mod transitions;
pub mod zoom;

//! Recording from a camera and a microphone.
//!
//! [`Studio`] shows what the chosen [`Equipment`] gives and records it. Times
//! in here are seconds on the clock of the equipment, which keeps sound and
//! picture together however long a recording is.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(feature = "pretend")]
pub mod pretend;
mod studio;
mod take;
mod view;

use std::sync::Arc;

use ave_core::model::Rotation;
pub use ave_media::CameraPicture;
use ave_media::{RawFrame, Sample};

pub use studio::{Level, Studio};
pub use take::Take;

/// What can be recorded with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Device {
    /// Stays the same when it is plugged in again.
    pub id: String,
    pub name: String,
    /// The sizes of a camera's pictures, largest first.
    pub sizes: Vec<(u32, u32)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Camera,
    Microphone,
}

/// What to record.
#[derive(Debug, Clone, PartialEq)]
pub struct Wish {
    /// With the size its pictures should have.
    pub camera: Option<(String, (u32, u32))>,
    pub microphone: Option<String>,
    /// For a camera that stands on its side.
    pub turn: Rotation,
    pub frame_rate: f64,
}

/// The cameras and microphones of a computer. Everything here can take a while.
pub trait Equipment: Send + Sync {
    fn devices(&self, kind: Kind) -> Vec<Device>;

    /// Whether the system lets this app use it. Asks people the first time, and
    /// waits for their answer.
    fn may_use(&self, kind: Kind) -> bool;

    /// Starts giving pictures and sound to `feed` until what is returned is
    /// dropped.
    fn open(&self, wish: &Wish, feed: Arc<dyn Feed>) -> Result<Box<dyn Running>, String>;
}

/// Equipment that is switched on.
pub trait Running: Send + Sync {
    /// What its clock says now.
    fn now(&self) -> f64;
}

/// Where pictures and sound go. Called from threads of the equipment.
pub trait Feed: Send + Sync {
    fn picture(&self, time: f64, picture: RawFrame);
    /// 48,000 samples a second, of which `time` is when the first was heard.
    fn sound(&self, time: f64, samples: &[Sample]);
}

/// What is connected to this computer.
#[cfg(target_os = "macos")]
pub fn equipment() -> Arc<dyn Equipment> {
    Arc::new(mac::Mac)
}

/// Recording does not work on this system yet.
#[cfg(not(target_os = "macos"))]
pub fn equipment() -> Arc<dyn Equipment> {
    struct Nothing;
    impl Equipment for Nothing {
        fn devices(&self, _: Kind) -> Vec<Device> {
            vec![]
        }
        fn may_use(&self, _: Kind) -> bool {
            true
        }
        fn open(&self, _: &Wish, _: Arc<dyn Feed>) -> Result<Box<dyn Running>, String> {
            Err("Recording only works on a Mac for now".into())
        }
    }
    Arc::new(Nothing)
}

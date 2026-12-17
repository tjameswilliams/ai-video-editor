//! Switches cameras and microphones on and off. That takes a while and waits
//! for people's permission, so a thread of its own does it, one thing after the
//! other.

use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::thread;

use async_channel::Sender;
use ave_capture::{Device, Equipment, Kind, Studio, Wish};
use ave_core::model::Rotation;
use ave_core::reaction::Layout;
use serde::{Deserialize, Serialize};

/// The longest side of a picture when the project does not need more.
const ENOUGH: u32 = 1920;

/// What people record with, kept for the next time.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Choices {
    pub only_sound: bool,
    /// Without one, the usual one of the system.
    pub camera: Option<String>,
    pub microphone: Option<String>,
    pub no_sound: bool,
    /// Without one, what suits the project. Not every camera has it.
    pub size: Option<(u32, u32)>,
    pub turn: Rotation,
    /// Whether the picture covers the whole frame.
    pub fills: bool,
    /// Whether people are below what they react to, and not in a corner.
    pub splits: bool,
}

impl Choices {
    /// What to switch on. It is an error when there is nothing to record with.
    fn wish(&self, devices: &Devices, frame: (u32, u32), rate: f64) -> Result<Wish, String> {
        let camera = pick(&devices.cameras, &self.camera).filter(|_| !self.only_sound);
        let microphone = pick(&devices.microphones, &self.microphone);
        let microphone = microphone.filter(|_| self.only_sound || !self.no_sound);
        if camera.is_none() && !self.only_sound {
            return Err("There is no camera. Connect one, or record only sound".into());
        }
        if camera.is_none() && microphone.is_none() {
            return Err("There is no microphone. Connect one to record".into());
        }
        Ok(Wish {
            camera: camera.map(|c| (c.id.clone(), self.size_of(c, frame))),
            microphone: microphone.map(|m| m.id.clone()),
            turn: if camera.is_some() {
                self.turn
            } else {
                Rotation::None
            },
            frame_rate: rate,
        })
    }

    pub fn layout(&self) -> Layout {
        match self.splits {
            true => Layout::Split,
            false => Layout::Corner,
        }
    }

    /// The size this camera's pictures get, before they are turned.
    pub fn size_of(&self, camera: &Device, frame: (u32, u32)) -> (u32, u32) {
        let chosen = self.size.filter(|size| camera.sizes.contains(size));
        chosen.unwrap_or_else(|| best_size(&camera.sizes, frame, self.turn))
    }
}

/// The chosen device, or the usual one when it is not there.
pub fn pick<'a>(devices: &'a [Device], chosen: &Option<String>) -> Option<&'a Device> {
    let chosen = devices.iter().find(|d| Some(&d.id) == chosen.as_ref());
    chosen.or(devices.first())
}

/// The size that gives the most detail when the picture fills the frame, and
/// the least that would be cut off.
fn best_size(sizes: &[(u32, u32)], frame: (u32, u32), turn: Rotation) -> (u32, u32) {
    let frame = turn.turn((f64::from(frame.0), f64::from(frame.1)));
    let longest = ENOUGH.max(frame.0.max(frame.1) as u32);
    let used = |&(width, height): &(u32, u32)| {
        let scale = (f64::from(width) / frame.0).min(f64::from(height) / frame.1);
        (scale * scale * frame.0 * frame.1).round() as u64
    };
    let fitting = sizes.iter().filter(|(w, h)| *w.max(h) <= longest);
    let best = fitting.max_by_key(|s| (used(s), std::cmp::Reverse(s.0 * s.1), s.0));
    let smallest = sizes.iter().min_by_key(|(w, h)| w * h);
    best.or(smallest).copied().unwrap_or((1920, 1080))
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Devices {
    pub cameras: Vec<Device>,
    pub microphones: Vec<Device>,
}

pub enum Report {
    /// What is connected now.
    Devices(Devices),
    /// An answer to the wish with this number.
    Opened(u64, Result<Studio, Problem>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Problem {
    NotAllowed(Kind),
    Other(String),
}

impl Problem {
    pub fn text(&self) -> String {
        match self {
            Self::NotAllowed(kind) => {
                let what = match kind {
                    Kind::Camera => "camera",
                    Kind::Microphone => "microphone",
                };
                format!(
                    "This app may not use the {what}. Allow it in System Settings, under \
                     Privacy & Security, and start this app again"
                )
            }
            Self::Other(text) => text.clone(),
        }
    }
}

enum Order {
    /// Puts away the studio and switches on what is wished for.
    Open {
        number: u64,
        old: Option<Studio>,
        choices: Choices,
        frame: (u32, u32),
        rate: f64,
    },
    PutAway(Studio),
    Look,
}

pub struct Recorder {
    orders: mpsc::Sender<Order>,
    pub studio: Option<Studio>,
    /// How many times something was wished for.
    number: u64,
    /// Whether the last wish is still waiting for its answer.
    pub is_opening: bool,
}

impl Recorder {
    pub fn new(equipment: Arc<dyn Equipment>, reports: Sender<Report>) -> Self {
        let (orders, to_do) = mpsc::channel();
        thread::spawn(move || work(&*equipment, &to_do, &reports));
        Self {
            orders,
            studio: None,
            number: 0,
            is_opening: false,
        }
    }

    /// Switches on what was chosen, and what was on before off.
    pub fn open(&mut self, choices: &Choices, frame: (u32, u32), rate: f64) {
        self.number += 1;
        self.is_opening = true;
        let _ = self.orders.send(Order::Open {
            number: self.number,
            old: self.studio.take(),
            choices: choices.clone(),
            frame,
            rate,
        });
    }

    /// Takes an answer. Nothing happens if something else was wished for since.
    pub fn opened(
        &mut self,
        number: u64,
        studio: Result<Studio, Problem>,
    ) -> Option<Result<(), Problem>> {
        if number != self.number {
            if let Ok(studio) = studio {
                let _ = self.orders.send(Order::PutAway(studio));
            }
            return None;
        }
        self.is_opening = false;
        Some(studio.map(|studio| self.studio = Some(studio)))
    }

    /// Switches everything off.
    pub fn put_away(&mut self) {
        self.number += 1;
        self.is_opening = false;
        if let Some(studio) = self.studio.take() {
            let _ = self.orders.send(Order::PutAway(studio));
        }
    }

    /// Looks what is connected.
    pub fn look(&self) {
        let _ = self.orders.send(Order::Look);
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        // Switching off takes a moment too.
        self.put_away();
    }
}

/// Runs until the recorder is gone.
fn work(equipment: &dyn Equipment, orders: &Receiver<Order>, reports: &Sender<Report>) {
    let look = || {
        let devices = Devices {
            cameras: equipment.devices(Kind::Camera),
            microphones: equipment.devices(Kind::Microphone),
        };
        let _ = reports.send_blocking(Report::Devices(devices.clone()));
        devices
    };
    while let Ok(order) = orders.recv() {
        // Only the last of several wishes counts.
        let mut wished = None;
        let mut wants_look = false;
        for order in std::iter::once(order).chain(orders.try_iter()) {
            match order {
                Order::PutAway(studio) => drop(studio),
                Order::Look => wants_look = true,
                Order::Open {
                    number,
                    old,
                    choices,
                    frame,
                    rate,
                } => {
                    drop(old);
                    wished = Some((number, choices, frame, rate));
                }
            }
        }
        let Some((number, choices, frame, rate)) = wished else {
            if wants_look {
                look();
            }
            continue;
        };
        let opened = choices
            .wish(&look(), frame, rate)
            .map_err(Problem::Other)
            .and_then(|wish| open(equipment, &wish));
        // With nobody there to take it, it is switched off again.
        let _ = reports.send_blocking(Report::Opened(number, opened));
    }
}

fn open(equipment: &dyn Equipment, wish: &Wish) -> Result<Studio, Problem> {
    let wanted = [
        (Kind::Camera, wish.camera.is_some()),
        (Kind::Microphone, wish.microphone.is_some()),
    ];
    for (kind, _) in wanted.iter().filter(|(_, wanted)| *wanted) {
        if !equipment.may_use(*kind) {
            return Err(Problem::NotAllowed(*kind));
        }
    }
    Studio::open(equipment, wish).map_err(Problem::Other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_size_suits_the_project() {
        let webcam = [(1920, 1080), (1280, 960), (640, 480)];
        let laptop = [
            (1552, 1552),
            (1760, 1328),
            (1920, 1080),
            (1080, 1920),
            (640, 480),
        ];
        let phone = [(3840, 2160), (1920, 1440), (1920, 1080)];
        let (wide, tall) = ((1920, 1080), (1080, 1920));
        let best = |sizes: &[_], frame| best_size(sizes, frame, Rotation::None);
        assert_eq!(best(&webcam, wide), (1920, 1080));
        assert_eq!(best(&webcam, tall), (1920, 1080));
        assert_eq!(best(&laptop, wide), (1920, 1080));
        assert_eq!(best(&laptop, tall), (1080, 1920));
        assert_eq!(best(&laptop, (1000, 1000)), (1552, 1552));
        assert_eq!(best(&phone, wide), (1920, 1080));
        assert_eq!(best(&phone, (3840, 2160)), (3840, 2160));
        // On its side, a wide picture is what a tall project needs.
        let turned = best_size(&laptop, tall, Rotation::Clockwise90);
        assert_eq!(turned, (1920, 1080));
        assert_eq!(best(&[(4096, 2160)], wide), (4096, 2160));
        assert_eq!(best(&laptop[2..4], (64, 64)), (1920, 1080));
    }
}

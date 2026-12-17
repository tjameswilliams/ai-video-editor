//! Titles, shapes and other graphics. Each is drawn on a sheet of its own the
//! size it has in the frame, and only again when it looks different. Moving,
//! turning and fading it is left to the GPU.

use std::collections::HashMap;
use std::sync::mpsc::channel;
use std::thread;

use ave_core::model::{Id, Placement};
use ave_core::plan::{FramePlan, Graphic, Layer};
use ave_graphics::{Moment, Node, Painter, Pictures};
use ave_media::PixelLayout;

use crate::geometry::{Affine, PixelBox};
use crate::textures::{GpuPicture, new_picture, write};

/// The longest side of a sheet. Anything larger is drawn at this size.
const MAX_SIDE: f64 = 8192.0;
/// More graphics than this at once are drawn in turns.
const MAX_THREADS: usize = 8;

pub(crate) struct Graphics {
    layout: wgpu::BindGroupLayout,
    pictures: Option<Pictures>,
    sheets: HashMap<Id, Sheet>,
    painters: Vec<Painter>,
}

struct Sheet {
    /// What is on it.
    node: Node,
    page: (f32, f32),
    size: (u32, u32),
    picture: GpuPicture,
    used: bool,
}

/// Where a graphic goes: the pixels it can touch, and for each the place on
/// its sheet.
pub(crate) struct Place {
    pub area: [u32; 4],
    pub to_sheet: Affine,
    /// How many pixels of the sheet one pixel of the canvas covers.
    pub footprint: [f64; 2],
}

/// A sheet to draw on: its content, page size, and where the pixels go.
type Work<'a> = (&'a Node, (f32, f32), (u32, u32), &'a GpuPicture);

impl Graphics {
    pub fn new(layout: wgpu::BindGroupLayout) -> Self {
        Self {
            layout,
            pictures: None,
            sheets: HashMap::new(),
            painters: vec![],
        }
    }

    pub fn use_pictures(&mut self, pictures: Pictures) {
        self.pictures = Some(pictures);
        self.sheets.clear();
    }

    /// Draws the sheets that a plan needs and that are not there yet.
    pub fn prepare(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        plan: &FramePlan,
        canvas: (u32, u32),
    ) {
        let mut stale: Vec<&Id> = vec![];
        for graphic in graphics(plan) {
            let overlay = graphic.overlay;
            let Some(kind) = ave_graphics::graphic_of(&overlay.component, &overlay.properties)
            else {
                continue;
            };
            if place(graphic, canvas).is_none() {
                continue;
            }
            let page = (graphic.size.0 as f32, graphic.size.1 as f32);
            let moment = Moment {
                time: graphic.local_time,
                duration: overlay.whole(),
                width: page.0,
                height: page.1,
            };
            let node = kind.draw(&overlay.properties, &moment);
            let size = sheet_size(&resting_box(graphic, canvas));
            let sheet = self.sheets.get_mut(&overlay.id);
            if let Some(sheet) = sheet.filter(|s| s.size == size) {
                sheet.used = true;
                if sheet.node != node || sheet.page != page {
                    sheet.node = node;
                    sheet.page = page;
                    stale.push(&overlay.id);
                }
                continue;
            }
            let sheet = Sheet {
                node,
                page,
                size,
                picture: new_picture(device, &self.layout, (PixelLayout::Rgba, size.0, size.1)),
                used: true,
            };
            self.sheets.insert(overlay.id.clone(), sheet);
            stale.push(&overlay.id);
        }
        let work: Vec<Work> = stale
            .into_iter()
            .map(|id| &self.sheets[id])
            .map(|s| (&s.node, s.page, s.size, &s.picture))
            .collect();
        if !work.is_empty() {
            draw_sheets(&mut self.painters, work, self.pictures.as_ref(), queue);
        }
    }

    /// The sheet of a graphic that [`Graphics::prepare`] was called for.
    pub fn sheet(&self, graphic: &Graphic) -> Option<(&wgpu::BindGroup, (u32, u32))> {
        let sheet = self.sheets.get(&graphic.overlay.id).filter(|s| s.used)?;
        Some((&sheet.picture.bind_group, sheet.size))
    }

    /// Forgets the sheets not used since the last call.
    pub fn recycle(&mut self) {
        self.sheets.retain(|_, sheet| sheet.used);
        for sheet in self.sheets.values_mut() {
            sheet.used = false;
        }
    }
}

fn graphics<'p, 'a>(plan: &'p FramePlan<'a>) -> impl Iterator<Item = &'p Graphic<'a>> {
    plan.layers.iter().filter_map(|layer| match layer {
        Layer::Graphic(graphic) => Some(graphic),
        _ => None,
    })
}

/// Draws several sheets at the same time, each on one thread.
fn draw_sheets(
    painters: &mut Vec<Painter>,
    work: Vec<Work>,
    pictures: Option<&Pictures>,
    queue: &wgpu::Queue,
) {
    let cores = thread::available_parallelism().map_or(1, usize::from);
    let threads = work.len().min(cores).min(MAX_THREADS);
    while painters.len() < threads {
        painters.push(Painter::new());
    }
    let draw = |painter: &mut Painter, (node, page, size, picture): Work| {
        let output = (size.0 as u16, size.1 as u16);
        let pixels = painter.paint(node, page, output, pictures);
        write(queue, picture, 0, pixels, size.0 * 4);
    };
    let (first, others) = painters.split_first_mut().expect("there is some work");
    let (send, receive) = channel();
    for item in work {
        send.send(item).expect("the other end is right here");
    }
    drop(send);
    let waiting = std::sync::Mutex::new(receive);
    let next = || waiting.lock().expect("nothing panics here").recv().ok();
    thread::scope(|scope| {
        for painter in &mut others[..threads - 1] {
            scope.spawn(|| {
                while let Some(item) = next() {
                    draw(painter, item);
                }
            });
        }
        while let Some(item) = next() {
            draw(first, item);
        }
    });
}

/// A box in pixels of the canvas that can start and end between them.
struct Resting {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Where a graphic is without how it appears and leaves. At rest its edges fall
/// on whole pixels, so that text stays sharp. Between two such places it moves
/// evenly, and not from pixel to pixel.
fn resting_box(graphic: &Graphic, canvas: (u32, u32)) -> Resting {
    let side = |center: f64, length: f64, whole: u32| {
        let whole = f64::from(whole) / 100.0;
        let size = (whole * length).round().max(1.0);
        ((whole * center - size / 2.0).round(), size)
    };
    let sides = |at: &Placement| {
        (
            side(at.x, at.width, canvas.0),
            side(at.y, at.height, canvas.1),
        )
    };
    let path = graphic.path;
    let mix = |from: f64, to: f64| from + (to - from) * path.progress;
    let (from, to) = (sides(&path.from), sides(&path.to));
    Resting {
        x: mix(from.0.0, to.0.0),
        width: mix(from.0.1, to.0.1),
        y: mix(from.1.0, to.1.0),
        height: mix(from.1.1, to.1.1),
    }
}

fn sheet_size(at: &Resting) -> (u32, u32) {
    let (width, height) = (at.width, at.height);
    let fit = (MAX_SIDE / width.max(height)).min(1.0);
    let side = |v: f64| (v * fit).round().max(1.0) as u32;
    (side(width), side(height))
}

/// Where to draw a graphic, if any of it can be seen.
pub(crate) fn place(graphic: &Graphic, canvas: (u32, u32)) -> Option<Place> {
    let pose = graphic.pose;
    if pose.opacity <= 0.0 || pose.scale <= 0.0 {
        return None;
    }
    let at = resting_box(graphic, canvas);
    let (width, height) = (at.width, at.height);
    let center = (
        at.x + width * (0.5 + pose.shift.0),
        at.y + height * (0.5 + pose.shift.1),
    );
    let (sin, cos) = exact_turn(graphic.rotation);
    let (w, h) = (width * pose.scale, height * pose.scale);
    let to_canvas = Affine {
        a: [cos * w, -sin * h, center.0 - (cos * w - sin * h) / 2.0],
        b: [sin * w, cos * h, center.1 - (sin * w + cos * h) / 2.0],
    };
    let corners = [(0.0, 0.0), (1.0, 0.0), (0.0, 1.0), (1.0, 1.0)].map(|c| to_canvas.apply(c));
    // A little extra for the soft edges of one that is turned.
    let reach = |of: fn(&(f64, f64)) -> f64| {
        let values = corners.iter().map(of);
        let low = values.clone().fold(f64::INFINITY, f64::min) - 2.0;
        let high = values.fold(f64::NEG_INFINITY, f64::max) + 2.0;
        (low.floor() as i32, high.ceil() as i32)
    };
    let ((x0, x1), (y0, y1)) = (reach(|c| c.0), reach(|c| c.1));
    let bounds = PixelBox {
        x: x0,
        y: y0,
        width: x1 - x0,
        height: y1 - y0,
    };
    let sheet = sheet_size(&at);
    Some(Place {
        area: bounds.visible(canvas)?,
        to_sheet: to_canvas.inverse(),
        footprint: [f64::from(sheet.0) / w, f64::from(sheet.1) / h],
    })
}

/// Sine and cosine, without rounding errors for quarter turns.
fn exact_turn(degrees: f64) -> (f64, f64) {
    let (sin, cos) = degrees.to_radians().sin_cos();
    let clean = |v: f64| if v.abs() < 1e-9 { 0.0 } else { v };
    (clean(sin), clean(cos))
}

#[cfg(test)]
mod tests {
    use ave_core::keyframes::{Keyframe, Spot};
    use ave_core::model::Overlay;

    use super::*;

    const HD: (u32, u32) = (1920, 1080);

    fn placed(change: impl FnOnce(&mut Overlay), time: f64) -> Option<Place> {
        let mut overlay = Overlay {
            end: 10.0,
            placement: Placement {
                x: 50.0,
                y: 50.0,
                width: 10.0,
                height: 10.0,
            },
            ..Overlay::default()
        };
        change(&mut overlay);
        let graphic = Graphic {
            size: (192.0, 108.0),
            pose: overlay.pose_at(time),
            path: overlay.path_at(time),
            rotation: overlay.spot_at(time).rotation,
            local_time: time,
            overlay: &overlay,
        };
        place(&graphic, HD)
    }

    fn rounded((x, y): (f64, f64)) -> (f64, f64) {
        ((x * 1e6).round() / 1e6, (y * 1e6).round() / 1e6)
    }

    #[test]
    fn a_resting_graphic_lines_up_with_the_pixels() {
        let p = placed(|_| {}, 5.0).unwrap();
        assert_eq!(rounded(p.to_sheet.apply((864.0, 486.0))), (0.0, 0.0));
        assert_eq!(rounded(p.to_sheet.apply((1056.0, 594.0))), (1.0, 1.0));
        assert_eq!(p.footprint, [1.0, 1.0]);
        assert_eq!(p.area, [862, 484, 196, 112]);
    }

    #[test]
    fn turns_run_clockwise_around_the_middle() {
        let p = placed(|o| o.rotation = 90.0, 5.0).unwrap();
        // The top left corner is now at the top right.
        assert_eq!(rounded(p.to_sheet.apply((1014.0, 444.0))), (0.0, 0.0));
        assert_eq!(rounded(p.to_sheet.apply((960.0, 540.0))), (0.5, 0.5));
        assert_eq!(p.footprint, [1.0, 1.0]);
    }

    #[test]
    fn graphics_move_evenly_between_pixels() {
        let spot = |x| Spot {
            placement: Placement {
                x,
                y: 50.0,
                width: 10.0,
                height: 10.0,
            },
            ..Spot::default()
        };
        let moving = |o: &mut Overlay| {
            o.keyframes = [(0.0, 50.0), (8.0, 50.1)]
                .map(|(time, x)| Keyframe {
                    time,
                    spot: spot(x),
                    easing: ave_core::easing::Easing::Linear,
                })
                .to_vec();
        };
        // It goes from pixel 864 to 866, and half way there is at 865.
        let left = |time| {
            let p = placed(moving, time).unwrap();
            rounded(p.to_sheet.inverse().apply((0.0, 0.0))).0
        };
        assert_eq!(
            [0.0, 2.0, 5.0, 8.0].map(left),
            [864.0, 864.5, 865.25, 866.0]
        );
    }

    #[test]
    fn what_cannot_be_seen_is_skipped() {
        assert!(placed(|o| o.opacity = 0.0, 5.0).is_none());
        assert!(placed(|o| o.placement.x = -10.0, 5.0).is_none());
    }

    #[test]
    fn enormous_graphics_are_drawn_smaller() {
        let p = placed(|o| o.placement.width = 1000.0, 5.0).unwrap();
        assert!((p.footprint[0] - 8192.0 / 19200.0).abs() < 1e-9);
        assert_eq!(p.area, [0, 484, 1920, 112]);
    }
}

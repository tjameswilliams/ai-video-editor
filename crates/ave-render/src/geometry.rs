//! Where a picture lands on the canvas, and which part of it shows.

use ave_core::model::{Placement, Rotation};
use ave_core::plan::Picture;
use ave_core::zoom::ZoomView;

/// A box on the canvas in whole pixels. It may reach outside the canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PixelBox {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl PixelBox {
    /// The part on a canvas of the given size as x, y, width and height.
    pub fn visible(&self, canvas: (u32, u32)) -> Option<[u32; 4]> {
        let (x0, y0) = (self.x.max(0), self.y.max(0));
        let x1 = (self.x + self.width).min(canvas.0 as i32);
        let y1 = (self.y + self.height).min(canvas.1 as i32);
        (x1 > x0 && y1 > y0).then(|| [x0 as u32, y0 as u32, (x1 - x0) as u32, (y1 - y0) as u32])
    }
}

/// The largest box with the picture's shape inside its placement, centered.
/// Edges fall on even pixels, so colors stored at half size stay sharp there.
pub fn fit(picture: (f64, f64), placement: &Placement, canvas: (u32, u32)) -> PixelBox {
    let even = |v: f64| ((v / 2.0).round() as i32 * 2).max(2);
    let (cw, ch) = (f64::from(canvas.0), f64::from(canvas.1));
    let width = even(cw * placement.width / 100.0);
    let height = even(ch * placement.height / 100.0);
    let shape = picture.0 / picture.1;
    let fitted_width = even(f64::from(height) * shape).min(width);
    let fitted_height = even(f64::from(width) / shape).min(height);
    let start = |center: f64, size: i32| {
        let edge = center - f64::from(size) / 2.0;
        (edge / 2.0).floor() as i32 * 2
    };
    PixelBox {
        x: start(cw * placement.x / 100.0, fitted_width),
        y: start(ch * placement.y / 100.0, fitted_height),
        width: fitted_width,
        height: fitted_height,
    }
}

/// `x' = a[0] x + a[1] y + a[2]`, and the same with `b` for `y'`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Affine {
    pub a: [f64; 3],
    pub b: [f64; 3],
}

impl Affine {
    fn new(a: [f64; 3], b: [f64; 3]) -> Self {
        Self { a, b }
    }

    /// Applies `self` first, then `next`.
    fn then(self, next: Self) -> Self {
        let row = |r: [f64; 3]| {
            [
                r[0] * self.a[0] + r[1] * self.b[0],
                r[0] * self.a[1] + r[1] * self.b[1],
                r[0] * self.a[2] + r[1] * self.b[2] + r[2],
            ]
        };
        Self::new(row(next.a), row(next.b))
    }

    pub fn apply(&self, (x, y): (f64, f64)) -> (f64, f64) {
        let row = |r: [f64; 3]| r[0] * x + r[1] * y + r[2];
        (row(self.a), row(self.b))
    }

    pub fn inverse(self) -> Self {
        let ([a, b, c], [d, e, f]) = (self.a, self.b);
        let size = a * e - b * d;
        Self::new(
            [e / size, -b / size, (b * f - c * e) / size],
            [-d / size, a / size, (c * d - a * f) / size],
        )
    }

    /// Undoes a clockwise turn of a picture whose sides run 0 to 1.
    fn unrotate(rotation: Rotation) -> Self {
        match rotation {
            Rotation::None => Self::new([1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
            Rotation::Clockwise90 => Self::new([0.0, 1.0, 0.0], [-1.0, 0.0, 1.0]),
            Rotation::Half => Self::new([-1.0, 0.0, 1.0], [0.0, -1.0, 1.0]),
            Rotation::Clockwise270 => Self::new([0.0, -1.0, 1.0], [1.0, 0.0, 0.0]),
        }
    }
}

/// How a picture is turned and cropped before it is placed.
pub struct View {
    /// Turn recorded in the file.
    pub file_rotation: Rotation,
    pub flip_h: bool,
    pub flip_v: bool,
    pub rotation: Rotation,
    pub zoom: ZoomView,
}

impl View {
    /// Size as shown, from the size as stored.
    pub fn displayed(&self, (width, height): (f64, f64)) -> (f64, f64) {
        if self.file_rotation.is_sideways() != self.rotation.is_sideways() {
            (height, width)
        } else {
            (width, height)
        }
    }

    /// From canvas pixels to a position in the stored picture, 0 to 1.
    pub fn canvas_to_source(&self, at: &PixelBox) -> Affine {
        let (w, h) = (f64::from(at.width), f64::from(at.height));
        let into_box = Affine::new(
            [1.0 / w, 0.0, -f64::from(at.x) / w],
            [0.0, 1.0 / h, -f64::from(at.y) / h],
        );
        let k = 1.0 / self.zoom.scale;
        let window = |center: f64| center / 100.0 - 0.5 * k;
        let zoom = Affine::new([k, 0.0, window(self.zoom.x)], [0.0, k, window(self.zoom.y)]);
        let flip = |flip: bool| if flip { (-1.0, 1.0) } else { (1.0, 0.0) };
        let ((fx, ox), (fy, oy)) = (flip(self.flip_h), flip(self.flip_v));
        into_box
            .then(zoom)
            .then(Affine::unrotate(self.rotation))
            .then(Affine::new([fx, 0.0, ox], [0.0, fy, oy]))
            .then(Affine::unrotate(self.file_rotation))
    }
}

/// Where the parts of a clip's picture are in the frame. Positions in both run
/// from 0 to 1. Those in the picture are as seen before the clip flips, turns
/// or zooms it, which is how effects count them.
#[derive(Debug, Clone, Copy)]
pub struct PictureMap(Affine);

impl PictureMap {
    /// `shape` is the size of the clip's picture as seen.
    pub fn new(picture: &Picture, shape: (f64, f64), frame: (u32, u32)) -> Self {
        let clip = picture.clip;
        let view = View {
            file_rotation: Rotation::None,
            flip_h: clip.flip_h,
            flip_v: clip.flip_v,
            rotation: clip.rotation,
            zoom: picture.zoom,
        };
        let at = fit(view.displayed(shape), &clip.placement, frame);
        let (width, height) = (f64::from(frame.0), f64::from(frame.1));
        let pixels = Affine::new([width, 0.0, 0.0], [0.0, height, 0.0]);
        Self(pixels.then(view.canvas_to_source(&at)))
    }

    pub fn frame_to_picture(&self, at: (f64, f64)) -> (f64, f64) {
        self.0.apply(at)
    }

    pub fn picture_to_frame(&self, at: (f64, f64)) -> (f64, f64) {
        self.0.inverse().apply(at)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HD: (u32, u32) = (1920, 1080);

    fn view() -> View {
        View {
            file_rotation: Rotation::None,
            flip_h: false,
            flip_v: false,
            rotation: Rotation::None,
            zoom: ZoomView::NONE,
        }
    }

    fn apply(m: Affine, x: f64, y: f64) -> (f64, f64) {
        let (x, y) = m.apply((x, y));
        ((x * 1e6).round() / 1e6, (y * 1e6).round() / 1e6)
    }

    fn boxed(x: i32, y: i32, width: i32, height: i32) -> PixelBox {
        PixelBox {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn pictures_fit_inside_the_frame() {
        let full = Placement::FULL;
        assert_eq!(fit((1920.0, 1080.0), &full, HD), boxed(0, 0, 1920, 1080));
        assert_eq!(fit((1080.0, 1920.0), &full, HD), boxed(656, 0, 608, 1080));
        assert_eq!(fit((1280.0, 704.0), &full, HD), boxed(0, 12, 1920, 1056));
        // Tiny and extreme shapes still have something to draw.
        assert_eq!(fit((1.0, 10000.0), &full, HD).width, 2);
    }

    #[test]
    fn placement_positions_by_the_center_and_may_leave_the_frame() {
        let corner = Placement {
            x: 100.0,
            y: 0.0,
            width: 25.0,
            height: 25.0,
        };
        let at = fit((1920.0, 1080.0), &corner, HD);
        assert_eq!(at, boxed(1680, -136, 480, 270));
        assert_eq!(at.visible(HD), Some([1680, 0, 240, 134]));
        assert_eq!(boxed(1920, 0, 100, 100).visible(HD), None);
    }

    #[test]
    fn turns_run_clockwise_after_flips() {
        let at = boxed(0, 0, 100, 100);
        let source = |v: View, x, y| apply(v.canvas_to_source(&at), x, y);
        assert_eq!(source(view(), 25.0, 75.0), (0.25, 0.75));
        // Turned clockwise, the stored top left corner shows at the top right.
        let turned = || View {
            rotation: Rotation::Clockwise90,
            ..view()
        };
        assert_eq!(source(turned(), 100.0, 0.0), (0.0, 0.0));
        assert_eq!(source(turned(), 100.0, 100.0), (1.0, 0.0));
        let flipped = View {
            flip_h: true,
            ..turned()
        };
        assert_eq!(source(flipped, 100.0, 0.0), (1.0, 0.0));
        // A turn in the file happens before the clip's own.
        let both = View {
            file_rotation: Rotation::Clockwise90,
            ..turned()
        };
        assert_eq!(source(both, 100.0, 100.0), (0.0, 0.0));
    }

    #[test]
    fn zoom_shows_a_window_of_the_displayed_picture() {
        let at = boxed(0, 0, 100, 100);
        let zoomed = View {
            zoom: ZoomView {
                scale: 2.0,
                x: 75.0,
                y: 25.0,
            },
            ..view()
        };
        let m = zoomed.canvas_to_source(&at);
        assert_eq!(apply(m, 0.0, 0.0), (0.5, 0.0));
        assert_eq!(apply(m, 100.0, 100.0), (1.0, 0.5));
    }

    #[test]
    fn filling_leaves_no_empty_edge() {
        let frames = [HD, (3840, 2160), (1080, 1920), (1080, 1080), (640, 360)];
        for frame in frames {
            for width in (320..4000).step_by(22) {
                for height in (240..4000).step_by(34) {
                    let picture = (f64::from(width), f64::from(height));
                    let at = fit(picture, &Placement::filling(picture, frame), frame);
                    let covers = at.x <= 0
                        && at.y <= 0
                        && at.x + at.width >= frame.0 as i32
                        && at.y + at.height >= frame.1 as i32;
                    assert!(covers, "{picture:?} in {frame:?}: {at:?}");
                }
            }
        }
    }

    #[test]
    fn maps_lead_back_to_where_they_started() {
        let at = boxed(100, -50, 300, 700);
        for rotation in [Rotation::None, Rotation::Clockwise90, Rotation::Half] {
            let turned = View {
                rotation,
                flip_h: true,
                ..view()
            };
            let map = turned.canvas_to_source(&at);
            assert_eq!(apply(map.then(map.inverse()), 30.0, 400.0), (30.0, 400.0));
        }
    }
}

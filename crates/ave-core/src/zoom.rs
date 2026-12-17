//! Zoom cuts: animated zooms to a fixed point or a tracked object.
//!
//! Positions are percent of the displayed frame (after flips and rotation).

use serde::{Deserialize, Serialize};

use crate::easing::{Easing, ramp_envelope};
use crate::model::{Clip, Rotation};

/// A stored zoom cut. Times are seconds from the clip's start on the timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Zoom {
    pub start: f64,
    pub end: f64,
    pub ramp_in: f64,
    pub ramp_out: f64,
    pub x: f64,
    pub y: f64,
    /// Magnification, 1 is none. With [`ObjectTrack::fill`] it is the upper limit.
    pub scale: f64,
    #[serde(default)]
    pub easing: Easing,
    #[serde(default)]
    pub track: Option<ObjectTrack>,
}

/// An object's path, measured on the source file so that trims, speed and
/// orientation changes never invalidate it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectTrack {
    pub points: Vec<TrackPoint>,
    /// Zoom so the object takes up this percent of the frame.
    #[serde(default)]
    pub fill: Option<f64>,
    /// Smoothing width in timeline seconds. 0 is none.
    #[serde(default = "default_smoothing")]
    pub smoothing: f64,
}

impl ObjectTrack {
    pub(crate) fn is_valid(&self) -> bool {
        let fill = self.fill.is_none_or(|f| (5.0..=100.0).contains(&f));
        fill && (0.0..=2.0).contains(&self.smoothing) && !self.points.is_empty()
    }
}

pub fn default_smoothing() -> f64 {
    0.1
}

/// One sample: source-file seconds, then center and size in percent of the
/// source frame before flips and rotation.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TrackPoint {
    pub time: f64,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The visible window: `1 / scale` of the frame, centered on (`x`, `y`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ZoomView {
    pub scale: f64,
    pub x: f64,
    pub y: f64,
}

impl ZoomView {
    pub const NONE: Self = Self {
        scale: 1.0,
        x: 50.0,
        y: 50.0,
    };

    /// Centers on the target, held back from the edges so the window never
    /// leaves the frame.
    fn toward(scale: f64, x: f64, y: f64) -> Self {
        if scale <= 1.0 {
            return Self::NONE;
        }
        let half = 50.0 / scale;
        Self {
            scale,
            x: x.clamp(half, 100.0 - half),
            y: y.clamp(half, 100.0 - half),
        }
    }
}

/// A zoom with its tracked path worked out for the clip's current trim, speed
/// and orientation. Building one is slow, evaluating it is not.
#[derive(Debug, Clone)]
pub struct PreparedZoom {
    zoom: Zoom,
    path: Vec<PathPoint>,
}

#[derive(Debug, Clone, Copy)]
struct PathPoint {
    time: f64,
    x: f64,
    y: f64,
    scale: f64,
}

impl PreparedZoom {
    pub fn new(zoom: &Zoom, clip: &Clip) -> Self {
        let path = zoom
            .track
            .as_ref()
            .map_or_else(Vec::new, |track| build_path(track, zoom.scale, clip));
        Self {
            zoom: zoom.clone(),
            path,
        }
    }

    fn view_at(&self, t: f64) -> ZoomView {
        let z = &self.zoom;
        let progress = ramp_envelope(t, z.start, z.end, z.ramp_in, z.ramp_out, z.easing);
        let target = sample(&self.path, t).unwrap_or(PathPoint {
            time: t,
            x: z.x,
            y: z.y,
            scale: z.scale,
        });
        ZoomView::toward(1.0 + (target.scale - 1.0) * progress, target.x, target.y)
    }
}

/// The view at `t` seconds into the clip. The first zoom covering `t` wins.
pub fn view_at(zooms: &[PreparedZoom], t: f64) -> ZoomView {
    zooms
        .iter()
        .find(|z| t >= z.zoom.start && t <= z.zoom.end)
        .map_or(ZoomView::NONE, |z| z.view_at(t))
}

fn build_path(track: &ObjectTrack, max_scale: f64, clip: &Clip) -> Vec<PathPoint> {
    // Samples this close outside the trim still count, to absorb rounding.
    const SLACK: f64 = 1e-3;
    let mut points: Vec<TrackPoint> = track
        .points
        .iter()
        .filter(|p| p.time >= clip.trim_start - SLACK && p.time <= clip.trim_end + SLACK)
        .map(|p| TrackPoint {
            time: clip.source_to_local(p.time),
            ..orient(*p, clip)
        })
        .collect();
    points.sort_by(|a, b| a.time.total_cmp(&b.time));

    let smooth = |value: fn(&TrackPoint) -> f64, sigma: f64| smooth_series(&points, value, sigma);
    let xs = smooth(|p| p.x, track.smoothing);
    let ys = smooth(|p| p.y, track.smoothing);
    let scales = match track.fill.filter(|f| *f > 0.0) {
        Some(fill) => {
            // Size pulses (wing beats, limbs) more than position, so smooth it harder.
            let sigma = (track.smoothing * 2.0).max(0.2);
            let widths = smooth(|p| p.width, sigma);
            let heights = smooth(|p| p.height, sigma);
            let fit = |size: f64| fill / size.max(0.1);
            widths
                .iter()
                .zip(&heights)
                .map(|(w, h)| fit(*w).min(fit(*h)).min(max_scale).max(1.0))
                .collect()
        }
        None => vec![max_scale; points.len()],
    };
    points
        .iter()
        .enumerate()
        .map(|(i, p)| PathPoint {
            time: p.time,
            x: xs[i].clamp(0.0, 100.0),
            y: ys[i].clamp(0.0, 100.0),
            scale: scales[i],
        })
        .collect()
}

/// Source frame to displayed frame: flips first, then rotation.
fn orient(p: TrackPoint, clip: &Clip) -> TrackPoint {
    let (x, y) = to_shown((p.x, p.y), clip);
    let (width, height) = if clip.rotation.is_sideways() {
        (p.height, p.width)
    } else {
        (p.width, p.height)
    };
    TrackPoint {
        x,
        y,
        width,
        height,
        ..p
    }
}

/// A place in the source frame, in percent, as it is in the displayed frame.
pub fn to_shown((x, y): (f64, f64), clip: &Clip) -> (f64, f64) {
    let x = if clip.flip_h { 100.0 - x } else { x };
    let y = if clip.flip_v { 100.0 - y } else { y };
    turned((x, y), clip.rotation)
}

/// Inverse of [`to_shown`].
pub fn to_source_frame(shown: (f64, f64), clip: &Clip) -> (f64, f64) {
    use crate::model::Rotation::*;
    let back = match clip.rotation {
        Clockwise90 => Clockwise270,
        Clockwise270 => Clockwise90,
        same => same,
    };
    let (x, y) = turned(shown, back);
    let x = if clip.flip_h { 100.0 - x } else { x };
    let y = if clip.flip_v { 100.0 - y } else { y };
    (x, y)
}

fn turned((x, y): (f64, f64), rotation: Rotation) -> (f64, f64) {
    use crate::model::Rotation::*;
    match rotation {
        None => (x, y),
        Clockwise90 => (100.0 - y, x),
        Half => (100.0 - x, 100.0 - y),
        Clockwise270 => (y, 100.0 - x),
    }
}

/// Gaussian-weighted local linear fit. Unlike a moving average it does not lag
/// at the ends, where a fast object would drift off center.
fn smooth_series(points: &[TrackPoint], value: fn(&TrackPoint) -> f64, sigma: f64) -> Vec<f64> {
    if sigma <= 0.0 || points.len() < 3 {
        return points.iter().map(value).collect();
    }
    let reach = sigma * 3.0;
    let mut first = 0;
    points
        .iter()
        .map(|center| {
            while center.time - points[first].time > reach {
                first += 1;
            }
            let (mut s0, mut s1, mut s2, mut v0, mut v1) = (0.0, 0.0, 0.0, 0.0, 0.0);
            for p in points[first..]
                .iter()
                .take_while(|p| p.time - center.time <= reach)
            {
                let dt = p.time - center.time;
                let weight = (-0.5 * (dt / sigma).powi(2)).exp();
                s0 += weight;
                s1 += weight * dt;
                s2 += weight * dt * dt;
                v0 += weight * value(p);
                v1 += weight * dt * value(p);
            }
            let det = s0 * s2 - s1 * s1;
            if det > 1e-9 * s0 * s0 {
                (s2 * v0 - s1 * v1) / det
            } else {
                v0 / s0
            }
        })
        .collect()
}

/// Interpolates along the path, holding the end values outside it.
fn sample(path: &[PathPoint], t: f64) -> Option<PathPoint> {
    let next = path.partition_point(|p| p.time <= t);
    if next == 0 {
        return path.first().copied();
    }
    let a = path[next - 1];
    let Some(b) = path.get(next) else {
        return Some(a);
    };
    let k = (t - a.time) / (b.time - a.time);
    let mix = |from: f64, to: f64| from + (to - from) * k;
    Some(PathPoint {
        time: t,
        x: mix(a.x, b.x),
        y: mix(a.y, b.y),
        scale: mix(a.scale, b.scale),
    })
}

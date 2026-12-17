//! What areas are filled with: a color, or colors that run into each other.
//! Gradients are written and drawn as in CSS.

use std::f64::consts::{FRAC_PI_2, TAU};

use vello_cpu::PaintType;
use vello_cpu::kurbo::{Affine, Point};
use vello_cpu::peniko::{
    ColorStop, Extend, Gradient as Paint, GradientKind, LinearGradientPosition,
    RadialGradientPosition, SweepGradientPosition,
};

use crate::css::{Color, split_outside_brackets};

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Fill {
    Color(Color),
    Gradient(Gradient),
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Gradient {
    shape: Shape,
    stops: Vec<(Color, Option<Length>)>,
    repeats: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Shape {
    /// In degrees, clockwise from the top.
    Straight(f64),
    /// Towards a side or corner, as -1, 0 or 1 across and down.
    Towards(f64, f64),
    Round {
        circle: bool,
        size: Size,
        center: (Length, Length),
    },
    /// Around a point, from an angle in degrees.
    Around { from: f64, center: (Length, Length) },
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Size {
    ClosestSide,
    ClosestCorner,
    FarthestSide,
    FarthestCorner,
    Given(Length, Length),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Length {
    Pixels(f64),
    /// From 0 to 1.
    Part(f64),
}

impl Length {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let length = match (text.strip_suffix('%'), text.strip_suffix("px")) {
            (Some(percent), _) => Self::Part(percent.trim().parse::<f64>().ok()? / 100.0),
            (None, pixels) => Self::Pixels(pixels.unwrap_or(text).trim().parse().ok()?),
        };
        let (Self::Pixels(number) | Self::Part(number)) = length;
        number.is_finite().then_some(length)
    }

    pub(crate) fn of(self, whole: f64) -> f64 {
        match self {
            Self::Pixels(pixels) => pixels,
            Self::Part(part) => part * whole,
        }
    }
}

impl From<Color> for Fill {
    fn from(color: Color) -> Self {
        Self::Color(color)
    }
}

impl Fill {
    pub const CLEAR: Self = Self::Color(Color::CLEAR);

    pub fn is_clear(&self) -> bool {
        matches!(self, Self::Color(color) if color.is_clear())
    }

    /// Reads a color or a gradient, or tells what is wrong with it.
    pub fn parse(text: &str) -> Result<Self, String> {
        let text = text.trim();
        let Some((name, rest)) = text
            .split_once('(')
            .filter(|(n, _)| n.ends_with("gradient"))
        else {
            let color = Color::parse(text).map(Self::Color);
            return color.ok_or_else(|| format!("\"{text}\" is not a color or a gradient"));
        };
        let wrong = |what: &str| format!("{what} in the gradient \"{text}\"");
        let inside = rest
            .strip_suffix(')')
            .ok_or_else(|| wrong("a bracket is missing"))?;
        let mut parts = split_outside_brackets(inside, |c| c == ',')
            .into_iter()
            .peekable();
        let first = parts.peek().map_or("", |p| p.trim());
        let name = name.trim();
        let (repeats, kind) = match name.strip_prefix("repeating-") {
            Some(kind) => (true, kind),
            None => (false, name),
        };
        let given = match kind {
            "linear-gradient" => straight(first),
            "radial-gradient" => round(first),
            "conic-gradient" => around(first),
            _ => return Err(format!("there is no {name}")),
        };
        let shape = match given {
            Some(shape) => {
                parts.next();
                shape
            }
            None => match kind {
                "linear-gradient" => Shape::Straight(180.0),
                "radial-gradient" => round("circle").map(as_ellipse).expect("it is right here"),
                _ => around("from 0deg").expect("it is right here"),
            },
        };
        let mut stops = vec![];
        for part in parts {
            let mut words = split_outside_brackets(part, char::is_whitespace).into_iter();
            let color = words.next().unwrap_or_default();
            let color = Color::parse(color)
                .ok_or_else(|| wrong(&format!("\"{}\" is not a color", part.trim())))?;
            let mut places = vec![];
            for word in words {
                let place = match kind {
                    "conic-gradient" => degrees(word).map(|d| Length::Part(d / 360.0)),
                    _ => None,
                };
                let place = place.or_else(|| Length::parse(word));
                places.push(place.ok_or_else(|| wrong(&format!("\"{word}\" is not a place")))?);
            }
            if places.is_empty() {
                stops.push((color, None));
            }
            stops.extend(places.into_iter().map(|place| (color, Some(place))));
        }
        match stops.len() {
            0 => Err(wrong("there are no colors")),
            1 => Ok(Self::Color(stops[0].0)),
            _ => Ok(Self::Gradient(Gradient {
                shape,
                stops,
                repeats,
            })),
        }
    }

    /// How to fill an area of this size, and how to place that.
    pub fn paint(&self, size: (f64, f64)) -> (PaintType, Affine) {
        match self {
            Self::Color(color) => (color.paint().into(), Affine::IDENTITY),
            Self::Gradient(gradient) => gradient.paint(size),
        }
    }
}

impl Gradient {
    fn paint(&self, (width, height): (f64, f64)) -> (PaintType, Affine) {
        // `long` is the length that the places of the colors are on.
        let (long, place) = match self.shape {
            Shape::Straight(degrees) => slanted(degrees.to_radians(), (width, height)),
            Shape::Towards(x, y) => {
                // Such that the color halfway runs through the other corners.
                let (across, down) = match (x, y) {
                    (0.0, _) | (_, 0.0) => (x, y),
                    _ => (x * height, y * width),
                };
                slanted(across.atan2(-down), (width, height))
            }
            Shape::Round {
                circle,
                size,
                center,
            } => {
                let center = (center.0.of(width), center.1.of(height));
                let (across, down) = radii(circle, size, center, (width, height));
                let place = Affine::translate(center)
                    * Affine::scale_non_uniform(1.0, (down / across).max(1e-6));
                (across, place)
            }
            Shape::Around { from, center } => {
                let center = (center.0.of(width), center.1.of(height));
                let turn = Affine::rotate(from.to_radians() - FRAC_PI_2);
                (1.0, Affine::translate(center) * turn)
            }
        };
        let long = long.max(1e-3);
        let stops = self.resolve(long);
        // The library wants the colors on a line from 0 to 1.
        let is_round = !matches!(self.shape, Shape::Straight(_) | Shape::Towards(..));
        let start = if is_round { 0.0 } else { stops[0].1.min(0.0) };
        let mut end = stops[stops.len() - 1].1;
        if self.repeats {
            end = end.max(start + 1e-3);
        } else {
            end = end.max(1.0);
        }
        let around = matches!(self.shape, Shape::Around { .. });
        if around {
            end = if self.repeats { end.min(1.0) } else { 1.0 };
        }
        let start = if self.repeats && !is_round {
            stops[0].1
        } else {
            start
        };
        let span = (end - start).max(1e-6);
        let on_line = |at: f64| ((at - start) / span).clamp(0.0, 1.0) as f32;
        let line = stops.iter().map(|&(color, at)| ColorStop {
            offset: on_line(at),
            color: color.paint().into(),
        });
        let kind: GradientKind = match self.shape {
            Shape::Straight(_) | Shape::Towards(..) => LinearGradientPosition {
                start: Point::new(start * long, 0.0),
                end: Point::new(end.max(start + 1e-3) * long, 0.0),
            }
            .into(),
            Shape::Round { .. } => {
                RadialGradientPosition::new(Point::ZERO, (end * long) as f32).into()
            }
            Shape::Around { .. } => {
                SweepGradientPosition::new(Point::ZERO, 0.0, (end * TAU) as f32).into()
            }
        };
        let paint = Paint {
            kind,
            extend: if self.repeats {
                Extend::Repeat
            } else {
                Extend::Pad
            },
            ..Paint::default()
        };
        let line: Vec<ColorStop> = line.collect();
        (paint.with_stops(line.as_slice()).into(), place)
    }

    /// Gives every color a place from 0 to 1 and beyond, never going back.
    fn resolve(&self, long: f64) -> Vec<(Color, f64)> {
        let last = self.stops.len() - 1;
        let mut places: Vec<Option<f64>> = vec![];
        let mut reached = f64::NEG_INFINITY;
        for (i, (_, given)) in self.stops.iter().enumerate() {
            let given = given.map(|length| match length {
                Length::Part(part) => part,
                Length::Pixels(pixels) => pixels / long,
            });
            let place = match (given, i) {
                (None, 0) => Some(0.0),
                (None, i) if i == last => Some(1.0),
                (given, _) => given,
            };
            let place = place.map(|p| p.max(reached));
            reached = place.unwrap_or(reached);
            places.push(place);
        }
        // Those in between are spread evenly.
        let mut i = 0;
        while i <= last {
            if places[i].is_none() {
                let next = (i..=last).find(|j| places[*j].is_some()).unwrap_or(last);
                let from = places[i - 1].unwrap_or(0.0);
                let to = places[next].unwrap_or(1.0);
                let steps = (next - i + 1) as f64;
                for (step, place) in places[i..next].iter_mut().enumerate() {
                    *place = Some(from + (to - from) * (step + 1) as f64 / steps);
                }
                i = next;
            }
            i += 1;
        }
        let colors = self.stops.iter().map(|(color, _)| *color);
        colors
            .zip(places.into_iter().map(|p| p.unwrap_or(0.0)))
            .collect()
    }
}

/// A line through the middle at an angle, just long enough for the corners to
/// get the first and last color.
fn slanted(angle: f64, (width, height): (f64, f64)) -> (f64, Affine) {
    let (sin, cos) = angle.sin_cos();
    let long = (width * sin).abs() + (height * cos).abs();
    let start = (
        width / 2.0 - sin * long / 2.0,
        height / 2.0 + cos * long / 2.0,
    );
    (
        long,
        Affine::translate(start) * Affine::rotate(angle - FRAC_PI_2),
    )
}

fn radii(circle: bool, size: Size, (x, y): (f64, f64), (w, h): (f64, f64)) -> (f64, f64) {
    let near = (x.abs().min((w - x).abs()), y.abs().min((h - y).abs()));
    let far = (x.abs().max((w - x).abs()), y.abs().max((h - y).abs()));
    let (across, down) = match (size, circle) {
        (Size::Given(across, down), _) => (across.of(w), down.of(h)),
        (Size::ClosestSide, true) => (near.0.min(near.1), near.0.min(near.1)),
        (Size::FarthestSide, true) => (far.0.max(far.1), far.0.max(far.1)),
        (Size::ClosestCorner, true) => (near.0.hypot(near.1), near.0.hypot(near.1)),
        (Size::FarthestCorner, true) => (far.0.hypot(far.1), far.0.hypot(far.1)),
        (Size::ClosestSide, false) => near,
        (Size::FarthestSide, false) => far,
        // An ellipse through a corner has the shape of the one at the sides.
        (Size::ClosestCorner, false) => (near.0 * 2f64.sqrt(), near.1 * 2f64.sqrt()),
        (Size::FarthestCorner, false) => (far.0 * 2f64.sqrt(), far.1 * 2f64.sqrt()),
    };
    (across.max(1e-3), down.max(1e-3))
}

fn as_ellipse(shape: Shape) -> Shape {
    match shape {
        Shape::Round { size, center, .. } => Shape::Round {
            circle: false,
            size,
            center,
        },
        other => other,
    }
}

fn degrees(text: &str) -> Option<f64> {
    let units = [("deg", 1.0), ("turn", 360.0), ("rad", 360.0 / TAU)];
    let read = |(unit, times): (&str, f64)| {
        let number: f64 = text.trim().strip_suffix(unit)?.parse().ok()?;
        number.is_finite().then_some(number * times)
    };
    units.into_iter().find_map(read)
}

/// Where something is, such as `50% 45%`, `center` or `top left`.
pub(crate) fn place(text: &str) -> Option<(Length, Length)> {
    let (mut x, mut y) = (None, None);
    let words: Vec<_> = text.split_whitespace().collect();
    if words.is_empty() || words.len() > 2 {
        return None;
    }
    for word in words {
        match word {
            "left" => x = Some(Length::Part(0.0)),
            "right" => x = Some(Length::Part(1.0)),
            "top" => y = Some(Length::Part(0.0)),
            "bottom" => y = Some(Length::Part(1.0)),
            "center" => {}
            _ => {
                let length = Length::parse(word)?;
                if x.is_none() {
                    x = Some(length)
                } else {
                    y = Some(length)
                }
            }
        }
    }
    let middle = Length::Part(0.5);
    Some((x.unwrap_or(middle), y.unwrap_or(middle)))
}

fn straight(text: &str) -> Option<Shape> {
    let Some(sides) = text.strip_prefix("to ") else {
        return degrees(text).map(Shape::Straight);
    };
    let (mut x, mut y) = (0.0, 0.0);
    for side in sides.split_whitespace() {
        match side {
            "left" => x = -1.0,
            "right" => x = 1.0,
            "top" => y = -1.0,
            "bottom" => y = 1.0,
            _ => return None,
        }
    }
    Some(Shape::Towards(x, y))
}

/// Such as `circle at 50% 45%` or `ellipse 90% 70% at center`.
fn round(text: &str) -> Option<Shape> {
    let (form, center) = match text.split_once("at ") {
        Some((form, center)) if form.is_empty() || form.ends_with(' ') => (form, place(center)?),
        _ => (text, place("center")?),
    };
    let mut circle = None;
    let mut size = Size::FarthestCorner;
    let mut lengths = vec![];
    for word in form.split_whitespace() {
        match word {
            "circle" => circle = Some(true),
            "ellipse" => circle = Some(false),
            "closest-side" => size = Size::ClosestSide,
            "closest-corner" => size = Size::ClosestCorner,
            "farthest-side" => size = Size::FarthestSide,
            "farthest-corner" => size = Size::FarthestCorner,
            _ => lengths.push(Length::parse(word)?),
        }
    }
    match lengths[..] {
        [] => {}
        [radius] => size = Size::Given(radius, radius),
        [across, down] => size = Size::Given(across, down),
        _ => return None,
    }
    Some(Shape::Round {
        circle: circle.unwrap_or(lengths.len() == 1),
        size,
        center,
    })
}

/// Such as `from 90deg at 50% 50%`.
fn around(text: &str) -> Option<Shape> {
    let (from, center) = match text.split_once("at ") {
        Some((from, center)) => (from.trim(), place(center)?),
        None => (text, place("center")?),
    };
    let from = match from.strip_prefix("from ") {
        Some(angle) => degrees(angle)?,
        None if from.is_empty() && text.starts_with("at ") => 0.0,
        None => return None,
    };
    Some(Shape::Around { from, center })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gradient(text: &str) -> Gradient {
        match Fill::parse(text) {
            Ok(Fill::Gradient(gradient)) => gradient,
            other => panic!("{text}: {other:?}"),
        }
    }

    #[test]
    fn reads_gradients() {
        let g = gradient("linear-gradient(90deg, rgba(0, 0, 0, 0.5) 10%, white, red 30px)");
        assert_eq!(g.shape, Shape::Straight(90.0));
        let places: Vec<_> = g.resolve(100.0).iter().map(|s| s.1).collect();
        assert_eq!(places, [0.1, 0.2, 0.3]);
        let g = gradient("linear-gradient(to bottom right, red, blue)");
        assert_eq!(g.shape, Shape::Towards(1.0, 1.0));
        let g = gradient("linear-gradient(red, blue)");
        assert_eq!(g.shape, Shape::Straight(180.0));
        let g = gradient("radial-gradient(ellipse 90% 70% at 50% 48%, red 32%, blue)");
        let size = Size::Given(Length::Part(0.9), Length::Part(0.7));
        assert!(matches!(g.shape, Shape::Round { circle: false, size: s, .. } if s == size));
        let g = gradient("radial-gradient(circle at top, red, blue)");
        let center = (Length::Part(0.5), Length::Part(0.0));
        assert!(matches!(g.shape, Shape::Round { circle: true, center: c, .. } if c == center));
        assert!(gradient("repeating-linear-gradient(45deg, red 0 4px, blue 4px 8px)").repeats);
        gradient("conic-gradient(from 90deg at center, red 0deg, blue 1turn)");
    }

    #[test]
    fn tells_what_is_wrong() {
        let wrong = |text: &str| Fill::parse(text).unwrap_err();
        assert!(wrong("reddish").contains("not a color"));
        assert!(wrong("linear-gradient(90deg, reddish, blue)").contains("\"reddish\""));
        assert!(wrong("linear-gradient(red 5em, blue)").contains("\"5em\""));
        assert!(wrong("mesh-gradient(red, blue)").contains("there is no"));
        assert!(wrong("linear-gradient(red, blue").contains("bracket"));
        assert!(wrong("linear-gradient(90deg)").contains("no colors"));
    }

    #[test]
    fn places_never_go_back() {
        let g = gradient("linear-gradient(red 50%, blue 20%, white)");
        let places: Vec<_> = g.resolve(1.0).iter().map(|s| s.1).collect();
        assert_eq!(places, [0.5, 0.5, 1.0]);
    }
}

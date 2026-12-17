//! Pointing at things in the video.

use std::f64::consts::TAU;

use vello_cpu::kurbo::{Affine, Ellipse, Shape};

use crate::css::{Color, Shadow};
use crate::library::{Category, Graphic};
use crate::motion::{ramp, spring};
use crate::node::{Line, Node, Text, Wrap};
use crate::settings::{Field, Kind};

/// Lines are drawn on a square page that is stretched over the box.
const PAGE: f64 = 200.0;

pub const CIRCLE: Graphic = Graphic {
    id: "callout.circle",
    name: "Circle callout",
    category: Category::Annotations,
    about: "A circle that is drawn around something, then gently pulses.",
    seconds: 3.0,
    place: [50.0, 50.0, 12.0, 21.33],
    fields: &[
        Field::color("strokeColor", "Color", "#ff3b30"),
        Field::number("strokeWidth", "Thickness", 6.0, (1.0, 80.0), 1.0),
        Field::color("fillColor", "Fill", "transparent"),
        Field::number("drawDuration", "Draw for", 0.6, (0.0, 60.0), 0.1),
        Field::new("pulse", "Pulse", Kind::Toggle(true)),
    ],
    example: r#"{ "strokeWidth": 8 }"#,
    draw: |s, at| {
        let draw_for = s.number("drawDuration");
        let width = s.number("strokeWidth");
        let pulse = if s.is_on("pulse") {
            1.0 + 0.03 * ((at.time - draw_for) * TAU * 1.1).sin()
        } else {
            1.0
        };
        let center = (PAGE / 2.0, PAGE / 2.0);
        let radius = PAGE / 2.0 - width;
        // Starts at the top.
        let circle = Ellipse::new(center, (radius, radius), 0.0);
        let path = Affine::rotate_about(-TAU / 4.0, center) * circle.to_path(0.05);
        let shown = ramp(at.time, 0.0, draw_for);
        let line = Line {
            fill: s.color("fillColor").into(),
            shown: (shown < 1.0).then_some(TAU * radius * shown),
            ..Line::new(path, s.color("strokeColor"), width)
        };
        Node::page().child(
            Node::drawing((PAGE, PAGE), true, vec![line])
                .full_width()
                .full_height()
                .scale(pulse),
        )
    },
};

pub const ARROW: Graphic = Graphic {
    id: "callout.arrow",
    name: "Arrow callout",
    category: Category::Annotations,
    about: "An arrow that grows towards something, with an optional label at its start.",
    seconds: 3.0,
    place: [50.0, 50.0, 15.0, 26.67],
    fields: &[
        Field::color("color", "Color", "#ffcc00"),
        Field::number("thickness", "Thickness", 8.0, (1.0, 80.0), 1.0),
        Field::choice(
            "direction",
            "Points",
            "down",
            &[
                ("up", "Up"),
                ("down", "Down"),
                ("left", "Left"),
                ("right", "Right"),
                ("upLeft", "Up and left"),
                ("upRight", "Up and right"),
                ("downLeft", "Down and left"),
                ("downRight", "Down and right"),
            ],
        ),
        Field::text("label", "Label", ""),
        Field::color("labelColor", "Label color", "#ffffff"),
        Field::size("labelSize", "Label size", 28.0),
    ],
    example: r#"{ "label": "Here" }"#,
    draw: |s, at| {
        let (dx, dy) = match s.choice("direction") {
            "up" => (0.0, -1.0),
            "left" => (-1.0, 0.0),
            "right" => (1.0, 0.0),
            "upLeft" => (-0.7, -0.7),
            "upRight" => (0.7, -0.7),
            "downLeft" => (-0.7, 0.7),
            "downRight" => (0.7, 0.7),
            _ => (0.0, 1.0),
        };
        let (color, width) = (s.color("color"), s.number("thickness"));
        let (center, length) = (PAGE / 2.0, PAGE * 0.45);
        let along = |part: f64| (center + dx * length * part, center + dy * length * part);
        let drawn = spring(at.time, 18.0, 120.0);
        let (tail, tip) = (along(-1.0), along(1.0));
        let mut lines = vec![Line::straight(tail, along(2.0 * drawn - 1.0), color, width)];
        if drawn > 0.9 {
            let head = PAGE * 0.1;
            for side in [0.6, -0.6] {
                let end = (
                    tip.0 - dx * head - dy * head * side,
                    tip.1 - dy * head + dx * head * side,
                );
                lines.push(Line::straight(tip, end, color, width));
            }
        }
        let page = Node::page().child(
            Node::drawing((PAGE, PAGE), true, lines)
                .full_width()
                .full_height(),
        );
        let label = s.text("label");
        if label.is_empty() {
            return page;
        }
        // Just behind the start of the arrow, but never outside the box.
        let size = s.size("labelSize");
        let start = |start: f64, side: f32, direction: f64| {
            let at = start / PAGE * f64::from(side) - direction * f64::from(size) * 0.9;
            let room = f64::from(size) * 0.6;
            at.clamp(room, (f64::from(side) - room).max(room)) - f64::from(side) / 2.0
        };
        let (x, y) = (start(tail.0, at.width, dx), start(tail.1, at.height, dy));
        let across = if dx < 0.0 {
            taffy::AlignItems::FLEX_END
        } else if dx > 0.0 {
            taffy::AlignItems::FLEX_START
        } else {
            taffy::AlignItems::CENTER
        };
        // Text at the sides starts or ends at the edge.
        let x = if dx == 0.0 { x } else { 0.0 };
        let label = Text::new(label, size, s.color("labelColor"))
            .wrap(Wrap::Never)
            .node()
            .opacity(ramp(at.time, 0.25, 0.5))
            .shift(x, y);
        page.child(
            Node::page()
                .floating()
                .centered()
                .align(across)
                .child(label),
        )
    },
};

pub const POINTER: Graphic = Graphic {
    id: "callout.pointer",
    name: "Pointer dot",
    category: Category::Annotations,
    about: "A small pulsing dot with a label, for when a circle or an arrow is too much.",
    seconds: 3.0,
    place: [50.0, 50.0, 15.0, 15.0],
    fields: &[
        Field::color("color", "Color", "#00d4ff"),
        Field::number("dotRadius", "Dot size", 10.0, (1.0, 500.0), 1.0),
        Field::text("label", "Label", "Look here"),
        Field::color("labelColor", "Label color", "#ffffff"),
        Field::size("labelSize", "Label size", 24.0),
    ],
    example: "{}",
    draw: |s, at| {
        let radius = s.size("dotRadius");
        let color = s.color("color");
        let pulse = 1.0 + 0.25 * (at.time * TAU * 1.4).sin();
        let glow = Shadow {
            x: 0.0,
            y: 0.0,
            blur: radius * pulse as f32 * 1.5,
            grow: 0.0,
            color,
        };
        let dot = Node::row()
            .width(radius * 2.0)
            .height(radius * 2.0)
            .firm()
            .oval()
            .fill(color)
            .shadow(glow)
            .scale(spring(at.time, 14.0, 180.0) * pulse);
        let page = Node::page().centered().gap(radius).child(dot);
        let label = s.text("label");
        if label.is_empty() {
            return page;
        }
        let shadow = Shadow {
            x: 0.0,
            y: 1.0,
            blur: 3.0,
            grow: 0.0,
            color: Color::BLACK.faded(0.6),
        };
        page.child(
            Text::new(label, s.size("labelSize"), s.color("labelColor"))
                .weight(700.0)
                .shadows(vec![shadow])
                .wrap(Wrap::Never)
                .node()
                .opacity(ramp(at.time, 0.25, 0.5)),
        )
    },
};

pub const HIGHLIGHT: Graphic = Graphic {
    id: "annotation.highlight",
    name: "Highlight",
    category: Category::Annotations,
    about: "A see-through marker that wipes over something, such as a line of text.",
    seconds: 3.0,
    place: [50.0, 50.0, 30.0, 8.0],
    fields: &[
        Field::color("color", "Color", "#ffff00"),
        Field::number("opacity", "Strength", 0.35, (0.0, 1.0), 0.01),
        Field::pixels("borderRadius", "Corners", 8.0),
        Field::pixels("padding", "Padding", 6.0),
    ],
    example: "{}",
    draw: |s, at| {
        let padding = s.size("padding");
        Node::page().padding(padding, padding).child(
            Node::row()
                .part_width(ramp(at.time, 0.0, 0.4))
                .full_height()
                .fill(s.color("color"))
                .opacity(s.number("opacity"))
                .radius(s.size("borderRadius")),
        )
    },
};

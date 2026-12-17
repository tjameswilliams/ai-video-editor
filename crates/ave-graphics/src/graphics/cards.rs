//! Lower thirds and title cards.

use taffy::{AlignItems, JustifyContent};

use crate::css::{Color, Shadow};
use crate::library::{Category, Graphic};
use crate::motion::{between, ramp, spring};
use crate::node::{Align, Node, Text, Wrap};
use crate::settings::Field;

fn soft_shadow(y: f32, blur: f32) -> Vec<Shadow> {
    vec![Shadow {
        x: 0.0,
        y,
        blur,
        grow: 0.0,
        color: Color::BLACK.faded(0.8),
    }]
}

pub const CLASSIC: Graphic = Graphic {
    id: "lowerThird.classic",
    name: "Lower third, classic",
    category: Category::Titles,
    about: "A name and a role on a solid bar with a colored edge. Slides in from the left.",
    seconds: 4.0,
    place: [32.0, 84.0, 55.0, 16.0],
    fields: &[
        Field::text("title", "Title", "Jane Doe"),
        Field::text("subtitle", "Subtitle", "Senior Engineer"),
        Field::color("accentColor", "Accent", "#3b82f6"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("subtitleColor", "Subtitle color", "#e5e7eb"),
        Field::color("backgroundColor", "Background", "#111827cc"),
        Field::size("titleSize", "Title size", 52.0),
        Field::size("subtitleSize", "Subtitle size", 28.0),
    ],
    example: "{}",
    draw: |s, at| {
        let slide = spring(at.time, 22.0, 140.0);
        let title = Text::new(s.text("title"), s.size("titleSize"), s.color("titleColor"))
            .weight(700.0)
            .line_height(1.05)
            .letter_spacing(-0.5);
        let mut words = Node::column()
            .padding(24.0, 16.0)
            .grow()
            .child(title.node());
        let subtitle = s.text("subtitle");
        if !subtitle.is_empty() {
            let size = s.size("subtitleSize");
            let subtitle = Text::new(subtitle, size, s.color("subtitleColor")).line_height(1.2);
            let subtitle = subtitle.node().margin(6.0, 0.0);
            words = words.child(subtitle.opacity(ramp(at.time, 0.35, 0.7)));
        }
        let bar = Node::row()
            .full_width()
            .fill(s.color("backgroundColor"))
            .child(Node::row().width(12.0).fill(s.color("accentColor")))
            .child(words);
        Node::page()
            .spread(JustifyContent::FLEX_END)
            .shift((slide - 1.0) * f64::from(at.width), 0.0)
            .child(bar)
    },
};

pub const MODERN: Graphic = Graphic {
    id: "lowerThird.modern",
    name: "Lower third, modern",
    category: Category::Titles,
    about: "A name and a role around a thick line that grows in, with no background.",
    seconds: 4.0,
    place: [32.0, 82.0, 55.0, 20.0],
    fields: &[
        Field::text("title", "Title", "Jane Doe"),
        Field::text("subtitle", "Subtitle", "Senior Engineer"),
        Field::color("barColor", "Line", "#ff3b30"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("subtitleColor", "Subtitle color", "#d1d5db"),
        Field::size("titleSize", "Title size", 54.0),
        Field::size("subtitleSize", "Subtitle size", 26.0),
    ],
    example: "{}",
    draw: |s, at| {
        let shown = ramp(at.time, 0.1, 0.45);
        let title = Text::new(s.text("title"), s.size("titleSize"), s.color("titleColor"))
            .weight(800.0)
            .shadows(soft_shadow(2.0, 8.0))
            .line_height(1.0)
            .letter_spacing(-0.5);
        let line = Node::row()
            .height(6.0)
            .part_width(0.3)
            .margin(12.0, 12.0)
            .fill(s.color("barColor"))
            .scale_across(spring(at.time, 18.0, 130.0), 0.0);
        let page = Node::page()
            .spread(JustifyContent::FLEX_END)
            .padding(24.0, 24.0)
            .child(
                title
                    .node()
                    .opacity(shown)
                    .shift(0.0, between(12.0, 0.0, shown)),
            )
            .child(line);
        let subtitle = s.text("subtitle");
        if subtitle.is_empty() {
            return page;
        }
        page.child(
            Text::new(subtitle, s.size("subtitleSize"), s.color("subtitleColor"))
                .shadows(soft_shadow(1.0, 4.0))
                .line_height(1.2)
                .node()
                .opacity(ramp(at.time, 0.35, 0.7)),
        )
    },
};

pub const FULLSCREEN: Graphic = Graphic {
    id: "titleCard.fullscreen",
    name: "Title card, full screen",
    category: Category::Titles,
    about: "A large title on a solid background, for an opening or a new section.",
    seconds: 3.5,
    place: [50.0, 50.0, 100.0, 100.0],
    fields: &[
        Field::text("title", "Title", "Big Idea"),
        Field::text("subtitle", "Subtitle", ""),
        Field::color("backgroundColor", "Background", "#0a0a0a"),
        Field::color("accentColor", "Accent", "#3b82f6"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("subtitleColor", "Subtitle color", "#9ca3af"),
        Field::size("titleSize", "Title size", 140.0),
        Field::size("subtitleSize", "Subtitle size", 40.0),
    ],
    example: r#"{ "subtitle": "A subtitle goes here" }"#,
    draw: |s, at| {
        let title = Text::new(s.text("title"), s.size("titleSize"), s.color("titleColor"))
            .weight(900.0)
            .letter_spacing(-2.0)
            .line_height(1.0)
            .align(Align::Center);
        let line = Node::row()
            .height(8.0)
            .part_width(0.3)
            .margin(24.0, 24.0)
            .fill(s.color("accentColor"))
            .scale_across(ramp(at.time, 0.35, 0.75), 0.5);
        let page = Node::page()
            .fill(s.color("backgroundColor"))
            .centered()
            .padding(48.0, 48.0)
            .child(
                title
                    .node()
                    .scale(spring(at.time, 15.0, 100.0))
                    .opacity(ramp(at.time, 0.0, 0.4)),
            )
            .child(line);
        let subtitle = s.text("subtitle");
        if subtitle.is_empty() {
            return page;
        }
        let shown = ramp(at.time, 0.55, 0.85);
        page.child(
            Text::new(subtitle, s.size("subtitleSize"), s.color("subtitleColor"))
                .align(Align::Center)
                .node()
                .opacity(shown)
                .shift(0.0, between(20.0, 0.0, shown)),
        )
    },
};

pub const MINIMAL: Graphic = Graphic {
    id: "titleCard.minimal",
    name: "Title card, minimal",
    category: Category::Titles,
    about: "An understated title between two thin lines, for chapters.",
    seconds: 3.0,
    place: [50.0, 50.0, 80.0, 20.0],
    fields: &[
        Field::text("title", "Title", "Chapter One"),
        Field::color("lineColor", "Lines", "#ffffff"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("backgroundColor", "Background", "transparent"),
        Field::size("titleSize", "Title size", 96.0),
    ],
    example: "{}",
    draw: |s, at| {
        let drawn = ramp(at.time, 0.0, 0.5);
        let shown = ramp(at.time, 0.35, 0.75);
        let line = |meets: f64| {
            Node::row()
                .height(2.0)
                .grow()
                .fill(s.color("lineColor"))
                .scale_across(drawn, meets)
        };
        let words = s.text("title").to_uppercase();
        let title = Text::new(words, s.size("titleSize"), s.color("titleColor"))
            .font("serif")
            .weight(300.0)
            .letter_spacing(4.0)
            .wrap(Wrap::Never);
        let row = Node::row()
            .align(AlignItems::CENTER)
            .full_width()
            .gap(20.0)
            .child(line(1.0))
            .child(
                title
                    .node()
                    .opacity(shown)
                    .shift(0.0, between(14.0, 0.0, shown)),
            )
            .child(line(0.0));
        Node::page()
            .fill(s.color("backgroundColor"))
            .centered()
            .padding(24.0, 24.0)
            .child(row)
    },
};

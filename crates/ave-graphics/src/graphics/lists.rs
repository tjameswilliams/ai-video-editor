//! Things that appear one after the other.

use taffy::AlignItems;

use crate::css::{Color, Shadow};
use crate::library::{Category, Graphic};
use crate::motion::{between, ramp, spring};
use crate::node::{Line, Node, Text};
use crate::settings::{Field, Kind};

pub const CHECKLIST: Graphic = Graphic {
    id: "list.checklist",
    name: "Checklist",
    category: Category::Lists,
    about: "Items that appear one by one. Those that are done get a check mark.",
    seconds: 4.0,
    place: [50.0, 50.0, 50.0, 45.0],
    fields: &[
        Field::text("title", "Title", ""),
        Field::new(
            "items",
            "Items",
            Kind::List {
                fields: &[
                    Field::text("text", "Text", ""),
                    Field::new("done", "Done", Kind::Toggle(false)),
                ],
                start: r#"[
                    { "text": "First item", "done": false },
                    { "text": "Second item", "done": false },
                    { "text": "Third item", "done": false }
                ]"#,
            },
        ),
        Field::color("checkColor", "Check color", "#22c55e"),
        Field::color("textColor", "Text color", "#ffffff"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("backgroundColor", "Background", "#111827"),
        Field::size("titleSize", "Title size", 34.0),
        Field::size("itemSize", "Item size", 28.0),
        Field::number("staggerDelay", "Time between items", 0.3, (0.0, 60.0), 0.05),
    ],
    example: r#"{
        "title": "Launch prep",
        "items": [
            { "text": "Landing page", "done": true },
            { "text": "Emails scheduled", "done": true },
            { "text": "Analytics wired", "done": false }
        ]
    }"#,
    draw: |s, at| {
        let mut page = Node::page()
            .fill(s.color("backgroundColor"))
            .padding(32.0, 32.0)
            .gap(18.0);
        let title = s.text("title");
        if !title.is_empty() {
            let shown = ramp(at.time, 0.0, 0.3);
            page = page.child(
                Text::new(title, s.size("titleSize"), s.color("titleColor"))
                    .weight(700.0)
                    .node()
                    .opacity(shown)
                    .shift(0.0, between(12.0, 0.0, shown)),
            );
        }
        let (size, color) = (s.size("itemSize"), s.color("checkColor"));
        let box_size = size * 1.1;
        for (i, item) in s.items("items").iter().enumerate() {
            let time = at.time - s.number("staggerDelay") * (i + 1) as f64;
            let arrived = spring(time, 18.0, 160.0);
            let mut check = Node::row()
                .centered()
                .width(box_size)
                .height(box_size)
                .firm()
                .radius(6.0)
                .border(3.0, color);
            if item.is_on("done") {
                // Its line is about 17 long, and is drawn as if it were 30.
                let drawn = 30.0 * ramp(time, 0.2, 0.45);
                let points = [(5.0, 12.0), (10.0, 17.0), (19.0, 7.0)];
                let mark = Line::through(points, Color::BLACK, 3.0).shown(drawn);
                check = check.fill(color).child(
                    Node::drawing((24.0, 24.0), false, vec![mark])
                        .width(box_size * 0.7)
                        .height(box_size * 0.7)
                        .firm(),
                );
            }
            page = page.child(
                Node::row()
                    .align(AlignItems::CENTER)
                    .gap(16.0)
                    .opacity(arrived)
                    .shift((1.0 - arrived) * 20.0, 0.0)
                    .child(check)
                    .child(
                        Text::new(item.text("text"), size, s.color("textColor"))
                            .struck(item.is_on("done"))
                            .node()
                            .opacity(if item.is_on("done") { 0.7 } else { 1.0 }),
                    ),
            );
        }
        page
    },
};

pub const TIMELINE: Graphic = Graphic {
    id: "list.timeline",
    name: "Steps",
    category: Category::Lists,
    about: "Steps below each other, each with a dot, a name and an optional caption.",
    seconds: 5.0,
    place: [50.0, 50.0, 45.0, 55.0],
    fields: &[
        Field::new(
            "steps",
            "Steps",
            Kind::List {
                fields: &[
                    Field::text("label", "Name", ""),
                    Field::text("caption", "Caption", ""),
                ],
                start: r#"[
                    { "label": "Step 1", "caption": "" },
                    { "label": "Step 2", "caption": "" },
                    { "label": "Step 3", "caption": "" }
                ]"#,
            },
        ),
        Field::color("accentColor", "Accent", "#3b82f6"),
        Field::color("textColor", "Text color", "#ffffff"),
        Field::color("captionColor", "Caption color", "#9ca3af"),
        Field::size("labelSize", "Name size", 28.0),
        Field::size("captionSize", "Caption size", 20.0),
        Field::number(
            "staggerDelay",
            "Time between steps",
            0.35,
            (0.0, 60.0),
            0.05,
        ),
    ],
    example: r#"{
        "steps": [
            { "label": "Idea", "caption": "Napkin sketch" },
            { "label": "Prototype", "caption": "First working version" },
            { "label": "Launch", "caption": "Shipped to production" }
        ]
    }"#,
    draw: |s, at| {
        let (accent, size) = (s.color("accentColor"), s.size("labelSize"));
        let halo = Shadow {
            x: 0.0,
            y: 0.0,
            blur: 0.0,
            grow: 4.0,
            color: accent.faded(0.2),
        };
        let steps = s.items("steps");
        let steps = steps.iter().enumerate().map(|(i, step)| {
            let time = at.time - s.number("staggerDelay") * i as f64;
            let shown = ramp(time, 0.15, 0.45);
            let dot = Node::row()
                .width(20.0)
                .height(20.0)
                .firm()
                .oval()
                .fill(accent)
                .shadow(halo)
                .scale(spring(time, 18.0, 160.0));
            let name = Text::new(step.text("label"), size, s.color("textColor"));
            let mut words = Node::column()
                .grow()
                .opacity(shown)
                .shift(0.0, between(8.0, 0.0, shown))
                .child(name.weight(700.0).line_height(1.1).node());
            let caption = step.text("caption");
            if !caption.is_empty() {
                let caption = Text::new(caption, s.size("captionSize"), s.color("captionColor"));
                words = words.child(caption.line_height(1.3).node().margin(4.0, 0.0));
            }
            Node::row()
                .align(AlignItems::FLEX_START)
                .gap(16.0)
                .child(
                    Node::row()
                        .centered()
                        .width(40.0)
                        .height(size)
                        .firm()
                        .child(dot),
                )
                .child(words)
        });
        // The original meant to draw a line behind the dots, but lost it, and
        // half of the dots, to a mistake in its layout.
        let rail = Node::row()
            .floating()
            .width(4.0)
            .full_height()
            .margin_left(18.0)
            .fill(accent)
            .opacity(0.25);
        let steps = Node::page()
            .child(rail)
            .child(Node::column().full_width().gap(20.0).children(steps));
        Node::page().padding(24.0, 24.0).child(steps)
    },
};

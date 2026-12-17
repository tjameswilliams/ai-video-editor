//! Numbers that move.

use std::f64::consts::TAU;

use taffy::{AlignItems, JustifyContent};

use crate::css::Color;
use crate::graphics::basics::ALIGN;
use crate::library::{Category, Graphic};
use crate::motion::{between, ease_out, ramp, spring};
use crate::node::{Align, Node, Text, Wrap};
use crate::settings::{Field, Kind};

pub const BARS: Graphic = Graphic {
    id: "dataViz.barChart",
    name: "Bar chart",
    category: Category::Charts,
    about: "Horizontal bars that grow one after the other, with their values.",
    seconds: 4.0,
    place: [50.0, 50.0, 60.0, 50.0],
    fields: &[
        Field::text("title", "Title", ""),
        Field::new(
            "data",
            "Bars",
            Kind::List {
                fields: &[
                    Field::text("label", "Label", ""),
                    Field::number("value", "Value", 0.0, (-1e15, 1e15), 1.0),
                    Field::color("color", "Color", ""),
                ],
                start: r#"[
                    { "label": "A", "value": 30 },
                    { "label": "B", "value": 60 },
                    { "label": "C", "value": 90 }
                ]"#,
            },
        ),
        Field::color("barColor", "Bar color", "#3b82f6"),
        Field::color("labelColor", "Label color", "#ffffff"),
        Field::color("valueColor", "Value color", "#ffffff"),
        Field::color("titleColor", "Title color", "#ffffff"),
        Field::color("backgroundColor", "Background", "#111827"),
        Field::size("titleSize", "Title size", 34.0),
        Field::size("labelSize", "Label size", 22.0),
        Field::size("valueSize", "Value size", 24.0),
        Field::new("showValues", "Show values", Kind::Toggle(true)),
    ],
    example: r#"{
        "title": "Quarterly results",
        "data": [
            { "label": "Q1", "value": 30 },
            { "label": "Q2", "value": 60 },
            { "label": "Q3", "value": 90 }
        ]
    }"#,
    draw: |s, at| {
        let mut page = Node::page()
            .fill(s.color("backgroundColor"))
            .padding(24.0, 24.0)
            .gap(12.0);
        let title = s.text("title");
        if !title.is_empty() {
            page = page.child(
                Text::new(title, s.size("titleSize"), s.color("titleColor"))
                    .weight(700.0)
                    .node()
                    .opacity(ramp(at.time, 0.0, 0.3)),
            );
        }
        let data = s.items("data");
        let most = data.iter().map(|d| d.number("value")).fold(1.0, f64::max);
        let label_size = s.size("labelSize");
        let bars = data.iter().enumerate().map(|(i, bar)| {
            let time = at.time - i as f64 * 0.12;
            let value = bar.number("value");
            let part = (value / most).max(0.0) * spring(time, 20.0, 120.0);
            let color = Color::parse(bar.text("color")).unwrap_or(s.color("barColor"));
            let label = Text::new(bar.text("label"), label_size, s.color("labelColor"))
                .align(Align::Right)
                .wrap(Wrap::Cut);
            let track = Node::row().grow().height(label_size + 8.0).child(
                Node::row()
                    .part_width(part)
                    .full_height()
                    .fill(color)
                    .radius(4.0),
            );
            let row = Node::row()
                .align(AlignItems::CENTER)
                .gap(12.0)
                .child(label.node().width(120.0))
                .child(track);
            if !s.is_on("showValues") {
                return row;
            }
            let number = Text::new(
                value.to_string(),
                s.size("valueSize"),
                s.color("valueColor"),
            );
            row.child(
                number
                    .weight(700.0)
                    .node()
                    .width(80.0)
                    .opacity(ramp(time, 0.5, 0.75)),
            )
        });
        page.child(
            Node::column()
                .gap(10.0)
                .grow()
                .spread(JustifyContent::CENTER)
                .children(bars),
        )
    },
};

pub const COUNTER: Graphic = Graphic {
    id: "dataViz.counter",
    name: "Counter",
    category: Category::Charts,
    about: "A large number that counts up or down to its value, for results and statistics.",
    seconds: 3.0,
    place: [50.0, 50.0, 40.0, 30.0],
    fields: &[
        Field::number("from", "From", 0.0, (-1e15, 1e15), 1.0),
        Field::number("to", "To", 100.0, (-1e15, 1e15), 1.0),
        Field::text("prefix", "Before", ""),
        Field::text("suffix", "After", ""),
        Field::number("decimals", "Decimals", 0.0, (0.0, 10.0), 1.0),
        Field::number("duration", "Count for", 1.5, (0.0, 600.0), 0.1),
        Field::color("color", "Color", "#ffffff"),
        Field::size("fontSize", "Size", 120.0),
        Field::new("fontWeight", "Weight", Kind::Weight("bold")),
        Field::text("label", "Label", ""),
        Field::color("labelColor", "Label color", "#9ca3af"),
        Field::size("labelSize", "Label size", 32.0),
    ],
    example: r#"{ "to": 1000, "prefix": "$", "label": "Revenue" }"#,
    draw: |s, at| {
        let count_for = s.number("duration");
        let progress = ease_out(ramp(at.time, 0.0, count_for));
        let value = between(s.number("from"), s.number("to"), progress);
        let number = grouped(value, s.number("decimals") as usize);
        let words = format!("{}{number}{}", s.text("prefix"), s.text("suffix"));
        let page = Node::page().centered().gap(10.0).child(
            Text::new(words, s.size("fontSize"), s.color("color"))
                .weight(s.weight("fontWeight"))
                .even_digits()
                .line_height(1.0)
                .letter_spacing(-2.0)
                .node(),
        );
        let label = s.text("label");
        if label.is_empty() {
            return page;
        }
        page.child(
            Text::new(
                label.to_uppercase(),
                s.size("labelSize"),
                s.color("labelColor"),
            )
            .letter_spacing(1.0)
            .node()
            .opacity(ramp(at.time, count_for * 0.5, count_for)),
        )
    },
};

/// With commas between thousands.
fn grouped(value: f64, decimals: usize) -> String {
    let plain = format!("{:.decimals$}", value.abs());
    let (whole, rest) = plain.split_at(plain.find('.').unwrap_or(plain.len()));
    let mut out = String::new();
    // Not before something that rounds to nothing.
    if value < 0.0 && plain.contains(|c| ('1'..='9').contains(&c)) {
        out.push('-');
    }
    for (i, digit) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out + rest
}

pub const PROGRESS: Graphic = Graphic {
    id: "dataViz.progressBar",
    name: "Progress bar",
    category: Category::Charts,
    about: "A bar that fills up to a percentage, with an optional label.",
    seconds: 2.5,
    place: [50.0, 50.0, 55.0, 16.0],
    fields: &[
        Field::number("percent", "Percent", 75.0, (0.0, 100.0), 1.0),
        Field::text("label", "Label", ""),
        Field::color("barColor", "Bar color", "#22c55e"),
        Field::color("trackColor", "Empty color", "#27272a"),
        Field::color("labelColor", "Label color", "#ffffff"),
        Field::size("labelSize", "Label size", 28.0),
        Field::size("height", "Height", 40.0),
        Field::pixels("borderRadius", "Corners", 20.0),
        Field::number("duration", "Fill for", 1.0, (0.0, 600.0), 0.1),
        Field::new("showPercent", "Show percentage", Kind::Toggle(true)),
    ],
    example: r#"{ "label": "Completion" }"#,
    draw: |s, at| {
        let height = s.size("height");
        let radius = s.size("borderRadius");
        let filled = ease_out(ramp(at.time, 0.0, s.number("duration")));
        let percent = s.number("percent") * filled;
        let mut bar = Node::row()
            .part_width(percent / 100.0)
            .full_height()
            .align(AlignItems::CENTER)
            .spread(JustifyContent::FLEX_END)
            .fill(s.color("barColor"))
            .radius(radius);
        if percent > 10.0 {
            bar = bar.padding(12.0, 0.0);
        }
        if s.is_on("showPercent") && percent > 12.0 {
            let words = format!("{}%", percent.round());
            bar = bar.child(
                Text::new(words, (height * 0.55).max(12.0), Color::BLACK)
                    .weight(700.0)
                    .even_digits()
                    .wrap(Wrap::Never)
                    .node(),
            );
        }
        let track = Node::row()
            .full_width()
            .height(height)
            .firm()
            .fill(s.color("trackColor"))
            .radius(radius)
            .clip()
            .child(bar);
        let mut page = Node::page()
            .padding(24.0, 24.0)
            .spread(JustifyContent::CENTER)
            .gap(12.0);
        let label = s.text("label");
        if !label.is_empty() {
            let label = Text::new(label, s.size("labelSize"), s.color("labelColor"));
            page = page.child(label.weight(600.0).node());
        }
        page.child(track)
    },
};

pub const TIMER: Graphic = Graphic {
    id: "dataViz.timer",
    name: "Timer",
    category: Category::Charts,
    about: "A clock that counts down to zero, or up like a stopwatch, in real time. \
        Keep it on screen as long as the time it counts down.",
    seconds: 10.0,
    place: [50.0, 50.0, 40.0, 25.0],
    fields: &[
        Field::choice(
            "mode",
            "Count",
            "down",
            &[("down", "Down to zero"), ("up", "Up")],
        ),
        Field::number("startSeconds", "Start at (seconds)", 60.0, (0.0, 1e9), 1.0),
        Field::choice(
            "format",
            "Format",
            "mm:ss",
            &[
                ("s", "90"),
                ("m:ss", "1:30"),
                ("mm:ss", "01:30"),
                ("h:mm:ss", "0:01:30"),
            ],
        ),
        Field::number("decimals", "Decimals", 0.0, (0.0, 3.0), 1.0),
        Field::new("freezeAtZero", "Stop at zero", Kind::Toggle(true)),
        Field::text("prefix", "Before", ""),
        Field::text("suffix", "After", ""),
        Field::color("color", "Color", "#ffffff"),
        Field::size("fontSize", "Size", 140.0),
        Field::new("fontWeight", "Weight", Kind::Weight("bold")),
        Field::new("fontFamily", "Font", Kind::Font("sans-serif")),
        Field::choice("textAlign", "Align", "center", ALIGN),
        Field::new("shadow", "Shadow", Kind::Shadow("")),
        Field::color("backgroundColor", "Background", "transparent"),
        Field::pixels("padding", "Padding", 0.0),
        Field::pixels("borderRadius", "Corners", 0.0),
        Field::text("label", "Label", ""),
        Field::color("labelColor", "Label color", "#9ca3af"),
        Field::size("labelSize", "Label size", 32.0),
        Field::number("warnThreshold", "Warn from (seconds)", 0.0, (0.0, 1e9), 1.0),
        Field::color("warnColor", "Warning color", "#ef4444"),
        Field::new("pulseOnWarn", "Pulse when warning", Kind::Toggle(true)),
    ],
    example: r#"{ "label": "Time remaining", "warnThreshold": 10 }"#,
    draw: |s, at| {
        let down = s.choice("mode") == "down";
        let start = s.number("startSeconds");
        let decimals = s.number("decimals") as usize;
        // A frame's time may be a hair before the second it shows.
        let passed = (at.time * 1e6).round() / 1e6;
        let mut value = if down { start - passed } else { start + passed };
        if decimals == 0 {
            value = if down { value.ceil() } else { value.floor() };
        }
        if !down || s.is_on("freezeAtZero") {
            value = value.max(0.0);
        }
        let warn_from = s.number("warnThreshold");
        let warns = down && warn_from > 0.0 && (start - passed).max(0.0) <= warn_from;
        let pulse = if warns && s.is_on("pulseOnWarn") {
            0.775 + 0.225 * (at.time * TAU * 2.0).sin()
        } else {
            1.0
        };
        let clock = clock(value, s.choice("format"), decimals);
        let words = format!("{}{clock}{}", s.text("prefix"), s.text("suffix"));
        let color = s.color(if warns { "warnColor" } else { "color" });
        let font = s.text("fontFamily");
        let padding = s.size("padding");
        let page = Node::page()
            .spread(JustifyContent::CENTER)
            .align(match s.choice("textAlign") {
                "left" => AlignItems::FLEX_START,
                "right" => AlignItems::FLEX_END,
                _ => AlignItems::CENTER,
            })
            .gap(10.0)
            .fill(s.color("backgroundColor"))
            .padding(padding, padding)
            .radius(s.size("borderRadius"))
            .child(
                Text::new(words, s.size("fontSize"), color)
                    .font(font)
                    .weight(s.weight("fontWeight"))
                    .even_digits()
                    .line_height(1.0)
                    .align(s.align("textAlign"))
                    .shadows(s.shadows("shadow"))
                    .node()
                    .opacity(pulse),
            );
        let label = s.text("label");
        if label.is_empty() {
            return page;
        }
        page.child(
            Text::new(
                label.to_uppercase(),
                s.size("labelSize"),
                s.color("labelColor"),
            )
            .font(font)
            .letter_spacing(1.0)
            .node(),
        )
    },
};

fn clock(seconds: f64, format: &str, decimals: usize) -> String {
    let ticks = 10_f64.powi(decimals as i32);
    // Cut off, not rounded, so a countdown never shows more than is left.
    let left = (seconds.abs() * ticks + 1e-6).floor() as u64;
    let (whole, part) = (left / ticks as u64, left % ticks as u64);
    let (hours, minutes, seconds_left) = (whole / 3600, whole / 60 % 60, whole % 60);
    let mut out = match format {
        "s" => whole.to_string(),
        "m:ss" => format!("{}:{seconds_left:02}", whole / 60),
        "h:mm:ss" => format!("{hours}:{minutes:02}:{seconds_left:02}"),
        _ => format!("{:02}:{seconds_left:02}", whole / 60),
    };
    if decimals > 0 {
        out += &format!(".{part:0decimals$}");
    }
    if seconds < 0.0 && left > 0 {
        out.insert(0, '-');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_numbers() {
        assert_eq!(grouped(1234567.0, 0), "1,234,567");
        assert_eq!(grouped(999.5, 1), "999.5");
        assert_eq!(grouped(-1234.567, 2), "-1,234.57");
        assert_eq!(grouped(-0.2, 0), "0");
        assert_eq!(grouped(0.0, 2), "0.00");
    }

    #[test]
    fn writes_times() {
        assert_eq!(clock(90.0, "s", 0), "90");
        assert_eq!(clock(90.0, "m:ss", 0), "1:30");
        assert_eq!(clock(90.0, "mm:ss", 0), "01:30");
        assert_eq!(clock(90.0, "h:mm:ss", 0), "0:01:30");
        assert_eq!(clock(3725.0, "mm:ss", 0), "62:05");
        assert_eq!(clock(9.96, "mm:ss", 1), "00:09.9");
        assert_eq!(clock(59.999, "s", 2), "59.99");
        assert_eq!(clock(-5.0, "m:ss", 0), "-0:05");
    }
}

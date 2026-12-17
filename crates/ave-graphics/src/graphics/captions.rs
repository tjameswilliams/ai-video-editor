//! Captions that follow the words.

use serde_json::Value;
use taffy::JustifyContent;

use crate::graphics::basics::ALIGN;
use crate::library::{Category, Graphic};
use crate::motion::{ramp, spring};
use crate::node::{Node, Text, Wrap};
use crate::settings::{Field, Kind, Settings};

/// A phrase stays this much longer if no other follows.
const LINGER: f64 = 0.3;

pub const KINETIC: Graphic = Graphic {
    id: "captions.kinetic",
    name: "Captions",
    category: Category::Special,
    about: "Spoken words as they are said, with the current one standing out.",
    seconds: 5.0,
    place: [50.0, 80.0, 90.0, 25.0],
    fields: &[
        Field::new(
            "spans",
            "Phrases",
            Kind::List {
                fields: &[
                    Field::text("text", "Text", ""),
                    Field::number("start", "Start", 0.0, (0.0, 1e6), 0.05),
                    Field::number("end", "End", 0.0, (0.0, 1e6), 0.05),
                    Field::new("words", "Words", Kind::Numbers),
                    Field::new("speaker", "Speaker", Kind::Text("")),
                ],
                start: "[]",
            },
        ),
        Field::choice(
            "style",
            "Style",
            "tiktok",
            &[
                ("tiktok", "Words pop in"),
                ("karaoke", "Highlight along the line"),
                ("subtitle", "Plain subtitles"),
            ],
        ),
        Field::size("fontSize", "Size", 72.0),
        Field::new("fontFamily", "Font", Kind::Font("sans-serif")),
        Field::new("fontWeight", "Weight", Kind::Weight("800")),
        Field::color("color", "Color", "#ffffff"),
        Field::color("highlightColor", "Highlight", "#ffcc00"),
        Field::color("backgroundColor", "Background", "transparent"),
        Field::new(
            "textShadow",
            "Shadow",
            Kind::Shadow("0 2px 8px rgba(0,0,0,0.85)"),
        ),
        Field::number("maxWordsPerLine", "Words per line", 3.0, (1.0, 50.0), 1.0),
        Field::choice("align", "Align", "center", ALIGN),
    ],
    example: r#"{
        "spans": [
            { "start": 0, "end": 1.2, "text": "Hello there" },
            { "start": 1.3, "end": 2.6, "text": "welcome to the show" },
            { "start": 2.7, "end": 4, "text": "let's get started" }
        ]
    }"#,
    draw: |s, at| {
        let page = Node::page().fill(s.color("backgroundColor"));
        let now = at.time;
        let phrases = s.items("spans");
        let said = |p: &&Settings| now >= p.number("start") && now <= p.number("end");
        let just_said = |p: &&Settings| now >= p.number("end") && now - p.number("end") < LINGER;
        let Some(phrase) = phrases
            .iter()
            .find(said)
            .or_else(|| phrases.iter().rev().find(just_said))
        else {
            return page;
        };

        let size = s.size("fontSize");
        let style = s.choice("style");
        let word = |word: &Word| {
            let is_now = now >= word.start && now < word.end;
            let is_past = now >= word.end;
            let (mut opacity, mut scale) = (1.0, 1.0);
            let mut color = s.color("color");
            match style {
                "tiktok" if is_now => {
                    scale = 0.7 + 0.35 * spring(now - word.start, 10.0, 220.0);
                    color = s.color("highlightColor");
                }
                "tiktok" => opacity = if is_past { 0.55 } else { 0.25 },
                "karaoke" if is_now => color = s.color("highlightColor"),
                "karaoke" if !is_past => opacity = 0.55,
                "karaoke" => {}
                _ => {
                    let start = phrase.number("start");
                    opacity = ramp(now, start, start + 0.15);
                }
            }
            Text::new(word.text.clone(), size, color)
                .font(s.text("fontFamily"))
                .weight(s.weight("fontWeight"))
                .shadows(s.shadows("textShadow"))
                .line_height(1.15)
                .wrap(Wrap::Never)
                .node()
                .opacity(opacity)
                .scale(scale)
        };
        let words = words(phrase);
        let lines = words.chunks(s.number("maxWordsPerLine") as usize);
        let lines = lines.map(|line| {
            Node::row()
                .wrapping()
                .full_width()
                .gap(size * 0.25)
                .spread(match s.choice("align") {
                    "left" => JustifyContent::FLEX_START,
                    "right" => JustifyContent::FLEX_END,
                    _ => JustifyContent::CENTER,
                })
                .children(line.iter().map(word))
        });
        page.centered().padding(16.0, 16.0).child(
            Node::column()
                .full_width()
                .gap(size * 0.1)
                .children(lines.collect::<Vec<_>>()),
        )
    },
};

struct Word {
    text: String,
    start: f64,
    end: f64,
}

/// The words of a phrase. Without times of their own they share its time.
fn words(phrase: &Settings) -> Vec<Word> {
    let timed = phrase.numbers("words").iter().filter_map(|word| {
        Some(Word {
            text: word.get("text").and_then(Value::as_str)?.to_owned(),
            start: word.get("start").and_then(Value::as_f64)?,
            end: word.get("end").and_then(Value::as_f64)?,
        })
    });
    let timed: Vec<_> = timed.collect();
    if !timed.is_empty() {
        return timed;
    }
    let (start, end) = (phrase.number("start"), phrase.number("end"));
    let words: Vec<_> = phrase.text("text").split_whitespace().collect();
    let each = (end - start).max(0.001) / words.len().max(1) as f64;
    let times = words.iter().enumerate().map(|(i, word)| Word {
        text: (*word).to_owned(),
        start: start + i as f64 * each,
        end: start + (i + 1) as f64 * each,
    });
    times.collect()
}

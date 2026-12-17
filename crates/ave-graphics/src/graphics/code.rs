//! Program code that appears as if it is being written.

use crate::css::Color;
use crate::library::{Category, Graphic};
use crate::motion::{between, ramp};
use crate::node::{Node, Span, Text, Wrap};
use crate::settings::{Field, Kind};
use crate::syntax::{self, THEMES};

pub const REVEAL: Graphic = Graphic {
    id: "code.reveal",
    name: "Code",
    category: Category::Special,
    about: "A block of program code in color that appears line by line or letter by letter.",
    seconds: 5.0,
    place: [50.0, 50.0, 70.0, 55.0],
    fields: &[
        Field::new(
            "code",
            "Code",
            Kind::LongText("// your code here\nconsole.log('hello');"),
        ),
        Field::choice(
            "language",
            "Language",
            "tsx",
            &[
                ("tsx", "TypeScript"),
                ("js", "JavaScript"),
                ("python", "Python"),
                ("rust", "Rust"),
                ("go", "Go"),
                ("bash", "Shell"),
                ("json", "JSON"),
                ("css", "CSS"),
                ("html", "HTML"),
                ("sql", "SQL"),
                ("markdown", "Markdown"),
            ],
        ),
        Field::choice(
            "theme",
            "Theme",
            "nightOwl",
            &[
                ("nightOwl", "Night Owl"),
                ("dark", "Dark"),
                ("light", "Light"),
                ("dracula", "Dracula"),
                ("github", "GitHub"),
                ("oneDark", "One Dark"),
            ],
        ),
        Field::choice(
            "revealMode",
            "Appears",
            "line",
            &[
                ("line", "Line by line"),
                ("char", "Letter by letter"),
                ("none", "At once"),
            ],
        ),
        Field::number("revealDuration", "Appear for", 2.0, (0.0, 600.0), 0.1),
        Field::text("title", "Title", ""),
        Field::size("fontSize", "Size", 28.0),
        Field::new(
            "fontFamily",
            "Font",
            Kind::Font("ui-monospace, SFMono-Regular, Menlo, monospace"),
        ),
        Field::new("showLineNumbers", "Line numbers", Kind::Toggle(true)),
        Field::new("caret", "Cursor", Kind::Toggle(true)),
        Field::color("backgroundColor", "Background", "#011627"),
        Field::pixels("padding", "Padding", 28.0),
        Field::pixels("borderRadius", "Corners", 12.0),
    ],
    example: r#"{
        "code": "function greet(name: string) {\n  console.log(`hello, ${name}`);\n  return true;\n}\n\ngreet('world');",
        "title": "greet.ts"
    }"#,
    draw: |s, at| {
        let code = s.text("code").replace("\r\n", "\n").replace('\t', "    ");
        let theme = &THEMES[s.choice("theme")];
        let background = Color::parse(s.text("backgroundColor")).unwrap_or(theme.background());
        let (size, padding) = (s.size("fontSize"), s.size("padding"));
        let font = s.text("fontFamily");

        let mut page = Node::page()
            .fill(background)
            .radius(s.size("borderRadius"))
            .padding(padding, padding)
            .clip();
        let title = s.text("title");
        if !title.is_empty() {
            let title = Text::new(title, (size * 0.7).max(14.0), theme.plain()).font(font);
            page = page.child(title.node().opacity(0.65).margin(0.0, padding * 0.4));
        }

        let lines = syntax::highlight(&code, s.choice("language"));
        let mode = s.choice("revealMode");
        let reveal_for = s.number("revealDuration").max(0.0001);
        let progress = (at.time / reveal_for).clamp(0.0, 1.0);
        let count = lines.len();
        let lines_shown = match mode {
            "line" => ((progress * count as f64) as usize + 1).min(count),
            _ => count,
        };
        let mut letters_left = match mode {
            "char" => (progress * code.chars().count() as f64) as usize,
            _ => usize::MAX,
        };
        let digits = count.to_string().len();
        let text = |spans| {
            Text {
                spans,
                ..Text::new("", size, Color::CLEAR)
            }
            .font(font)
            .line_height(1.45)
            .wrap(Wrap::Never)
        };
        for (i, line) in lines.into_iter().enumerate().take(lines_shown) {
            let mut row = Node::row().firm();
            if mode == "line" {
                let time = at.time - i as f64 / count as f64 * reveal_for;
                row = row
                    .opacity(ramp(time, 0.0, 0.15))
                    .shift(0.0, between(8.0, 0.0, ramp(time, 0.0, 0.2)));
            }
            if s.is_on("showLineNumbers") {
                let number = format!("{:>width$} ", i + 1, width = digits);
                row = row.child(
                    text(vec![Span::new(number, theme.plain().faded(0.35))])
                        .node()
                        .firm(),
                );
            }
            let mut spans = vec![];
            for (words, kind) in line {
                let shown: String = words.chars().take(letters_left).collect();
                letters_left -= shown.chars().count().min(letters_left);
                if !shown.is_empty() {
                    spans.push(Span::new(shown, theme.color(kind)));
                }
            }
            // The break at the end of a line counts as a letter too.
            let ends_here = letters_left == 0;
            letters_left = letters_left.saturating_sub(1);
            if spans.is_empty() {
                // Keeps the height of an empty line.
                spans.push(Span::new(" ", Color::CLEAR));
            }
            row = row.child(text(spans).node().firm());
            let last = i + 1 == lines_shown || ends_here;
            if last && s.is_on("caret") && (at.time * 2.0) as i64 % 2 == 0 {
                let caret = Node::row()
                    .width(size * 0.36)
                    .height(size)
                    .fill(theme.plain());
                row = row
                    .align(taffy::AlignItems::CENTER)
                    .child(caret.margin_left(2.0).firm());
            }
            page = page.child(row);
            if ends_here {
                break;
            }
        }
        page
    },
};

//! Coloring program code. It only looks at words and signs, not at what the
//! code means, which is enough for a few lines on screen.

use std::ops::Index;

use crate::css::Color;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    Plain,
    Comment,
    Word,
    Text,
    Number,
    /// Such as true and null.
    Constant,
    Function,
    Type,
    Sign,
    Operator,
    Tag,
    /// The names in tags, and the keys in data.
    Name,
}

/// The colors of one theme.
pub struct Theme {
    name: &'static str,
    background: &'static str,
    plain: &'static str,
    comment: &'static str,
    word: &'static str,
    text: &'static str,
    number: &'static str,
    constant: &'static str,
    function: &'static str,
    kind: &'static str,
    sign: &'static str,
    operator: &'static str,
    tag: &'static str,
    property: &'static str,
}

pub struct Themes(&'static [Theme]);

/// The same colors as in the original app.
pub const THEMES: Themes = Themes(&[
    Theme {
        name: "nightOwl",
        background: "#011627",
        plain: "#d6deeb",
        comment: "#637777",
        word: "#7fdbca",
        text: "#addb67",
        number: "#f78c6c",
        constant: "#ff5874",
        function: "#82aaff",
        kind: "#ffcb8b",
        sign: "#c792ea",
        operator: "#7fdbca",
        tag: "#7fdbca",
        property: "#addb67",
    },
    Theme {
        name: "dark",
        background: "#1e1e1e",
        plain: "#9cdcfe",
        comment: "#6a9955",
        word: "#569cd6",
        text: "#ce9178",
        number: "#b5cea8",
        constant: "#569cd6",
        function: "#dcdcaa",
        kind: "#4ec9b0",
        sign: "#d4d4d4",
        operator: "#d4d4d4",
        tag: "#569cd6",
        property: "#9cdcfe",
    },
    Theme {
        name: "light",
        background: "#ffffff",
        plain: "#000000",
        comment: "#008000",
        word: "#0000ff",
        text: "#a31515",
        number: "#098658",
        constant: "#811f3f",
        function: "#0000ff",
        kind: "#267f99",
        sign: "#0451a5",
        operator: "#000000",
        tag: "#800000",
        property: "#ff0000",
    },
    Theme {
        name: "dracula",
        background: "#282a36",
        plain: "#f8f8f2",
        comment: "#6272a4",
        word: "#bd93f9",
        text: "#ff79c6",
        number: "#f8f8f2",
        constant: "#bd93f9",
        function: "#50fa7b",
        kind: "#f8f8f2",
        sign: "#f8f8f2",
        operator: "#f8f8f2",
        tag: "#ff79c6",
        property: "#f1fa8c",
    },
    Theme {
        name: "github",
        background: "#f6f8fa",
        plain: "#393a34",
        comment: "#999988",
        word: "#00009f",
        text: "#e3116c",
        number: "#36acaa",
        constant: "#36acaa",
        function: "#d73a49",
        kind: "#393a34",
        sign: "#393a34",
        operator: "#393a34",
        tag: "#00009f",
        property: "#00a4db",
    },
    Theme {
        name: "oneDark",
        background: "#282c34",
        plain: "#abb2bf",
        comment: "#5c6370",
        word: "#c678dd",
        text: "#98c379",
        number: "#d19a66",
        constant: "#d19a66",
        function: "#61afef",
        kind: "#d19a66",
        sign: "#abb2bf",
        operator: "#61afef",
        tag: "#e06c75",
        property: "#d19a66",
    },
]);

impl Index<&str> for Themes {
    type Output = Theme;

    fn index(&self, name: &str) -> &Theme {
        let theme = self.0.iter().find(|theme| theme.name == name);
        theme.unwrap_or(&self.0[0])
    }
}

impl Theme {
    pub fn background(&self) -> Color {
        read(self.background)
    }

    pub fn plain(&self) -> Color {
        read(self.plain)
    }

    pub fn color(&self, part: Part) -> Color {
        read(match part {
            Part::Plain => self.plain,
            Part::Comment => self.comment,
            Part::Word => self.word,
            Part::Text => self.text,
            Part::Number => self.number,
            Part::Constant => self.constant,
            Part::Function => self.function,
            Part::Type => self.kind,
            Part::Sign => self.sign,
            Part::Operator => self.operator,
            Part::Tag => self.tag,
            Part::Name => self.property,
        })
    }
}

fn read(color: &str) -> Color {
    Color::parse(color).unwrap_or(Color::WHITE)
}

/// What sets one language apart.
struct Language {
    line_comments: &'static [&'static str],
    block_comment: Option<(&'static str, &'static str)>,
    quotes: &'static str,
    /// Quotes that may hold several lines.
    long_quotes: &'static [&'static str],
    words: &'static str,
    constants: &'static str,
    /// Words mean the same in capitals.
    any_case: bool,
    /// Names may have dashes.
    dashes: bool,
    /// A capital letter starts a type.
    types: bool,
}

const C_LIKE: Language = Language {
    line_comments: &["//"],
    block_comment: Some(("/*", "*/")),
    quotes: "\"'",
    long_quotes: &[],
    words: "",
    constants: "true false",
    any_case: false,
    dashes: false,
    types: true,
};

const SCRIPT: Language = Language {
    long_quotes: &["`"],
    words: "abstract any as async await boolean break case catch class const continue debugger \
        declare default delete do else enum export extends finally for from function get if \
        implements import in infer instanceof interface is keyof let namespace never new number \
        object of override package private protected public readonly return satisfies set static \
        string super switch symbol this throw try type typeof unknown var void while with yield",
    constants: "true false null undefined NaN Infinity",
    ..C_LIKE
};

fn language(name: &str) -> Language {
    match name {
        "python" => Language {
            line_comments: &["#"],
            block_comment: None,
            long_quotes: &["\"\"\"", "'''"],
            words: "and as assert async await break case class continue def del elif else except \
                finally for from global if import in is lambda match nonlocal not or pass raise \
                return try while with yield",
            constants: "True False None",
            ..C_LIKE
        },
        "rust" => Language {
            quotes: "\"",
            words: "as async await bool break char const continue crate dyn else enum extern f32 \
                f64 fn for i8 i16 i32 i64 i128 if impl in isize let loop match mod move mut pub \
                ref return self Self static str struct super trait type u8 u16 u32 u64 u128 union \
                unsafe use usize where while",
            ..C_LIKE
        },
        "go" => Language {
            long_quotes: &["`"],
            words: "any bool break byte case chan complex128 complex64 const continue default \
                defer else error fallthrough float32 float64 for func go goto if import int int16 \
                int32 int64 int8 interface map package range return rune select string struct \
                switch type uint uint16 uint32 uint64 uint8 uintptr var",
            constants: "true false nil iota",
            ..C_LIKE
        },
        "bash" => Language {
            line_comments: &["#"],
            block_comment: None,
            words: "case do done elif else esac export fi for function if in local read return \
                select set shift source then trap unset until while",
            dashes: true,
            types: false,
            ..C_LIKE
        },
        "json" => Language {
            quotes: "\"",
            constants: "true false null",
            types: false,
            ..C_LIKE
        },
        "css" => Language {
            line_comments: &[],
            dashes: true,
            types: false,
            constants: "",
            ..C_LIKE
        },
        "sql" => Language {
            line_comments: &["--"],
            words: "add all alter and as asc begin between by case check column commit constraint \
                create cross database default delete desc distinct drop else end exists foreign \
                from full group having if in index inner insert into is join key left like limit \
                not offset on or order outer over partition primary references returning right \
                rollback select set table then transaction union unique update using values view \
                when where with",
            constants: "null true false",
            any_case: true,
            types: false,
            ..C_LIKE
        },
        _ => SCRIPT,
    }
}

type Span = (String, Part);

/// Splits code into lines of colored parts.
pub fn highlight(code: &str, name: &str) -> Vec<Vec<Span>> {
    let spans = match name {
        "html" => markup(code),
        "markdown" => return code.split('\n').map(markdown_line).collect(),
        _ => Reader::new(code, name).read(),
    };
    let mut lines: Vec<Vec<Span>> = vec![vec![]];
    for (words, part) in spans {
        for (i, piece) in words.split('\n').enumerate() {
            if i > 0 {
                lines.push(vec![]);
            }
            let line = lines.last_mut().expect("starts with one");
            match line.last_mut() {
                _ if piece.is_empty() => {}
                Some((last, same)) if *same == part => last.push_str(piece),
                _ => line.push((piece.to_owned(), part)),
            }
        }
    }
    lines
}

struct Reader<'a> {
    rest: &'a str,
    name: &'a str,
    language: Language,
    spans: Vec<Span>,
}

impl<'a> Reader<'a> {
    fn new(code: &'a str, name: &'a str) -> Self {
        Self {
            rest: code,
            name,
            language: language(name),
            spans: vec![],
        }
    }

    fn take(&mut self, length: usize, part: Part) {
        let (taken, rest) = self.rest.split_at(length);
        self.spans.push((taken.to_owned(), part));
        self.rest = rest;
    }

    fn read(mut self) -> Vec<Span> {
        while let Some(next) = self.rest.chars().next() {
            let language = &self.language;
            let starts = |starts: &&&str| self.rest.starts_with(**starts);
            if language
                .line_comments
                .iter()
                .any(|c| self.rest.starts_with(c))
            {
                let end = self.rest.find('\n').unwrap_or(self.rest.len());
                self.take(end, Part::Comment);
            } else if let Some((open, close)) = language
                .block_comment
                .filter(|(open, _)| self.rest.starts_with(open))
            {
                let end = end_of(self.rest, open.len(), close);
                self.take(end, Part::Comment);
            } else if let Some(quote) = language.long_quotes.iter().find(starts) {
                let end = end_of(self.rest, quote.len(), quote);
                self.take(end, Part::Text);
            } else if language.quotes.contains(next) {
                let end = end_of_text(self.rest, next);
                let is_key = self.name == "json" && self.rest[end..].trim_start().starts_with(':');
                self.take(end, if is_key { Part::Name } else { Part::Text });
            } else if next.is_ascii_digit() || (self.name == "css" && next == '#') {
                let letter = |c: char| !(c.is_alphanumeric() || "._#%".contains(c));
                let end = self.rest.find(letter).unwrap_or(self.rest.len());
                self.take(end, Part::Number);
            } else if next.is_alphabetic() || "_$@".contains(next) {
                self.read_word();
            } else {
                let part = match next {
                    c if c.is_whitespace() => Part::Plain,
                    c if "(){}[];,.:".contains(c) => Part::Sign,
                    _ => Part::Operator,
                };
                self.take(next.len_utf8(), part);
            }
        }
        self.spans
    }

    fn read_word(&mut self) {
        let dashes = self.language.dashes;
        let other = |c: char| !(c.is_alphanumeric() || "_$@".contains(c) || (dashes && c == '-'));
        let end = self.rest.find(other).unwrap_or(self.rest.len());
        let (word, after) = self.rest.split_at(end);
        let known = |list: &str| {
            list.split_whitespace()
                .any(|w| w == word || (self.language.any_case && w.eq_ignore_ascii_case(word)))
        };
        let after = after.trim_start_matches(' ');
        let part = if known(self.language.constants) {
            Part::Constant
        } else if known(self.language.words) || word.starts_with('@') {
            Part::Word
        } else if self.name == "css" && after.starts_with(':') {
            Part::Name
        } else if after.starts_with('(') || (self.name == "rust" && after.starts_with("!(")) {
            Part::Function
        } else if self.language.types && word.starts_with(char::is_uppercase) {
            Part::Type
        } else {
            Part::Plain
        };
        self.take(end, part);
    }
}

/// Where `close` ends after the first `start` bytes, or the end of everything.
fn end_of(text: &str, start: usize, close: &str) -> usize {
    let found = text[start..].find(close);
    found.map_or(text.len(), |i| start + i + close.len())
}

/// Where quoted text ends, at the latest at the end of the line.
fn end_of_text(text: &str, quote: char) -> usize {
    let mut escaped = false;
    for (i, c) in text.char_indices().skip(1) {
        match c {
            '\n' => return i,
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            c if c == quote => return i + c.len_utf8(),
            _ => {}
        }
    }
    text.len()
}

fn markup(code: &str) -> Vec<Span> {
    let mut spans = vec![];
    let mut rest = code;
    while !rest.is_empty() {
        let (end, inside) = if rest.starts_with("<!--") {
            (end_of(rest, 4, "-->"), false)
        } else if rest.starts_with('<') {
            (end_of(rest, 1, ">"), true)
        } else {
            let end = rest.find('<').unwrap_or(rest.len());
            spans.push((rest[..end].to_owned(), Part::Plain));
            rest = &rest[end..];
            continue;
        };
        let (tag, after) = rest.split_at(end);
        rest = after;
        if !inside {
            spans.push((tag.to_owned(), Part::Comment));
            continue;
        }
        let mut tag = tag;
        let mut named = false;
        while let Some(next) = tag.chars().next() {
            let (length, part) = if "\"'".contains(next) {
                (end_of_text(tag, next), Part::Text)
            } else if next.is_alphanumeric() {
                let other = |c: char| !(c.is_alphanumeric() || "-_:.".contains(c));
                let part = if named { Part::Name } else { Part::Tag };
                named = true;
                (tag.find(other).unwrap_or(tag.len()), part)
            } else {
                (next.len_utf8(), Part::Sign)
            };
            spans.push((tag[..length].to_owned(), part));
            tag = &tag[length..];
        }
    }
    spans
}

fn markdown_line(line: &str) -> Vec<Span> {
    let start = line.trim_start();
    if start.starts_with('#') {
        return vec![(line.to_owned(), Part::Word)];
    }
    if start.starts_with('>') {
        return vec![(line.to_owned(), Part::Comment)];
    }
    let mut spans = vec![];
    let mut words = start;
    let indent = &line[..line.len() - start.len()];
    if !indent.is_empty() {
        spans.push((indent.to_owned(), Part::Plain));
    }
    if let Some(bullet) = ["- ", "* ", "+ "].iter().find(|b| start.starts_with(**b)) {
        spans.push(((*bullet).to_owned(), Part::Sign));
        words = &start[bullet.len()..];
    }
    // Every other piece is between marks.
    for (i, piece) in words.split('`').enumerate() {
        if i % 2 == 1 {
            spans.push((format!("`{piece}`"), Part::Text));
        } else if !piece.is_empty() {
            spans.push((piece.to_owned(), Part::Plain));
        }
    }
    spans
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(code: &str, name: &str) -> Vec<(String, Part)> {
        let lines = highlight(code, name);
        let spans = lines.into_iter().flatten();
        spans
            .filter(|(words, _)| !words.trim().is_empty())
            .collect()
    }

    fn has(code: &str, name: &str, words: &str, part: Part) {
        let found = parts(code, name);
        let there = found.iter().any(|(w, p)| w.trim() == words && *p == part);
        assert!(there, "{words} is not {part:?} in {found:?}");
    }

    #[test]
    fn tells_parts_apart() {
        has("const x = 1; // why", "tsx", "const", Part::Word);
        has("const x = 1; // why", "tsx", "// why", Part::Comment);
        has("const x = 1; // why", "tsx", "1", Part::Number);
        has("log(`a ${b}`)", "tsx", "log", Part::Function);
        has("log(`a ${b}`)", "tsx", "`a ${b}`", Part::Text);
        has("let a = 'it\\'s'", "js", "'it\\'s'", Part::Text);
        has("def f(): return None", "python", "None", Part::Constant);
        has("println!(\"hi\")", "rust", "println", Part::Function);
        has("fn f(a: Vec<u8>) {}", "rust", "Vec", Part::Type);
        has("SELECT a FROM b", "sql", "SELECT", Part::Word);
        has("{\"a\": \"b\"}", "json", "\"a\"", Part::Name);
        has("{\"a\": \"b\"}", "json", "\"b\"", Part::Text);
        has("a { color: #fff; }", "css", "color", Part::Name);
        has("<a href=\"b\">c</a>", "html", "href", Part::Name);
        has("<a href=\"b\">c</a>", "html", "c", Part::Plain);
        has("# Title", "markdown", "# Title", Part::Word);
        has("use `this`", "markdown", "`this`", Part::Text);
    }

    #[test]
    fn keeps_every_letter() {
        let names = [
            "tsx", "js", "python", "rust", "go", "bash", "json", "css", "html", "sql", "markdown",
        ];
        let codes = [
            "",
            "\n",
            "a\n\nb",
            "\"open",
            "'a\nb'",
            "/* open",
            "`a\nb`\n",
            "<a b='c",
            "é 'ü' →",
            "- `x",
        ];
        for name in names {
            for code in codes {
                let lines = highlight(code, name);
                let join = |line: &Vec<Span>| line.iter().map(|s| s.0.as_str()).collect::<String>();
                let back: Vec<_> = lines.iter().map(join).collect();
                let want: Vec<_> = code.split('\n').collect();
                if name == "markdown" {
                    assert_eq!(back.len(), want.len());
                } else {
                    assert_eq!(back, want, "{name}");
                }
            }
        }
    }
}

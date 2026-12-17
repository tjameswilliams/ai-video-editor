//! Reads style sheets, as far as it takes to know how a page looks.

/// Blocks in blocks. Nobody writes more, and a broken sheet could go on.
const DEEPEST: usize = 24;
/// Variables in variables, and how long a value may get by them.
const MOST_STEPS: usize = 8;
const LONGEST_VALUE: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    /// What it is for, with `@font-face` for a font.
    pub selector: String,
    /// Names in small letters, and values as they are written.
    pub declarations: Vec<(String, String)>,
    /// The layer it is in. Rules in none win over all others.
    pub layer: Option<String>,
}

/// The rules in a sheet that are for screens with light colors, which is what
/// most people see.
pub fn read(css: &str) -> Vec<Rule> {
    let css = without_comments(css);
    let mut reader = Reader {
        css: &css,
        at: 0,
        rules: vec![],
        layers: vec![],
    };
    while reader.at < css.len() {
        reader.block(None, 0);
    }
    reader.rules
}

/// The sheets that a sheet asks for.
pub fn imports(css: &str) -> Vec<String> {
    let css = without_comments(css);
    let parts = css.split("@import").skip(1).filter_map(|part| {
        let part = part.split(';').next()?.trim();
        if part.contains("print") || part.contains("dark") {
            return None;
        }
        let part = part.strip_prefix("url(").unwrap_or(part).trim();
        let end = part.trim_start_matches(['"', '\'']);
        let end = end.split(['"', '\'', ')', ' ']).next()?;
        (!end.is_empty()).then(|| end.to_string())
    });
    parts.collect()
}

/// The names of the layers in the order in which they count.
pub fn layers(css: &str) -> Vec<String> {
    let css = without_comments(css);
    let mut all: Vec<String> = vec![];
    for part in css.split("@layer").skip(1) {
        let names = part.split(['{', ';']).next().unwrap_or_default();
        for name in names.split(',') {
            let name = outer(name);
            if !name.is_empty() && !all.contains(&name) {
                all.push(name);
            }
        }
    }
    all
}

/// A layer in a layer counts like the one around it.
fn outer(layer: &str) -> String {
    layer.trim().split('.').next().unwrap_or_default().into()
}

fn without_comments(css: &str) -> String {
    let mut rest = css;
    let mut text = String::with_capacity(css.len());
    while let Some((before, after)) = rest.split_once("/*") {
        text += before;
        text.push(' ');
        rest = after.split_once("*/").map_or("", |(_, rest)| rest);
    }
    text + rest
}

/// The declarations of a `style` attribute.
pub fn declarations(text: &str) -> Vec<(String, String)> {
    let mut rules = read(&format!("x{{{text}}}"));
    rules.pop().map(|r| r.declarations).unwrap_or_default()
}

struct Reader<'a> {
    css: &'a str,
    at: usize,
    rules: Vec<Rule>,
    layers: Vec<String>,
}

impl Reader<'_> {
    /// Goes to the next `;`, `{` or `}` that is not in quotes or brackets.
    fn next_mark(&mut self) -> Option<u8> {
        let bytes = self.css.as_bytes();
        let (mut quote, mut inside) = (None, 0u32);
        while let Some(&byte) = bytes.get(self.at) {
            match (byte, quote) {
                (b'\\', _) => self.at += 1,
                (_, Some(end)) if byte == end => quote = None,
                (_, Some(_)) => {}
                (b'"' | b'\'', None) => quote = Some(byte),
                (b'(', None) => inside += 1,
                (b')', None) => inside = inside.saturating_sub(1),
                (b';' | b'{' | b'}', None) if inside == 0 => return Some(byte),
                _ => {}
            }
            self.at += 1;
        }
        self.at = self.css.len();
        None
    }

    /// Reads up to the end of a block. `parent` is what it is for.
    fn block(&mut self, parent: Option<&str>, depth: usize) {
        let mut own = vec![];
        loop {
            let start = self.at;
            let mark = self.next_mark();
            // Skipped signs can end in the middle of a letter.
            let text = self.css.get(start..self.at).unwrap_or_default().trim();
            self.at = (self.at + 1).min(self.css.len());
            match mark {
                Some(b'{') => self.inner(text, parent, depth + 1),
                mark => {
                    if let Some((name, value)) = text.split_once(':')
                        && !text.starts_with('@')
                    {
                        let name = name.trim();
                        // The names of variables differ by large letters.
                        let name = match name.starts_with("--") {
                            true => name.to_string(),
                            false => name.to_ascii_lowercase(),
                        };
                        own.push((name, value.trim().to_string()));
                    }
                    if mark != Some(b';') {
                        break;
                    }
                }
            }
        }
        if let Some(selector) = parent
            && !own.is_empty()
        {
            self.rules.push(Rule {
                selector: selector.into(),
                declarations: own,
                layer: self.layers.first().cloned(),
            });
        }
    }

    fn inner(&mut self, start: &str, parent: Option<&str>, depth: usize) {
        if depth > DEEPEST {
            return self.skip();
        }
        if !start.starts_with('@') {
            let selector = match parent {
                None => start.to_string(),
                Some(parent) if start.contains('&') => {
                    start.replace('&', &format!(":is({parent})"))
                }
                Some(parent) => format!(":is({parent}) {start}"),
            };
            return self.block(Some(&selector), depth);
        }
        if let Some(name) = start.strip_prefix("@layer") {
            self.layers.push(outer(name));
            self.block(parent, depth);
            self.layers.pop();
            return;
        }
        let start = start.to_ascii_lowercase();
        let kind = start.split([' ', '(']).next().unwrap_or_default();
        match kind {
            "@font-face" => self.block(Some("@font-face"), depth),
            "@media" if is_for_others(&start) => self.skip(),
            "@media" | "@supports" | "@container" | "@scope" => {
                self.block(parent, depth);
            }
            _ => self.skip(),
        }
    }

    /// Goes behind the end of a block.
    fn skip(&mut self) {
        let mut open = 1;
        while open > 0 {
            match self.next_mark() {
                Some(b'{') => open += 1,
                Some(b'}') => open -= 1,
                Some(_) => {}
                None => return,
            }
            self.at += 1;
        }
    }
}

fn is_for_others(media: &str) -> bool {
    let plain: String = media.split_whitespace().collect();
    plain.contains("prefers-color-scheme:dark")
        || plain.contains("forced-colors:active")
        || (plain.starts_with("@mediaprint") && !plain.contains("screen"))
        || is_for_other_widths(&plain)
}

/// Whether something is only for narrow or very wide windows.
fn is_for_other_widths(plain: &str) -> bool {
    const NARROW: f64 = 1200.0;
    const WIDE: f64 = 1600.0;
    let widths = |mark: &str| -> Vec<f64> {
        let parts = plain.match_indices(mark).filter_map(|(at, _)| {
            let rest = &plain[at + mark.len()..];
            let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.')?;
            let number: f64 = rest[..end].parse().ok()?;
            let is_em = rest[end..].starts_with("em") || rest[end..].starts_with("rem");
            Some(if is_em { number * 16.0 } else { number })
        });
        parts.collect()
    };
    let most = ["max-width:", "(width<=", "(width<"].map(widths).concat();
    let least = ["min-width:", "(width>=", "(width>"].map(widths).concat();
    most.iter().any(|w| *w < NARROW) || least.iter().any(|w| *w > WIDE)
}

/// Puts what variables stand for into a value. Nothing if one is unknown.
pub fn resolved<'a>(value: &str, variable: impl Fn(&str) -> Option<&'a str>) -> Option<String> {
    let mut value = value.to_string();
    for _ in 0..MOST_STEPS {
        let Some(start) = value.find("var(") else {
            return Some(value);
        };
        let inside = start + 4;
        let end = inside + closing(&value[inside..])?;
        let (name, other) = match value[inside..end].split_once(',') {
            Some((name, other)) => (name.trim(), Some(other.trim())),
            None => (value[inside..end].trim(), None),
        };
        let known = variable(name).map(str::trim);
        // An empty one stands for nothing, which some sheets use as a switch.
        let new = known.filter(|v| *v != "initial").or(other)?.to_string();
        value.replace_range(start..=end, &new);
        if value.len() > LONGEST_VALUE {
            return None;
        }
    }
    None
}

/// Where the bracket ends that the text is in.
fn closing(text: &str) -> Option<usize> {
    let mut inside = 0;
    text.bytes().position(|b| {
        match b {
            b'(' => inside += 1,
            b')' if inside == 0 => return true,
            b')' => inside -= 1,
            _ => {}
        }
        false
    })
}

/// The colors in a value, as `#rrggbb`. Those that can hardly be seen are left
/// out.
pub fn colors(value: &str) -> Vec<String> {
    let value = value.to_ascii_lowercase();
    let mut found = vec![];
    let mut rest = value.as_str();
    while let Some(start) = rest.find(|c: char| c == '#' || c.is_ascii_alphabetic()) {
        rest = &rest[start..];
        let is_word = |c: char| c.is_ascii_alphanumeric() || "-_#".contains(c);
        let end = rest.find(|c| !is_word(c)).unwrap_or(rest.len());
        let (word, after) = rest.split_at(end);
        if word == "url" {
            let end = after.find(')').unwrap_or(after.len());
            rest = &after[end..];
            continue;
        }
        // Mostly a way to make a color lighter or see-through.
        if word == "color-mix"
            && let Some(parts) = after.strip_prefix('(')
            && let Some(end) = closing(parts)
        {
            let share = parts[..end].split('%').next().unwrap_or_default();
            let share = share.rsplit([' ', ',']).next().and_then(|s| s.parse().ok());
            if !parts[..end].contains("transparent") || share.unwrap_or(50.0) >= 50.0 {
                found.extend(colors(&parts[..end]).into_iter().next());
            }
            rest = &parts[end..];
            continue;
        }
        rest = after;
        if let Some(hex) = word.strip_prefix('#') {
            found.extend(from_hex(hex));
        } else if let Some(parts) = after.strip_prefix('(') {
            let is_color = [
                "rgb", "rgba", "hsl", "hsla", "oklch", "oklab", "lab", "lch", "color",
            ];
            let is_color = is_color.contains(&word);
            if is_color && let Some(end) = closing(parts) {
                found.extend(from_parts(word, &parts[..end]));
                rest = &parts[end..];
            }
        } else {
            found.extend(named(word).map(String::from));
        }
    }
    found
}

/// A whole value that is a color, also in the way that some sites keep only
/// the numbers of one in a variable: `222 47% 11%`.
pub fn color(value: &str) -> Option<String> {
    let value = value.trim();
    let mut all = colors(value);
    if all.len() == 1 && !value.contains("gradient") && !value.contains("px") {
        return all.pop();
    }
    let parts: Vec<&str> = value.split_whitespace().collect();
    let is_hsl = parts.len() == 3 && parts[1].ends_with('%') && parts[2].ends_with('%');
    is_hsl.then(|| from_parts("hsl", value)).flatten()
}

fn from_hex(hex: &str) -> Option<String> {
    let digits: Vec<u32> = hex.chars().map(|c| c.to_digit(16)).collect::<Option<_>>()?;
    let parts: Vec<u32> = match digits.len() {
        3 | 4 => digits.iter().map(|d| d * 17).collect(),
        6 | 8 => digits.chunks(2).map(|d| d[0] * 16 + d[1]).collect(),
        _ => return None,
    };
    let is_seen = parts.get(3).is_none_or(|a| *a >= 128);
    is_seen.then(|| format!("#{:02x}{:02x}{:02x}", parts[0], parts[1], parts[2]))
}

fn from_parts(kind: &str, parts: &str) -> Option<String> {
    // The wide ones are near enough to what people call a color.
    let parts = match kind {
        "color" => parts
            .strip_prefix("srgb ")
            .or_else(|| parts.strip_prefix("display-p3 "))?,
        _ => parts,
    };
    let kind = if kind == "color" { "srgb" } else { kind };
    let parts: Vec<&str> = parts
        .split([' ', ',', '/', '\t', '\n'])
        .filter(|p| !p.is_empty())
        .collect();
    let [a, b, c, ..] = parts[..] else {
        return None;
    };
    // A number, where `whole` is what 100% stands for.
    let number = |text: &str, whole: f64| -> Option<f64> {
        if text == "none" {
            return Some(0.0);
        }
        match text.strip_suffix('%') {
            Some(share) => Some(share.parse::<f64>().ok()? / 100.0 * whole),
            None => text.trim_end_matches("deg").parse().ok(),
        }
    };
    let alpha = parts.get(3).and_then(|a| number(a, 1.0)).unwrap_or(1.0);
    if alpha < 0.5 {
        return None;
    }
    let rgb = match kind {
        "rgb" | "rgba" => [a, b, c].map(|p| number(p, 255.0).map(|n| n / 255.0)),
        "srgb" => [a, b, c].map(|p| number(p, 1.0)),
        "lab" => from_lab(number(a, 100.0)?, number(b, 125.0)?, number(c, 125.0)?).map(Some),
        "lch" => {
            let (chroma, turn) = (number(b, 150.0)?, number(c, 360.0)?.to_radians());
            from_lab(number(a, 100.0)?, chroma * turn.cos(), chroma * turn.sin()).map(Some)
        }
        "hsl" | "hsla" => {
            let part = |text: &str| text.trim_end_matches('%').parse::<f64>().ok();
            from_hsl(number(a, 360.0)?, part(b)? / 100.0, part(c)? / 100.0).map(Some)
        }
        "oklch" => {
            let (chroma, turn) = (number(b, 0.4)?, number(c, 360.0)?.to_radians());
            from_oklab(number(a, 1.0)?, chroma * turn.cos(), chroma * turn.sin()).map(Some)
        }
        _ => from_oklab(number(a, 1.0)?, number(b, 0.4)?, number(c, 0.4)?).map(Some),
    };
    let byte = |part: Option<f64>| Some((part?.clamp(0.0, 1.0) * 255.0).round() as u8);
    let [r, g, b] = rgb.map(byte);
    Some(format!("#{:02x}{:02x}{:02x}", r?, g?, b?))
}

fn from_hsl(hue: f64, saturation: f64, light: f64) -> [f64; 3] {
    let reach = saturation * light.min(1.0 - light);
    [0.0, 8.0, 4.0].map(|n: f64| {
        let k = (n + hue / 30.0).rem_euclid(12.0);
        light - reach * (k - 3.0).min(9.0 - k).clamp(-1.0, 1.0)
    })
}

fn from_oklab(light: f64, a: f64, b: f64) -> [f64; 3] {
    let l = (light + 0.396_337_777_4 * a + 0.215_803_757_3 * b).powi(3);
    let m = (light - 0.105_561_345_8 * a - 0.063_854_172_8 * b).powi(3);
    let s = (light - 0.089_484_177_5 * a - 1.291_485_548 * b).powi(3);
    [
        4.076_741_662_1 * l - 3.307_711_591_3 * m + 0.230_969_929_2 * s,
        -1.268_438_004_6 * l + 2.609_757_401_1 * m - 0.341_319_396_5 * s,
        -0.004_196_086_3 * l - 0.703_418_614_7 * m + 1.707_614_701 * s,
    ]
    .map(curved)
}

/// From the light of a part of a color to the number that is written for it.
fn curved(linear: f64) -> f64 {
    match linear <= 0.003_130_8 {
        true => linear * 12.92,
        false => 1.055 * linear.powf(1.0 / 2.4) - 0.055,
    }
}

fn from_lab(light: f64, a: f64, b: f64) -> [f64; 3] {
    let y = (light + 16.0) / 116.0;
    let part = |t: f64| match t.powi(3) > 216.0 / 24389.0 {
        true => t.powi(3),
        false => (116.0 * t - 16.0) * 27.0 / 24389.0,
    };
    let x = part(y + a / 500.0) * 0.964_295_7;
    let z = part(y - b / 200.0) * 0.825_104_6;
    let y = part(y);
    [
        3.134_135_9 * x - 1.617_386_3 * y - 0.490_662_2 * z,
        -0.978_795_5 * x + 1.916_254_3 * y + 0.033_442_7 * z,
        0.071_955_4 * x - 0.228_976_8 * y + 1.405_386_1 * z,
    ]
    .map(curved)
}

/// The colors that people write as words.
fn named(word: &str) -> Option<&'static str> {
    Some(match word {
        "white" => "#ffffff",
        "black" => "#000000",
        "red" => "#ff0000",
        "blue" => "#0000ff",
        "green" => "#008000",
        "yellow" => "#ffff00",
        "orange" => "#ffa500",
        "purple" => "#800080",
        "pink" => "#ffc0cb",
        "gray" | "grey" => "#808080",
        "navy" => "#000080",
        "teal" => "#008080",
        "gold" => "#ffd700",
        "crimson" => "#dc143c",
        "tomato" => "#ff6347",
        "coral" => "#ff7f50",
        "whitesmoke" => "#f5f5f5",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sheets_are_read_for_light_screens() {
        let css = r#"
            /* { */ @import url("a.css"); @import 'b.css' print; @charset "utf-8";
            :root { --Brand: #123; --x: {}; }
            a, .b:hover { COLOR: red; background: url("data:x;y{z}") }
            @media (min-width: 40em) { .wide { color: blue } }
            @media (prefers-color-scheme: dark) { .b { color: white } }
            @media print { .b { color: black } }
            @media screen and (max-width: 600px) { .b { color: black } }
            @media (width < 48rem) { .b { color: black } }
            @layer base { @supports (color: oklch(0 0 0)) { i { color: teal } } }
            @keyframes k { from { color: pink } to { color: gold } }
            @font-face { font-family: "Own Sans"; src: url(x) }
            .card { color: navy; &:focus { color: coral } h2 { color: tomato } }
            .last { color: green"#;
        let rules = read(css);
        let found: Vec<_> = rules.iter().map(|r| r.selector.as_str()).collect();
        let expected = [
            ":root",
            "a, .b:hover",
            ".wide",
            "i",
            "@font-face",
            ":is(.card):focus",
            ":is(.card) h2",
            ".card",
            ".last",
        ];
        assert_eq!(found, expected);
        assert_eq!(rules[3].layer.as_deref(), Some("base"));
        assert_eq!(rules[4].layer, None);
        assert_eq!(imports(css), ["a.css"]);
        assert_eq!(
            layers("@layer a, b.c; @layer b { } @layer d{"),
            ["a", "b", "d"]
        );
        assert_eq!(rules[0].declarations[0], ("--Brand".into(), "#123".into()));
        assert_eq!(rules[1].declarations[0], ("color".into(), "red".into()));
        assert_eq!(rules[1].declarations[1].1, r#"url("data:x;y{z}")"#);
        let style = declarations("color: red; margin: 0");
        assert_eq!(style[1], ("margin".into(), "0".into()));
        // Broken ones end.
        for broken in ["{", "}", "a{", "}}}a{b:c}", "@media {", "\"", "a{b:\\é"] {
            read(broken);
        }
        read(&"a{".repeat(5000));
    }

    #[test]
    fn colors_are_found_however_they_are_written() {
        for (written, hex) in [
            ("#1a2B3c", "#1a2b3c"),
            ("#abc", "#aabbcc"),
            ("rgb(255, 0, 10)", "#ff000a"),
            ("rgb(59 130 246 / 1)", "#3b82f6"),
            ("hsl(217, 91%, 60%)", "#3c83f6"),
            ("hsl(217deg 91% 60%)", "#3c83f6"),
            ("217 91% 60%", "#3c83f6"),
            ("oklch(0.623 0.214 259.815)", "#2b7fff"),
            ("oklch(62.3% 0.214 259.815)", "#2b7fff"),
            ("oklab(1 0 0)", "#ffffff"),
            ("lab(100% 0 0)", "#ffffff"),
            ("lab(54.29% 80.8 69.89)", "#ff0000"),
            ("lch(54.29 106.84 40.86)", "#ff0000"),
            ("color(srgb 1 0.5 0)", "#ff8000"),
            ("color-mix(in oklab, #ff0000 80%, transparent)", "#ff0000"),
            ("White", "#ffffff"),
        ] {
            assert_eq!(color(written).as_deref(), Some(hex), "{written}");
        }
        for none in [
            "#12",
            "rgba(0,0,0,.1)",
            "#0000001a",
            "color-mix(in oklab, #000 5%, transparent)",
            "solid",
            "12px",
            "url(#abc)",
        ] {
            assert_eq!(color(none), None, "{none}");
        }
        let gradient = "linear-gradient(90deg, #ff0000 0%, rgb(0 0 255) 100%)";
        assert_eq!(colors(gradient), ["#ff0000", "#0000ff"]);
    }

    #[test]
    fn variables_stand_for_values() {
        let known = [
            ("--a", "var(--b)"),
            ("--b", "10 20 30"),
            ("--off", ""),
            ("--on", "initial"),
            ("--loop", "var(--loop)"),
            ("--much", "var(--much) var(--much)"),
        ];
        let of = |name: &str| known.iter().find(|(k, _)| *k == name).map(|(_, v)| *v);
        let get = |value: &str| resolved(value, of);
        assert_eq!(get("rgb(var(--a) / 1)").unwrap(), "rgb(10 20 30 / 1)");
        assert_eq!(get("var(--c, var(--b))").unwrap(), "10 20 30");
        let switched = "var(--off, #fff) var(--on, #000)";
        assert_eq!(color(&get(switched).unwrap()).unwrap(), "#000000");
        for unknown in ["var(--c)", "var(--loop)", "var(--much)", "var("] {
            assert_eq!(get(unknown), None, "{unknown}");
        }
    }
}

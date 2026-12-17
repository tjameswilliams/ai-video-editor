//! Colors and shadows as they are written in settings.

use vello_cpu::color::{AlphaColor, Srgb, parse_color};

/// Red, green, blue and opacity, each 0 to 1.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Color(pub [f32; 4]);

impl Color {
    pub const CLEAR: Self = Self([0.0; 4]);
    pub const WHITE: Self = Self([1.0; 4]);
    pub const BLACK: Self = Self([0.0, 0.0, 0.0, 1.0]);

    /// Reads any CSS color, such as `#3b82f6`, `#3b82f680`, `rgba(0, 0, 0,
    /// 0.5)` or `white`. Anything else gives nothing.
    pub fn parse(text: &str) -> Option<Self> {
        let color = parse_color(text.trim()).ok()?;
        Some(Self(color.to_alpha_color::<Srgb>().components))
    }

    /// As it is written in settings. [`Color::parse`] reads it back.
    pub fn css(self) -> String {
        let [r, g, b, a] = self.0.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
        match a {
            0 => "transparent".into(),
            255 => format!("#{r:02x}{g:02x}{b:02x}"),
            _ => format!("#{r:02x}{g:02x}{b:02x}{a:02x}"),
        }
    }

    pub fn is_clear(self) -> bool {
        self.0[3] <= 0.0
    }

    /// The same color, with its opacity multiplied.
    pub fn faded(self, opacity: f64) -> Self {
        let [r, g, b, a] = self.0;
        Self([r, g, b, a * opacity as f32])
    }

    pub(crate) fn paint(self) -> AlphaColor<Srgb> {
        AlphaColor::new(self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shadow {
    pub x: f32,
    pub y: f32,
    /// As in CSS: twice the spread of the softness.
    pub blur: f32,
    /// How much larger than the box it is. Text ignores it.
    pub grow: f32,
    pub color: Color,
}

impl Shadow {
    /// Reads CSS shadows such as `2px 2px 4px rgba(0,0,0,0.9)`. Parts that
    /// make no sense are left out.
    pub fn parse_list(text: &str) -> Vec<Self> {
        split_outside_brackets(text, |c| c == ',')
            .into_iter()
            .filter_map(Self::parse)
            .collect()
    }

    fn parse(text: &str) -> Option<Self> {
        let mut lengths = vec![];
        let mut color = None;
        for part in split_outside_brackets(text, char::is_whitespace) {
            let number = part.strip_suffix("px").unwrap_or(part);
            match number.parse::<f32>() {
                Ok(length) if length.is_finite() => lengths.push(length),
                _ => color = Some(Color::parse(part)?),
            }
        }
        let (&[x, y], rest) = lengths.split_first_chunk::<2>()?;
        Some(Self {
            x,
            y,
            blur: rest.first().copied().unwrap_or(0.0).max(0.0),
            grow: rest.get(1).copied().unwrap_or(0.0),
            color: color.unwrap_or(Color::BLACK),
        })
    }

    pub(crate) fn deviation(&self) -> f32 {
        self.blur / 2.0
    }
}

pub(crate) fn split_outside_brackets(text: &str, separates: impl Fn(char) -> bool) -> Vec<&str> {
    let mut parts = vec![];
    let (mut depth, mut start) = (0, 0);
    for (i, c) in text.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => depth = (depth - 1).max(0),
            _ if depth == 0 && separates(c) => {
                parts.push(&text[start..i]);
                start = i + c.len_utf8();
            }
            _ => {}
        }
    }
    parts.push(&text[start..]);
    parts.retain(|p| !p.trim().is_empty());
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_colors() {
        let close = |text: &str, want: [f32; 4]| {
            let got = Color::parse(text).unwrap().0;
            assert!(
                got.iter().zip(want).all(|(a, b)| (a - b).abs() < 0.003),
                "{text}: {got:?}"
            );
        };
        close("#ff8000", [1.0, 0.502, 0.0, 1.0]);
        close("#ff800080", [1.0, 0.502, 0.0, 0.502]);
        close(" rgba(0,0,0,0.9) ", [0.0, 0.0, 0.0, 0.9]);
        close("white", [1.0; 4]);
        assert!(Color::parse("transparent").unwrap().is_clear());
        assert_eq!(Color::parse("not a color"), None);
        assert_eq!(Color::parse(""), None);
    }

    #[test]
    fn reads_shadows() {
        let shadows = Shadow::parse_list("0 2px 8px rgba(0,0,0,0.8), 1px 1px #fff");
        assert_eq!(shadows.len(), 2);
        assert_eq!(
            (shadows[0].x, shadows[0].y, shadows[0].blur),
            (0.0, 2.0, 8.0)
        );
        assert_eq!((shadows[1].x, shadows[1].blur), (1.0, 0.0));
        assert_eq!(shadows[1].color, Color::WHITE);
        assert_eq!(Shadow::parse_list("0 0 0 4px red")[0].grow, 4.0);
        assert!(Shadow::parse_list("").is_empty());
        assert!(Shadow::parse_list("none").is_empty());
        assert!(Shadow::parse_list("2px").is_empty());
    }
}

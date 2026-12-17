//! The settings of graphics: what they are, and reading them.

use serde_json::{Map, Value};

use crate::css::{Color, Shadow};
use crate::node::Align;

pub type Properties = Map<String, Value>;

/// One setting of a graphic.
#[derive(Debug)]
pub struct Field {
    /// Its name in the project file.
    pub key: &'static str,
    /// Its name for people.
    pub label: &'static str,
    pub kind: Kind,
}

/// What a setting holds, and what it is when not given.
#[derive(Debug, Clone, Copy)]
pub enum Kind {
    Text(&'static str),
    LongText(&'static str),
    /// Empty when the color is optional and not given.
    Color(&'static str),
    Number {
        start: f64,
        least: f64,
        most: f64,
        step: f64,
    },
    Toggle(bool),
    /// Each option as its value in the project file and its name for people.
    Choice {
        start: &'static str,
        options: &'static [(&'static str, &'static str)],
    },
    /// Font names to try in order, as in CSS.
    Font(&'static str),
    Weight(&'static str),
    /// Shadows, as in CSS.
    Shadow(&'static str),
    /// A file in the project's media.
    Picture,
    /// Any number of items with settings of their own. `start` is JSON.
    List {
        fields: &'static [Field],
        start: &'static str,
    },
    /// Loudness from 0 to 1, spread evenly over its time, or anything else made
    /// by the app and not meant to be typed.
    Numbers,
}

impl Field {
    pub(crate) const fn new(key: &'static str, label: &'static str, kind: Kind) -> Self {
        Self { key, label, kind }
    }

    pub(crate) const fn text(key: &'static str, label: &'static str, start: &'static str) -> Self {
        Self::new(key, label, Kind::Text(start))
    }

    pub(crate) const fn color(key: &'static str, label: &'static str, start: &'static str) -> Self {
        Self::new(key, label, Kind::Color(start))
    }

    /// The size of letters.
    pub(crate) const fn size(key: &'static str, label: &'static str, start: f64) -> Self {
        Self::number(key, label, start, (1.0, 1000.0), 1.0)
    }

    /// A length in pixels, or nothing.
    pub(crate) const fn pixels(key: &'static str, label: &'static str, start: f64) -> Self {
        Self::number(key, label, start, (0.0, 1000.0), 1.0)
    }

    pub(crate) const fn number(
        key: &'static str,
        label: &'static str,
        start: f64,
        (least, most): (f64, f64),
        step: f64,
    ) -> Self {
        let kind = Kind::Number {
            start,
            least,
            most,
            step,
        };
        Self::new(key, label, kind)
    }

    pub(crate) const fn choice(
        key: &'static str,
        label: &'static str,
        start: &'static str,
        options: &'static [(&'static str, &'static str)],
    ) -> Self {
        Self::new(key, label, Kind::Choice { start, options })
    }

    /// What the setting is when not given.
    pub fn start(&self) -> Value {
        match self.kind {
            Kind::Text(text)
            | Kind::LongText(text)
            | Kind::Color(text)
            | Kind::Font(text)
            | Kind::Weight(text)
            | Kind::Shadow(text) => text.into(),
            Kind::Number { start, .. } => number_value(start),
            Kind::Toggle(on) => on.into(),
            Kind::Choice { start, .. } => start.into(),
            Kind::Picture => "".into(),
            Kind::List { start, .. } => {
                serde_json::from_str(start).expect("checked by a test for every graphic")
            }
            Kind::Numbers => example_sound(),
        }
    }
}

/// Made-up loudness, to show what it looks like until there is a real one.
fn example_sound() -> Value {
    let sample = |i: i32| 0.3 + 0.6 * (f64::from(i) * 0.4).sin().abs();
    (0..120).map(sample).collect()
}

/// Whole numbers without a decimal point.
fn number_value(number: f64) -> Value {
    if number.fract() == 0.0 && number.abs() < 1e15 {
        (number as i64).into()
    } else {
        number.into()
    }
}

/// Settings as given, with everything missing or wrong filled in.
#[derive(Clone, Copy)]
pub struct Settings<'a> {
    fields: &'static [Field],
    given: &'a Properties,
}

impl<'a> Settings<'a> {
    pub fn new(fields: &'static [Field], given: &'a Properties) -> Self {
        Self { fields, given }
    }

    /// Everything as it was given.
    pub(crate) fn given(&self) -> &'a Properties {
        self.given
    }

    /// What was given for a setting, if it was and has the right type.
    fn read<T>(&self, key: &str, read: impl Fn(&'a Value) -> Option<T>) -> Result<T, Kind> {
        let field = self.fields.iter().find(|f| f.key == key);
        let field = field.unwrap_or_else(|| panic!("there is no setting called {key}"));
        self.given.get(key).and_then(read).ok_or(field.kind)
    }

    pub fn text(&self, key: &str) -> &'a str {
        self.read(key, Value::as_str)
            .unwrap_or_else(|kind| match kind {
                Kind::Text(text)
                | Kind::LongText(text)
                | Kind::Color(text)
                | Kind::Font(text)
                | Kind::Weight(text)
                | Kind::Shadow(text)
                | Kind::Choice { start: text, .. } => text,
                _ => "",
            })
    }

    pub fn number(&self, key: &str) -> f64 {
        let given = self.read(key, |value| match value {
            Value::String(text) => text.trim().parse().ok(),
            value => value.as_f64(),
        });
        let field = self.fields.iter().find(|f| f.key == key);
        let Some(Kind::Number {
            start, least, most, ..
        }) = field.map(|f| f.kind)
        else {
            panic!("{key} is not a number");
        };
        given
            .ok()
            .filter(|n: &f64| n.is_finite())
            .unwrap_or(start)
            .clamp(least, most)
    }

    pub fn is_on(&self, key: &str) -> bool {
        self.read(key, Value::as_bool)
            .unwrap_or_else(|kind| matches!(kind, Kind::Toggle(true)))
    }

    /// One of the options, even if something else was given.
    pub fn choice(&self, key: &str) -> &'static str {
        let field = self.fields.iter().find(|f| f.key == key);
        let Some(Kind::Choice { start, options }) = field.map(|f| f.kind) else {
            panic!("{key} is not a choice");
        };
        let given = self.given.get(key).and_then(Value::as_str);
        let known = options.iter().find(|(value, _)| Some(*value) == given);
        known.map_or(start, |(value, _)| value)
    }

    pub fn items(&self, key: &str) -> Vec<Settings<'a>> {
        let field = self.fields.iter().find(|f| f.key == key);
        let Some(Kind::List { fields, .. }) = field.map(|f| f.kind) else {
            panic!("{key} is not a list");
        };
        let given = self.given.get(key).and_then(Value::as_array);
        let items = given.into_iter().flatten().filter_map(Value::as_object);
        items.map(|item| Settings::new(fields, item)).collect()
    }

    pub(crate) fn numbers(&self, key: &str) -> &'a [Value] {
        self.read(key, Value::as_array).map_or(&[], Vec::as_slice)
    }

    pub(crate) fn size(&self, key: &str) -> f32 {
        self.number(key) as f32
    }

    /// Clear if it is not a color.
    pub(crate) fn color(&self, key: &str) -> Color {
        Color::parse(self.text(key)).unwrap_or(Color::CLEAR)
    }

    pub(crate) fn weight(&self, key: &str) -> f32 {
        match self.text(key) {
            "normal" => 400.0,
            "bold" => 700.0,
            number => number.parse().map_or(400.0, |w: f32| w.clamp(1.0, 1000.0)),
        }
    }

    pub(crate) fn shadows(&self, key: &str) -> Vec<Shadow> {
        Shadow::parse_list(self.text(key))
    }

    pub(crate) fn align(&self, key: &str) -> Align {
        match self.choice(key) {
            "left" => Align::Left,
            "right" => Align::Right,
            _ => Align::Center,
        }
    }
}

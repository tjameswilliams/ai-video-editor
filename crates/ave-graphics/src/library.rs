//! Every graphic there is.

use serde_json::Value;

use crate::Moment;
use crate::graphics::{audiogram, basics, callouts, captions, cards, charts, code, lists};
use crate::node::Node;
use crate::script;
use crate::settings::{Field, Kind, Properties, Settings};

pub struct Graphic {
    /// Its name in the project file.
    pub id: &'static str,
    /// Its name for people.
    pub name: &'static str,
    pub category: Category,
    /// What it is good for, in a sentence or two.
    pub about: &'static str,
    /// How long a new one stays on screen.
    pub seconds: f64,
    /// Where a new one goes: center x, center y, width and height, in percent
    /// of the frame.
    pub place: [f64; 4],
    pub fields: &'static [Field],
    /// JSON with the settings of a new one that differ from the usual.
    pub example: &'static str,
    pub(crate) draw: fn(&Settings, &Moment) -> Node,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    Basics,
    Titles,
    Annotations,
    Charts,
    Lists,
    /// Captions, sound and code.
    Special,
}

impl Category {
    pub const ALL: [Self; 6] = [
        Self::Basics,
        Self::Titles,
        Self::Annotations,
        Self::Charts,
        Self::Lists,
        Self::Special,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Basics => "Basics",
            Self::Titles => "Titles",
            Self::Annotations => "Annotations",
            Self::Charts => "Numbers and charts",
            Self::Lists => "Lists",
            Self::Special => "Captions, sound and code",
        }
    }
}

/// In the order to show them.
pub const LIBRARY: &[Graphic] = &[
    basics::TEXT,
    basics::RECTANGLE,
    basics::CIRCLE,
    basics::IMAGE,
    cards::FULLSCREEN,
    cards::MINIMAL,
    cards::CLASSIC,
    cards::MODERN,
    callouts::CIRCLE,
    callouts::ARROW,
    callouts::POINTER,
    callouts::HIGHLIGHT,
    charts::COUNTER,
    charts::BARS,
    charts::PROGRESS,
    charts::TIMER,
    lists::CHECKLIST,
    lists::TIMELINE,
    captions::KINETIC,
    audiogram::BARS,
    code::REVEAL,
];

pub fn find(id: &str) -> Option<&'static Graphic> {
    LIBRARY.iter().find(|graphic| graphic.id == id)
}

/// The graphic of something in a project, which may be one of the library or
/// a script. Nothing if there is no such graphic or the script does not work.
pub fn graphic_of(component: &str, properties: &Properties) -> Option<&'static Graphic> {
    if component == script::SCRIPT {
        return script::graphic(properties).ok();
    }
    find(component)
}

impl Graphic {
    /// What to draw at a moment.
    pub fn draw(&self, properties: &Properties, moment: &Moment) -> Node {
        // Lists are the one thing that is not filled in while reading.
        let is_missing = |f: &&Field| {
            matches!(f.kind, Kind::List { .. })
                && !properties.get(f.key).is_some_and(Value::is_array)
        };
        let mut missing = self.fields.iter().filter(is_missing).peekable();
        if missing.peek().is_some() {
            let mut whole = properties.clone();
            whole.extend(missing.map(|f| (f.key.to_owned(), f.start())));
            return (self.draw)(&Settings::new(self.fields, &whole), moment);
        }
        (self.draw)(&Settings::new(self.fields, properties), moment)
    }

    /// The settings of a new one.
    pub fn start(&self) -> Properties {
        let mut settings: Properties = self
            .fields
            .iter()
            .map(|f| (f.key.to_owned(), f.start()))
            .collect();
        let example = serde_json::from_str(self.example);
        let example: Properties = example.expect("checked by a test for every graphic");
        settings.extend(example);
        settings
    }

    /// The settings of a new item in one of its lists.
    pub fn new_item(fields: &[Field]) -> Value {
        let fields = fields.iter().filter(|f| !matches!(f.kind, Kind::Numbers));
        let settings = fields.map(|f| (f.key.to_owned(), f.start()));
        Value::Object(settings.collect())
    }

    /// The picture files it shows.
    pub fn files<'a>(&self, properties: &'a Properties) -> Vec<&'a str> {
        let pictures = self
            .fields
            .iter()
            .filter(|f| matches!(f.kind, Kind::Picture));
        let files = pictures.filter_map(|f| properties.get(f.key)?.as_str());
        files.filter(|file| !file.is_empty()).collect()
    }

    /// The words in it that say best which one it is.
    pub fn words(&self, properties: &Properties) -> Option<String> {
        if let Some(name) = properties.get(script::NAME).and_then(Value::as_str) {
            return Some(name.to_owned());
        }
        self.fields.iter().find_map(|field| {
            let given = properties.get(field.key);
            let words = match field.kind {
                Kind::Text(_) | Kind::LongText(_) => given.and_then(Value::as_str),
                Kind::List { fields, .. } => given
                    .and_then(|items| items.get(0))
                    .and_then(|item| fields.iter().find_map(|f| item.get(f.key)?.as_str())),
                _ => None,
            };
            let line = words?.lines().find(|line| !line.trim().is_empty())?;
            Some(line.trim().to_owned())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_graphic_is_complete() {
        for (i, graphic) in LIBRARY.iter().enumerate() {
            let same = LIBRARY[..i].iter().any(|other| other.id == graphic.id);
            assert!(!same, "{} is there twice", graphic.id);
            let start = graphic.start();
            for key in start.keys() {
                let known = graphic.fields.iter().any(|f| f.key == key);
                assert!(known, "{} has no setting {key}", graphic.id);
            }
            for field in graphic.fields {
                if let Kind::List { fields, .. } = field.kind {
                    for item in field.start().as_array().unwrap() {
                        for key in item.as_object().unwrap().keys() {
                            assert!(fields.iter().any(|f| f.key == key), "{key}");
                        }
                    }
                }
                if let Kind::Choice { start, options } = field.kind {
                    assert!(options.iter().any(|(value, _)| *value == start));
                }
            }
            assert!(graphic.seconds > 0.0 && graphic.place.iter().all(|p| *p > 0.0));
        }
    }

    /// Also finds any setting that is read under a name it does not have.
    #[test]
    fn every_graphic_draws_whatever_it_is_given() {
        let moment = |time| Moment {
            time,
            duration: 5.0,
            width: 640.0,
            height: 360.0,
        };
        for graphic in LIBRARY {
            let start = graphic.start();
            let nonsense = graphic.fields.iter().map(|f| (f.key.into(), Value::Null));
            let nonsense: Properties = nonsense.collect();
            for time in [0.0, 0.4, 3.0, 100.0] {
                graphic.draw(&Properties::new(), &moment(time));
                graphic.draw(&nonsense, &moment(time));
                graphic.draw(&start, &moment(time));
            }
            // Every option of every choice.
            for field in graphic.fields {
                let Kind::Choice { options, .. } = field.kind else {
                    continue;
                };
                for (value, _) in options {
                    let mut changed = start.clone();
                    changed.insert(field.key.into(), (*value).into());
                    graphic.draw(&changed, &moment(1.0));
                }
            }
        }
    }

    #[test]
    fn finds_the_words() {
        let words = |id: &str| find(id).unwrap().words(&find(id).unwrap().start());
        assert_eq!(words("text.basic").as_deref(), Some("New text"));
        assert_eq!(words("list.timeline").as_deref(), Some("Idea"));
        assert_eq!(words("shape.rect"), None);
    }
}

//! The settings that a script says it has.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use rhai::{Array, Dynamic, Map};
use serde_json::Value;

use super::style::{Result, distance, number, string};
use super::{SCRIPT, draw};
use crate::library::{Category, Graphic};
use crate::settings::{Field, Kind, Settings};

const TYPES: [&str; 11] = [
    "text",
    "long_text",
    "color",
    "number",
    "toggle",
    "choice",
    "font",
    "weight",
    "shadow",
    "picture",
    "list",
];
const MOST: usize = 60;

/// The graphic that has these settings, for the rest of the app. Scripts with
/// the same settings share one, and it stays for as long as the app runs: there
/// are few of them and they are small.
pub(super) fn graphic(settings: Option<&Dynamic>) -> Result<&'static Graphic> {
    static KNOWN: OnceLock<Mutex<HashMap<String, &'static Graphic>>> = OnceLock::new();
    let name = settings.map_or(String::new(), |s| format!("{s:?}"));
    let known = KNOWN.get_or_init(Mutex::default);
    if let Some(graphic) = known.lock().expect("nothing panics here").get(&name) {
        return Ok(graphic);
    }
    let fields = match settings {
        Some(settings) => fields(settings, true)?,
        None => vec![],
    };
    let graphic: &'static Graphic = Box::leak(Box::new(Graphic {
        id: SCRIPT,
        name: "AI graphic",
        category: Category::Special,
        about: "Written by AI from a description",
        seconds: 5.0,
        place: [50.0, 50.0, 100.0, 100.0],
        fields: Vec::leak(fields),
        example: "{}",
        draw,
    }));
    known
        .lock()
        .expect("nothing panics here")
        .insert(name, graphic);
    Ok(graphic)
}

fn keep(text: String) -> &'static str {
    Box::leak(text.into_boxed_str())
}

fn fields(settings: &Dynamic, lists: bool) -> Result<Vec<Field>> {
    let all = settings.clone().into_array();
    let all = all.map_err(|_| "SETTINGS has to be a list of maps: [#{ key: \"title\", .. }]")?;
    if all.len() > MOST {
        return Err(format!("SETTINGS has more than {MOST} settings"));
    }
    let mut fields: Vec<Field> = vec![];
    for (i, setting) in all.into_iter().enumerate() {
        let setting = setting
            .try_cast::<Map>()
            .ok_or_else(|| format!("setting {} is not a map: #{{ key: \"title\", .. }}", i + 1))?;
        let key = setting
            .get("key")
            .map(string)
            .transpose()?
            .unwrap_or_default();
        let is_name = key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            && key.starts_with(|c: char| c.is_ascii_alphabetic());
        if !is_name {
            return Err(format!(
                "setting {} needs a `key` of letters, digits and underscores",
                i + 1
            ));
        }
        if fields.iter().any(|f| f.key == key) {
            return Err(format!("there are two settings with the key \"{key}\""));
        }
        let field = field(key.clone(), &setting, lists);
        fields.push(field.map_err(|problem| format!("setting \"{key}\": {problem}"))?);
    }
    Ok(fields)
}

fn field(key: String, setting: &Map, lists: bool) -> Result<Field> {
    let names = [
        "key", "label", "type", "value", "min", "max", "step", "options", "of",
    ];
    if let Some(other) = setting.keys().find(|k| !names.contains(&k.as_str())) {
        return Err(format!(
            "there is no `{other}`. There is: {}",
            names.join(", ")
        ));
    }
    let get = |name: &str| setting.get(name).filter(|v| !v.is_unit());
    let label = match get("label") {
        Some(label) => string(label)?,
        None => as_label(&key),
    };
    let kind = get("type").map(string).transpose()?;
    let kind = kind.ok_or_else(|| format!("give it a `type`: {}", TYPES.join(", ")))?;
    let text = |usual: &str| -> Result<&'static str> {
        Ok(keep(
            get("value")
                .map(string)
                .transpose()?
                .unwrap_or_else(|| usual.into()),
        ))
    };
    let kind = match kind.as_str() {
        "text" => Kind::Text(text("")?),
        "long_text" => Kind::LongText(text("")?),
        "color" => Kind::Color(text("#ffffff")?),
        "font" => Kind::Font(text("sans-serif")?),
        "weight" => match get("value") {
            Some(value) if value.is_int() => Kind::Weight(keep(value.to_string())),
            _ => Kind::Weight(text("normal")?),
        },
        "shadow" => Kind::Shadow(text("")?),
        "picture" => Kind::Picture,
        "toggle" => {
            let on = get("value").map(Dynamic::as_bool).transpose();
            Kind::Toggle(
                on.map_err(|_| "its value is true or false")?
                    .unwrap_or(false),
            )
        }
        "number" => {
            let read = |name: &str| get(name).map(number).transpose();
            let is_whole = |name: &str| get(name).is_none_or(Dynamic::is_int);
            let start = read("value")?.unwrap_or(0.0);
            let least = read("min")?.unwrap_or(0f64.min(start));
            let most = read("max")?.unwrap_or_else(|| (start * 4.0).max(100.0));
            if least >= most || start < least || start > most {
                return Err("its value has to be between `min` and `max`".into());
            }
            let whole = is_whole("value") && is_whole("min") && is_whole("max");
            let step = match read("step")? {
                Some(step) if step > 0.0 => step,
                Some(_) => return Err("its `step` has to be more than 0".into()),
                None if whole => 1.0,
                None => 0.01,
            };
            Kind::Number {
                start,
                least,
                most,
                step,
            }
        }
        "choice" => {
            let options = get("options").cloned().unwrap_or_default().into_array();
            let options = options.unwrap_or_default();
            let options = options.iter().map(string).collect::<Result<Vec<_>>>()?;
            if options.len() < 2 {
                return Err("give it at least two `options`, such as [\"left\", \"right\"]".into());
            }
            let start = text(&options[0])?;
            if !options.iter().any(|o| o == start) {
                return Err(format!("its value \"{start}\" is not one of its options"));
            }
            let options = options.into_iter().map(|option| {
                let label = keep(as_label(&option));
                (keep(option), label)
            });
            Kind::Choice {
                start,
                options: Vec::leak(options.collect()),
            }
        }
        "list" => {
            if !lists {
                return Err("a list cannot hold other lists".into());
            }
            let inside = get("of").ok_or("give the settings of its items as `of: [..]`")?;
            let fields: &'static [Field] = Vec::leak(fields(inside, false)?);
            let items: Array = get("value")
                .cloned()
                .unwrap_or_default()
                .into_array()
                .unwrap_or_default();
            let items = items.iter().map(|item| start_of(item, fields));
            let items = Value::Array(items.collect::<Result<_>>()?);
            Kind::List {
                fields,
                start: keep(items.to_string()),
            }
        }
        other => {
            let near = TYPES
                .iter()
                .min_by_key(|t| distance(t, other))
                .expect("there are some");
            return Err(format!(
                "there is no type \"{other}\" (perhaps \"{near}\"). There is: {}",
                TYPES.join(", ")
            ));
        }
    };
    Ok(Field {
        key: keep(key),
        label: keep(label),
        kind,
    })
}

/// `startYear` and `start_year` are "Start year".
fn as_label(key: &str) -> String {
    let mut label = String::new();
    for c in key.chars() {
        match c {
            '_' | '-' => label.push(' '),
            c if c.is_uppercase() && label.ends_with(char::is_lowercase) => {
                label.push(' ');
                label.extend(c.to_lowercase());
            }
            c => label.push(c),
        }
    }
    let mut letters = label.trim().chars();
    let first = letters.next().map(|c| c.to_uppercase().to_string());
    first.unwrap_or_default() + letters.as_str()
}

fn start_of(item: &Dynamic, fields: &[Field]) -> Result<Value> {
    let item = item.read_lock::<Map>();
    let item = item.ok_or("the items in `value` have to be maps")?;
    if let Some(key) = item
        .keys()
        .find(|k| !fields.iter().any(|f| f.key == k.as_str()))
    {
        return Err(format!("its items have no setting \"{key}\""));
    }
    let values = fields.iter().map(|field| {
        let value = match item.get(field.key) {
            Some(value) => json(value)?,
            None => field.start(),
        };
        Ok((field.key.to_owned(), value))
    });
    Ok(Value::Object(values.collect::<Result<_>>()?))
}

fn json(value: &Dynamic) -> Result<Value> {
    if let Ok(on) = value.as_bool() {
        return Ok(on.into());
    }
    if let Ok(number) = value.as_int() {
        return Ok(number.into());
    }
    match value.is_float() {
        true => Ok(number(value)?.into()),
        false => Ok(string(value)?.into()),
    }
}

/// The settings as the script sees them.
pub(super) fn values(fields: &[Field], settings: &Settings) -> Map {
    let value = |field: &Field| -> Dynamic {
        match field.kind {
            Kind::Number { step, start, .. } => {
                let number = settings.number(field.key);
                if step.fract() == 0.0 && start.fract() == 0.0 {
                    (number.round() as i64).into()
                } else {
                    number.into()
                }
            }
            Kind::Toggle(_) => settings.is_on(field.key).into(),
            Kind::Choice { .. } => settings.choice(field.key).into(),
            Kind::List { fields, .. } => {
                let items = settings.items(field.key);
                let items = items.iter().map(|item| values(fields, item).into());
                items.collect::<Array>().into()
            }
            _ => settings.text(field.key).to_owned().into(),
        }
    };
    fields.iter().map(|f| (f.key.into(), value(f))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_readable() {
        assert_eq!(as_label("startYear"), "Start year");
        assert_eq!(as_label("accent_color"), "Accent color");
        assert_eq!(as_label("left"), "Left");
    }
}

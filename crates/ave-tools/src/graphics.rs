//! Graphics, from the library and written by a model.

use ave_ai::{Cancel, Job, Output, write_graphic as write};
use ave_core::easing::Easing;
use ave_core::keyframes::Spot;
use ave_core::model::{Overlay, Placement, Timeline};
use ave_core::overlays::{Motion, MotionKind};
use ave_graphics::script::{self, NAME, SCRIPT, SOURCE};
use ave_graphics::{Category, Field, Graphic, Kind, LIBRARY, Properties, graphic_of};
use ave_store::{MediaItem, MediaKind};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::audiograms::AUDIOGRAM;
use crate::describe::num;
use crate::input::{list, number, object, one_of, parse, settings, text};
use crate::{Def, Group, Refused, Toolbox, find_graphic, find_media, guides, rules_in_words};

type Done = Result<Output, String>;

pub const EASINGS: &[&str] = &["linear", "easeIn", "easeOut", "easeInOut"];
const MOTIONS: &[&str] = &["none", "fade", "left", "right", "top", "bottom", "scale"];

pub const TOOLS: &[Def] = &[
    Def {
        name: "list_graphics",
        group: Group::Graphics,
        about: "Shows the graphics that are ready to use, such as titles, lower thirds, callouts, charts and lists. With an id it shows all settings of that one. Those of style guides are here too.",
        input: || object(&[("graphic", text("The id of one of them, such as text.basic"))]),
        run: list_graphics,
        label: "Read the list of graphics",
    },
    Def {
        name: "add_graphic",
        group: Group::Graphics,
        about: "Puts a graphic from list_graphics in front of the video. Look up its settings first, and fill in all words that people will see.",
        input: || {
            let mut fields = vec![
                ("graphic*", text("Its id, such as text.basic")),
                (
                    "start*",
                    number("When it appears, in seconds on the timeline"),
                ),
                (
                    "end",
                    number("When it is gone. Without this it stays as long as is usual for it"),
                ),
            ];
            fields.extend(looks());
            object(&fields)
        },
        run: add_graphic,
        label: "Add a graphic",
    },
    Def {
        name: "change_graphic",
        group: Group::Graphics,
        about: "Changes the settings, place or motion of a graphic on the timeline. Only what you give is changed. Use trim_item and move_item for its time, and write_graphic to change what a script draws.",
        input: || {
            let mut fields = vec![("id*", text("The id of a graphic on the timeline"))];
            fields.extend(looks());
            object(&fields)
        },
        run: change_graphic,
        label: "Change a graphic",
    },
    Def {
        name: "set_keyframes",
        group: Group::Graphics,
        about: "Makes a graphic on the timeline move, turn, grow or fade from one moment to another. Give all keyframes: they replace the ones it had. What you leave out of one is as in the one before, and in the first as the graphic is now. Before the first and after the last it stays where it is. Without any keyframes it stays where it is at its start. How it appears and leaves is not for keyframes: use change_graphic for that.",
        input: || {
            let mut fields = vec![("time*", number("Seconds on the timeline"))];
            fields.extend(looks().into_iter().filter(|(name, _)| SPOT.contains(name)));
            fields.push((
                "easing",
                one_of(
                    "How it speeds up and slows down on its way here. Usually easeInOut",
                    EASINGS,
                ),
            ));
            object(&[
                ("id*", text("The id of a graphic on the timeline")),
                ("keyframes*", list("In order of time", object(&fields))),
            ])
        },
        run: set_keyframes,
        label: "Move a graphic",
    },
    Def {
        name: "write_graphic",
        group: Group::Graphics,
        about: "Has a designer write a new graphic, or change one that was written, when nothing in list_graphics fits. It can draw and animate anything. The designer sees only your description and the rules of the style guides: say what it is for, every word and number to show, the style and the colors. This can take minutes.",
        input: || {
            object(&[
                (
                    "description*",
                    text("What it should be, or what should change"),
                ),
                ("id", text("The id of a written graphic, to change it")),
                (
                    "start",
                    number("For a new one: when it appears, in seconds on the timeline"),
                ),
                (
                    "seconds",
                    number("For a new one: how long it stays. Usually 5"),
                ),
            ])
        },
        run: write_graphic,
        label: "Write a graphic",
    },
    Def {
        name: "read_script",
        group: Group::Graphics,
        about: "Shows the script of a graphic that was written, to change a detail in it.",
        input: || object(&[("id*", text("The id of a written graphic"))]),
        run: read_script,
        label: "Read a script",
    },
    Def {
        name: "patch_script",
        group: Group::Graphics,
        about: "Replaces one piece of the script of a written graphic. It is tried out first, and nothing changes if it does not work. Read the script before you do this.",
        input: || {
            object(&[
                ("id*", text("The id of a written graphic")),
                ("search*", text("Text that is in the script exactly once")),
                ("replace*", text("What to put there instead")),
            ])
        },
        run: patch_script,
        label: "Change a script",
    },
];

/// What keyframes can change.
const SPOT: [&str; 6] = ["x", "y", "width", "height", "rotation", "opacity"];

/// What can be set on any graphic.
fn looks() -> Vec<(&'static str, Value)> {
    vec![
        (
            "settings",
            settings("Its own settings, as in list_graphics"),
        ),
        (
            "x",
            number(
                "The middle of its box, in percent of the frame from the left. 50 is the middle",
            ),
        ),
        ("y", number("The same from the top")),
        ("width", number("Of its box, in percent of the frame")),
        ("height", number("Of its box, in percent of the frame")),
        ("rotation", number("Degrees clockwise")),
        ("opacity", number("From 0 to 1")),
        (
            "enter",
            one_of("How it appears. Left means from the left", MOTIONS),
        ),
        ("enter_seconds", number("How long that takes. Usually 0.5")),
        ("leave", one_of("How it goes away", MOTIONS)),
        ("leave_seconds", number("How long that takes. Usually 0.5")),
    ]
}

#[derive(Deserialize)]
struct Looks {
    #[serde(default)]
    settings: Map<String, Value>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
    rotation: Option<f64>,
    opacity: Option<f64>,
    enter: Option<MotionKind>,
    enter_seconds: Option<f64>,
    leave: Option<MotionKind>,
    leave_seconds: Option<f64>,
}

impl Looks {
    /// Whether it says where a graphic is.
    fn has_spot(&self) -> bool {
        let all = [
            self.x,
            self.y,
            self.width,
            self.height,
            self.rotation,
            self.opacity,
        ];
        all.iter().any(Option::is_some)
    }

    fn place(&self, spot: &mut Spot) {
        let place = &mut spot.placement;
        place.x = self.x.unwrap_or(place.x);
        place.y = self.y.unwrap_or(place.y);
        place.width = self.width.unwrap_or(place.width);
        place.height = self.height.unwrap_or(place.height);
        spot.rotation = self.rotation.unwrap_or(spot.rotation);
        spot.opacity = self.opacity.unwrap_or(spot.opacity);
    }

    /// Changes all except the settings.
    fn apply(&self, overlay: &mut Overlay) {
        let mut spot = overlay.own_spot();
        self.place(&mut spot);
        overlay.set_own_spot(spot);
        let motion = |now: &mut Motion, kind: Option<MotionKind>, seconds: Option<f64>| {
            if let Some(kind) = kind {
                // A motion without any length would not be seen.
                let usual = Motion::FADE.seconds;
                let seconds = if now.seconds > 0.0 {
                    now.seconds
                } else {
                    usual
                };
                *now = Motion { kind, seconds };
            }
            now.seconds = seconds.unwrap_or(now.seconds);
        };
        motion(&mut overlay.enter, self.enter, self.enter_seconds);
        motion(&mut overlay.exit, self.leave, self.leave_seconds);
    }
}

#[derive(Deserialize)]
struct ListGraphics {
    graphic: Option<String>,
}

fn list_graphics(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ListGraphics { graphic } = parse(input)?;
    if let Some(id) = graphic {
        if let Some(saved) = tools.brand_graphic(&id)? {
            let mut text = guides::about(&saved) + "Settings:\n";
            let overlay = &saved.graphic;
            let graphic = graphic_of(&overlay.component, &overlay.properties);
            let graphic = graphic.ok_or("This graphic does not work")?;
            for field in graphic.fields {
                field_in_words(field, overlay.properties.get(field.key), "", &mut text);
            }
            return Ok(text.into());
        }
        let graphic = in_library(&id)?;
        let mut text = format!(
            "{} {:?}: {} It stays {} seconds.\nSettings:\n",
            graphic.id, graphic.name, graphic.about, graphic.seconds
        );
        fields_in_words(graphic.fields, "", &mut text);
        return Ok(text.into());
    }
    let mut text = String::new();
    for category in Category::ALL {
        text += &format!("{}:\n", category.name());
        for graphic in LIBRARY.iter().filter(|g| g.category == category) {
            text += &format!("- {} {:?}: {}\n", graphic.id, graphic.name, graphic.about);
        }
    }
    for style in tools.styles()?.iter().filter(|s| !s.graphics.is_empty()) {
        text += &format!("From the style guide {:?}:\n", style.guide.name);
        text.extend(style.graphics.iter().map(guides::graphic_line));
    }
    Ok(text.into())
}

fn in_library(id: &str) -> Result<&'static Graphic, String> {
    let same = |g: &&Graphic| g.id.eq_ignore_ascii_case(id.trim());
    LIBRARY.iter().find(same).ok_or_else(|| {
        let ids: Vec<&str> = LIBRARY.iter().map(|g| g.id).collect();
        format!("There is no graphic {id}. There are: {}", ids.join(", "))
    })
}

fn fields_in_words(fields: &[Field], indent: &str, text: &mut String) {
    for field in fields {
        field_in_words(field, None, indent, text);
    }
}

/// A setting, with what it is now if it is not as it starts.
fn field_in_words(field: &Field, now: Option<&Value>, indent: &str, text: &mut String) {
    let what = match field.kind {
        Kind::Text(_) => "text".into(),
        Kind::LongText(_) => "text, can have several lines".into(),
        Kind::Color(_) => "a color as in CSS, or a gradient where that makes sense".into(),
        Kind::Number { least, most, .. } => format!("a number from {least} to {most}"),
        Kind::Toggle(_) => "true or false".into(),
        Kind::Choice { options, .. } => {
            let options: Vec<&str> = options.iter().map(|(value, _)| *value).collect();
            format!("one of {}", options.join(", "))
        }
        Kind::Font(_) => "font names as in CSS".into(),
        Kind::Weight(_) => "100 to 900".into(),
        Kind::Shadow(_) => "a shadow as in CSS".into(),
        Kind::Picture => "the id or name of a picture in the project's media".into(),
        Kind::List { .. } => "a list of objects with".into(),
        Kind::Numbers => return,
    };
    *text += &format!("{indent}- {} ({}): {what}", field.key, field.label);
    if let Kind::List { fields, .. } = field.kind {
        if let Some(now) = now {
            *text += &format!(". It is {now}, a list of objects with");
        }
        *text += "\n";
        fields_in_words(fields, &format!("{indent}  "), text);
    } else {
        let start = field.start();
        *text += &format!(". Starts as {}\n", now.unwrap_or(&start));
    }
}

/// Checks settings that a model chose. Pictures are found by their name.
pub fn chosen(
    fields: &[Field],
    given: Map<String, Value>,
    media: &[MediaItem],
) -> Result<Properties, String> {
    let mut chosen = Properties::new();
    for (key, value) in given {
        let Some(field) = fields.iter().find(|f| f.key == key) else {
            let known: Vec<&str> = fields.iter().map(|f| f.key).collect();
            let known = known.join(", ");
            return Err(format!("There is no setting {key}. There are: {known}"));
        };
        let wrong = |what: &str| format!("The setting {key} has to be {what}, not {value}");
        let value = match field.kind {
            Kind::Number { .. } => {
                let number = value.as_f64();
                let number = number.or_else(|| value.as_str()?.trim().parse().ok());
                number.map(Value::from).ok_or_else(|| wrong("a number"))?
            }
            Kind::Toggle(_) => match &value {
                Value::Bool(_) => value,
                Value::String(text) if text == "true" || text == "false" => (text == "true").into(),
                _ => return Err(wrong("true or false")),
            },
            Kind::Choice { options, .. } => {
                let same = |(option, _): &&(&str, &str)| value.as_str() == Some(option);
                let names: Vec<&str> = options.iter().map(|(option, _)| *option).collect();
                let found = options.iter().find(same);
                let found = found.ok_or_else(|| wrong(&format!("one of {}", names.join(", "))))?;
                found.0.into()
            }
            Kind::Picture => {
                let item = find_media(media, value.as_str().unwrap_or_default())?;
                if item.kind != MediaKind::Image {
                    return Err(wrong("a picture"));
                }
                item.file.clone().into()
            }
            Kind::List { fields, .. } => {
                let Value::Array(items) = value else {
                    return Err(wrong("a list"));
                };
                let items = items.into_iter().map(|item| match item {
                    Value::Object(item) => {
                        // Whatever is left out is as in a new item.
                        let mut whole = match Graphic::new_item(fields) {
                            Value::Object(whole) => whole,
                            _ => Map::new(),
                        };
                        whole.extend(chosen_in(fields, item, media)?);
                        Ok(Value::Object(whole))
                    }
                    other => Err(format!("{key} has to be a list of objects, not of {other}")),
                });
                items.collect::<Result<Value, String>>()?
            }
            Kind::Weight(_) if value.is_number() => value.to_string().into(),
            Kind::Numbers => return Err(format!("{key} is made by the app")),
            _ if value.is_string() => value,
            _ if value.is_number() => value.to_string().into(),
            _ => return Err(wrong("text")),
        };
        chosen.insert(key, value);
    }
    Ok(chosen)
}

/// For lists in lists, which closures cannot call by the same name.
fn chosen_in(
    fields: &[Field],
    given: Map<String, Value>,
    media: &[MediaItem],
) -> Result<Properties, String> {
    chosen(fields, given, media)
}

#[derive(Deserialize)]
struct AddGraphic {
    graphic: String,
    start: f64,
    end: Option<f64>,
    #[serde(flatten)]
    looks: Looks,
}

fn add_graphic(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let AddGraphic {
        graphic,
        start,
        end,
        mut looks,
    } = parse(input)?;
    let given = std::mem::take(&mut looks.settings);
    let media = tools.media()?;
    let (mut overlay, chosen) = match tools.brand_graphic(&graphic)? {
        Some(saved) => {
            let overlay = guides::to_use(&saved, start);
            let graphic = graphic_of(&overlay.component, &overlay.properties);
            let graphic = graphic.ok_or("This graphic does not work")?;
            let chosen = chosen(graphic.fields, given, &media)?;
            (overlay, chosen)
        }
        None => {
            let graphic = in_library(&graphic)?;
            if graphic.id == AUDIOGRAM {
                return Err("Use add_audiogram, which listens to the sound".into());
            }
            let chosen = chosen(graphic.fields, given, &media)?;
            (new_overlay(graphic, start), chosen)
        }
    };
    overlay.properties.extend(chosen);
    overlay.end = end.unwrap_or(overlay.end);
    if overlay.end <= start {
        return Err("`end` has to be after `start`".into());
    }
    looks.apply(&mut overlay);
    tools.edit(move |t| {
        t.add_overlay(overlay)?;
        Ok(())
    })
}

/// A graphic as it is when people add it.
pub fn new_overlay(graphic: &Graphic, start: f64) -> Overlay {
    let [x, y, width, height] = graphic.place;
    Overlay {
        component: graphic.id.into(),
        properties: graphic.start(),
        start,
        end: start + graphic.seconds,
        placement: Placement {
            x,
            y,
            width,
            height,
        },
        enter: Motion::FADE,
        exit: Motion::FADE,
        ..Overlay::default()
    }
}

/// Puts a picture from the media on the timeline, as large as fits.
pub fn add_picture(
    timeline: &mut Timeline,
    file: &str,
    shape: Option<(u32, u32)>,
    start: f64,
) -> Result<(), Refused> {
    let image = ave_graphics::find("image.basic").expect("it is in the library");
    let mut overlay = new_overlay(image, start);
    overlay.properties.insert("src".into(), file.into());
    if let Some((width, height)) = shape {
        // The box gets the shape of the picture, so that it is easy to place.
        let frame = f64::from(timeline.width) / f64::from(timeline.height);
        let shape = f64::from(width.max(1)) / f64::from(height.max(1)) / frame;
        let size = overlay.placement.width.max(overlay.placement.height);
        overlay.placement.width = size * shape.min(1.0);
        overlay.placement.height = size / shape.max(1.0);
    }
    timeline.add_overlay(overlay)?;
    Ok(())
}

#[derive(Deserialize)]
struct ChangeGraphic {
    id: String,
    #[serde(flatten)]
    looks: Looks,
}

fn change_graphic(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ChangeGraphic { id, mut looks } = parse(input)?;
    let media = tools.media()?;
    let given = std::mem::take(&mut looks.settings);
    let output = tools.edit(move |t| {
        let id = find_graphic(t, &id)?;
        let overlay = t.overlay(&id).expect("just found");
        let graphic = graphic_of(&overlay.component, &overlay.properties);
        let graphic = graphic.ok_or_else(|| Refused("This graphic does not work".into()))?;
        let chosen = chosen(graphic.fields, given, &media)?;
        if looks.has_spot() && !overlay.keyframes.is_empty() {
            return Err(Refused(
                "This graphic has keyframes, which say where it is. Use set_keyframes".into(),
            ));
        }
        t.change_overlay(&id, |overlay| {
            overlay.properties.extend(chosen);
            looks.apply(overlay);
        })?;
        Ok(())
    })?;
    Ok(output)
}

#[derive(Deserialize)]
struct SetKeyframes {
    id: String,
    keyframes: Vec<KeyframeWish>,
}

#[derive(Deserialize)]
struct KeyframeWish {
    time: f64,
    easing: Option<Easing>,
    #[serde(flatten)]
    looks: Looks,
}

fn set_keyframes(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let SetKeyframes { id, mut keyframes } = parse(input)?;
    keyframes.sort_by(|a, b| a.time.total_cmp(&b.time));
    tools.edit(move |t| {
        let id = find_graphic(t, &id)?;
        let (start, end) = t.span_of(&id).expect("just found");
        t.remove_keyframes(&id, start)?;
        let mut spot = t.overlay(&id).expect("just found").own_spot();
        for (i, wish) in keyframes.iter().enumerate() {
            let time = wish.time;
            if time < start || time > end {
                return Err(Refused(format!(
                    "The graphic is there from {} to {}, so it can have no keyframe at {}",
                    num(start),
                    num(end),
                    num(time)
                )));
            }
            if t.keyframe_at(&id, time).is_some() {
                return Err(Refused(format!("Two keyframes are at {}", num(time))));
            }
            wish.looks.place(&mut spot);
            let there = t.set_keyframe(&id, time, wish.easing, |s| *s = spot)?;
            debug_assert_eq!(there, i);
        }
        Ok(())
    })
}

/// The pixels of the frame that something covers.
pub fn size_in(timeline: &Timeline, place: &Placement) -> (f32, f32) {
    let part = |side: u32, percent: f64| (f64::from(side) * percent / 100.0).max(1.0) as f32;
    (
        part(timeline.width, place.width),
        part(timeline.height, place.height),
    )
}

/// The new properties of a written graphic, with what people changed while
/// they were written.
pub fn merge(mut new: Properties, before: Option<&Properties>, now: &Properties) -> Properties {
    let Some(before) = before else { return new };
    let is_theirs = |key: &str| key == NAME || !key.starts_with('$');
    for (key, value) in now.iter().filter(|(key, _)| is_theirs(key)) {
        if before.get(key) != Some(value) && new.contains_key(key) {
            new.insert(key.clone(), value.clone());
        }
    }
    new
}

#[derive(Deserialize)]
struct WriteGraphic {
    description: String,
    id: Option<String>,
    start: Option<f64>,
    seconds: Option<f64>,
}

fn write_graphic(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: WriteGraphic = parse(input)?;
    let now = tools.timeline()?;
    let current = wish.id.map(|id| written(&now, &id)).transpose()?;
    let seconds = match &current {
        Some(overlay) => overlay.whole(),
        None => wish.seconds.unwrap_or(5.0).clamp(0.5, 600.0),
    };
    let place = current
        .as_ref()
        .map_or(Placement::FULL, |o| o.first_spot().placement);
    let job = Job {
        request: wish.description,
        current: current.as_ref().map(|o| o.properties.clone()),
        seconds,
        size: size_in(&now, &place),
        style: rules_in_words(&tools.styles()?),
    };
    let reviewer = tools.reviewer.as_ref();
    let written = write(&job, &tools.writer, reviewer, cancel, &mut |_| {});
    let properties = written.map_err(|e| e.to_string())?;
    let before = job.current;
    let start = wish.start.unwrap_or(0.0);
    tools.edit(move |t| {
        match current {
            Some(overlay) => t.change_overlay(&overlay.id, |o| {
                o.properties = merge(properties, before.as_ref(), &o.properties);
            })?,
            None => {
                t.add_overlay(Overlay {
                    component: SCRIPT.into(),
                    properties,
                    start,
                    end: start + seconds,
                    // It comes in and leaves by itself.
                    ..Overlay::default()
                })?;
            }
        }
        Ok(())
    })
}

/// A graphic that a script draws.
fn written(timeline: &Timeline, id: &str) -> Result<Overlay, String> {
    let id = find_graphic(timeline, id).map_err(|e| e.0)?;
    let overlay = timeline.overlay(&id).expect("just found");
    if overlay.component != SCRIPT {
        return Err(
            "This graphic is from the library, so it has no script. Use change_graphic".into(),
        );
    }
    Ok(overlay.clone())
}

#[derive(Deserialize)]
struct Script {
    id: String,
    #[serde(default)]
    search: String,
    #[serde(default)]
    replace: String,
}

fn source_of(overlay: &Overlay) -> &str {
    let source = overlay.properties.get(SOURCE).and_then(Value::as_str);
    source.unwrap_or_default()
}

fn read_script(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Script { id, .. } = parse(input)?;
    let overlay = written(&tools.timeline()?, &id)?;
    Ok(source_of(&overlay).to_string().into())
}

fn patch_script(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Script {
        id,
        search,
        replace,
    } = parse(input)?;
    let now = tools.timeline()?;
    let overlay = written(&now, &id)?;
    let source = source_of(&overlay);
    let count = source.matches(&search).count();
    if search.is_empty() || count != 1 {
        return Err(format!(
            "`search` has to be in the script once, but is there {count} times"
        ));
    }
    let changed = source.replacen(&search, &replace, 1);
    let size = size_in(&now, &overlay.first_spot().placement);
    let seconds = overlay.whole();
    script::check(&changed, &overlay.properties, seconds, size)
        .map_err(|e| format!("It does not work like that, so nothing changed. {e}"))?;
    let before = source.to_string();
    tools.edit(move |t| {
        let now = t.overlay(&overlay.id).map(source_of);
        if now != Some(before.as_str()) {
            return Err(Refused(
                "The script was changed in the meantime. Read it again".into(),
            ));
        }
        t.change_overlay(&overlay.id, |o| {
            o.properties.insert(SOURCE.into(), changed.into());
        })?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn map(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn settings_of_graphics_are_checked() {
        let checklist = ave_graphics::find("list.checklist").unwrap();
        let mut words = String::new();
        fields_in_words(checklist.fields, "", &mut words);
        assert!(words.contains("a list of objects with\n  - "), "{words}");
        let text = ave_graphics::find("text.basic").unwrap();
        let key = |is: fn(&Kind) -> bool| text.fields.iter().find(|f| is(&f.kind)).unwrap().key;
        let number = key(|k| matches!(k, Kind::Number { .. }));
        let weight = key(|k| matches!(k, Kind::Weight(_)));
        let good = chosen(text.fields, map(json!({number: "12", weight: 700})), &[]);
        assert_eq!(good, Ok(map(json!({number: 12.0, weight: "700"}))));
        let unknown = chosen(text.fields, map(json!({"colour": "red"})), &[]).unwrap_err();
        assert!(unknown.contains("There are: "), "{unknown}");
        assert!(chosen(text.fields, map(json!({number: "big"})), &[]).is_err());
    }

    #[test]
    fn what_people_change_meanwhile_is_kept() {
        let before = map(json!({"$script": "a", "title": "One", "color": "red", "size": 1}));
        let now = map(json!({"$script": "a", "title": "Two", "color": "red", "size": 2}));
        let new = map(json!({"$script": "b", "title": "One", "color": "blue"}));
        let merged = map(json!({"$script": "b", "title": "Two", "color": "blue"}));
        assert_eq!(merge(new, Some(&before), &now), merged);
    }
}

//! Making and changing pictures with Google's models.

use ave_ai::{Cancel, Keys, Output};
use ave_connect::{Given, PAINTING_MODEL, Painter, Painting as Order, SHAPES, SIZES, Takes};
use ave_core::edit::Edge;
use ave_core::model::Id;
use ave_store::{MediaItem, Origin};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tempfile::TempDir;

use crate::describe::media_line;
use crate::input::{list, object, one_of, parse, switch, text};
use crate::making::{add, first_words};
use crate::sources::Source;
use crate::{Def, Group, Toolbox};

type Done = Result<Output, String>;

/// The setting about this, and the name of the key of Google.
pub const PAINTING: &str = "painting";
pub(crate) const TOOL: &str = "make_picture";
const USUAL_SIZE: &str = "2K";
/// The models take no more than this.
const MOST_PICTURES: usize = 14;

const PICTURES: &str = "The id or name of a picture, video or clip. Add @3.5 for one moment: with files these are seconds in the file, with clips seconds on the timeline";

pub const TOOLS: &[Def] = &[Def {
    name: TOOL,
    group: Group::Generating,
    about: "Makes a new picture with Nano Banana, or changes pictures: give one to change it, or several to put things from them together. It is good at following exact instructions, at writing in pictures, and at keeping a face or a product the same. It needs a key of Google, which people enter, and every picture costs them a little. The result is in the media, not on the timeline yet.",
    input: || {
        object(&[
            (
                "prompt*",
                text(
                    "What to make, in whole sentences: what is seen, how it is framed, the light and the style, and words that are written in it in quotation marks. To change a picture, say what changes and what stays as it is",
                ),
            ),
            (
                "pictures",
                list(
                    "Pictures to change or to take things from, up to 14. The prompt can call them the first picture, the second picture and so on",
                    text(PICTURES),
                ),
            ),
            (
                "shape",
                one_of(
                    "Width to height. Usually like the first picture, or else like the video",
                    &SHAPES,
                ),
            ),
            ("size", one_of("How large it is. Usually 2K", &SIZES)),
            (
                "transparent",
                switch(
                    "Whether there is nothing behind what is seen, such as for a logo or a sticker",
                ),
            ),
            (
                "name",
                text("What to call the file. Usually the start of the prompt"),
            ),
        ])
    },
    run: make_picture,
    label: "Make a picture",
}];

/// What people chose about this.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Painting {
    pub has_key: bool,
    /// Nothing for the usual one.
    pub model: String,
    /// Where Google is, for tests.
    pub address: Option<String>,
}

impl Painting {
    /// Nothing without a key.
    pub(crate) fn painter(&self, keys: &dyn Keys) -> Result<Option<Painter>, String> {
        if !self.has_key {
            return Ok(None);
        }
        let key = keys.get(PAINTING)?;
        let model = match self.model.trim() {
            "" => PAINTING_MODEL,
            model => model,
        };
        Ok((!key.is_empty()).then(|| Painter {
            key,
            model: model.into(),
            address: self.address.clone(),
        }))
    }
}

#[derive(Debug, Clone, Deserialize)]
struct Wish {
    prompt: String,
    #[serde(default)]
    pictures: Vec<String>,
    shape: Option<String>,
    size: Option<String>,
    #[serde(default)]
    transparent: bool,
    name: Option<String>,
}

fn make_picture(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let item = make(tools, parse(input)?, cancel)?;
    Ok(format!("Made:\n{}", media_line(&item)).into())
}

/// Makes a picture again, except for what is changed.
pub(crate) fn again(
    tools: &Toolbox,
    item: &MediaItem,
    changes: Given,
    cancel: &Cancel,
) -> Result<MediaItem, String> {
    let mut wish = item.origin.settings.clone();
    wish.insert("prompt".into(), json!(item.origin.prompt));
    wish.insert("name".into(), json!(item.details.name));
    for (name, value) in changes {
        if !["prompt", "pictures", "shape", "size", "transparent"].contains(&name.as_str()) {
            return Err(format!(
                "There is no input {name}. There are: prompt, pictures, shape, size, transparent"
            ));
        }
        match value {
            Value::Null => _ = wish.remove(&name),
            value => _ = wish.insert(name, value),
        }
    }
    make(tools, parse(Value::Object(wish))?, cancel)
}

fn make(tools: &Toolbox, wish: Wish, cancel: &Cancel) -> Result<MediaItem, String> {
    if wish.prompt.trim().is_empty() {
        return Err("Say what the picture shows".into());
    }
    for (given, known) in [(&wish.shape, &SHAPES[..]), (&wish.size, &SIZES[..])] {
        if let Some(given) = given
            && !known.contains(&given.as_str())
        {
            return Err(format!(
                "There is no {given}. There are: {}",
                known.join(", ")
            ));
        }
    }
    if wish.pictures.len() > MOST_PICTURES {
        return Err(format!("It takes at most {MOST_PICTURES} pictures"));
    }
    let chosen: Painting = tools.library(|l| Ok(l.setting(PAINTING)?.unwrap_or_default()))?;
    let painter = chosen.painter(&*tools.keys)?;
    let painter = painter.ok_or("This needs an API key of Google. People can enter one under \"Pictures by Google...\" in the app menu. Until then, use a workflow that makes pictures, if there is one")?;

    let (media, timeline) = (tools.media()?, tools.timeline()?);
    let sources = wish.pictures.iter();
    let sources = sources.map(|p| Source::find(p, Takes::Picture, Edge::End, &media, &timeline));
    let sources: Vec<Source> = sources.collect::<Result<_, _>>()?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let folder = tools.media_folder()?;
    let files = sources.iter();
    let files = files.map(|s| s.file(Takes::Picture, &folder, None, temporary.path(), cancel));
    let files: Vec<_> = files.collect::<Result<_, _>>()?;
    let (width, height) = (timeline.width, timeline.height);
    let shape = wish.shape.as_deref();
    let shape = shape.or_else(|| files.is_empty().then(|| nearest(width, height)));
    // The first of these models has only one size.
    let has_sizes = !painter.model.starts_with("gemini-2.5");
    let size = wish.size.as_deref().unwrap_or(USUAL_SIZE);
    let order = Order {
        prompt: wish.prompt.trim(),
        pictures: files.iter().map(|f| f.as_path()).collect(),
        shape,
        size: has_sizes.then_some(size),
        is_transparent: wish.transparent,
    };
    let painted = painter.paint(&order, cancel)?;
    let file = temporary.path().join(format!("new.{}", painted.extension));
    std::fs::write(&file, &painted.file).map_err(|e| e.to_string())?;

    let mut ids: Vec<Id> = sources.iter().map(|s| s.item.id.clone()).collect();
    ids.sort();
    ids.dedup();
    let mut settings = Map::new();
    let written: Vec<String> = sources.iter().map(Source::written).collect();
    settings.insert("model".into(), json!(painter.model));
    for (name, value) in [
        ("pictures", (!written.is_empty()).then(|| json!(written))),
        ("shape", shape.map(|s| json!(s))),
        ("size", wish.size.as_ref().map(|s| json!(s))),
        ("transparent", wish.transparent.then(|| json!(true))),
    ] {
        if let Some(value) = value {
            settings.insert(name.into(), value);
        }
    }
    let origin = Origin {
        tool: TOOL.into(),
        prompt: Some(wish.prompt.trim().into()),
        settings,
        sources: ids,
        source_clip: sources.iter().find_map(|s| s.clip.clone()),
        ..Origin::default()
    };
    let name = wish.name.filter(|n| !n.trim().is_empty());
    let name = name.unwrap_or_else(|| first_words(&wish.prompt));
    let name = if name.is_empty() { "Picture" } else { &name };
    let items = add(
        &*tools.host,
        &tools.project,
        &[file],
        name.trim(),
        &origin,
        None,
    )?;
    items.into_iter().next().ok_or("Nothing was added".into())
}

/// The shape that is most like a video of this size.
fn nearest(width: u32, height: u32) -> &'static str {
    let wide = (f64::from(width.max(1)) / f64::from(height.max(1))).ln();
    let off = |shape: &&&str| {
        let (w, h) = shape.split_once(':').unwrap_or(("1", "1"));
        let part = |text: &str| text.parse::<f64>().unwrap_or(1.0);
        ((part(w) / part(h)).ln() - wide).abs()
    };
    let nearest = SHAPES.iter().min_by(|a, b| off(a).total_cmp(&off(b)));
    nearest.copied().unwrap_or(SHAPES[0])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pictures_fit_the_video() {
        for (size, shape) in [
            ((1920, 1080), "16:9"),
            ((1080, 1920), "9:16"),
            ((1080, 1080), "1:1"),
            ((1080, 1350), "4:5"),
            ((2560, 1080), "21:9"),
            ((0, 0), "1:1"),
        ] {
            assert_eq!(nearest(size.0, size.1), shape);
        }
    }
}

//! The project's files.

use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_store::{MediaDetails, MediaItem, MediaKind, NewMedia, Origin};
use serde::Deserialize;
use serde_json::Value;

use crate::bring::bring_in;
use crate::describe::media_line;
use crate::generate::saved;
use crate::input::{list, object, one_of, parse, switch, text};
use crate::making::unused_name;
use crate::meaning::files_about;
use crate::{Def, Group, Host, Toolbox, find_media, library};

type Done = Result<Output, String>;

/// Files that are close in meaning. Those further down rarely fit.
const MOST_CLOSE: usize = 10;

pub const TOOLS: &[Def] = &[
    Def {
        name: "list_media",
        group: Group::Editing,
        about: "Shows the project's media files, the newest first, whether they are on the timeline or not.",
        input: || {
            object(&[
                (
                    "search",
                    text("Only files with these words in their name, description or tags"),
                ),
                (
                    "about",
                    text(
                        "What you look for, in your own words. Shows the files that are closest to it in meaning by their description, the prompt that made them, their transcript and their scenes. The closest come first, also if nothing really fits. It uses a service that may cost a little",
                    ),
                ),
                (
                    "kind",
                    one_of("Only this kind", &["video", "sound", "picture"]),
                ),
            ])
        },
        run: list_media,
        label: "Read the media list",
    },
    Def {
        name: "change_media",
        group: Group::Editing,
        about: "Changes what is written down about a media file, so that it can be found again. Only what you give is changed.",
        input: || {
            object(&[
                ("media*", text("The id or name of a file")),
                ("name", text("What people see")),
                ("description", text("What is in it")),
                ("tags", list("Replaces all tags", text("A tag"))),
                ("favorite", switch("Whether it is a favorite")),
            ])
        },
        run: change_media,
        label: "Describe a file",
    },
    Def {
        name: "import_file",
        group: Group::Editing,
        about: "Copies a video, sound or picture from this computer into the media.",
        input: || {
            object(&[
                ("path*", text("The whole path of the file")),
                (
                    "name",
                    text("What to call it. Usually the name of the file"),
                ),
            ])
        },
        run: import_file,
        label: "Import a file",
    },
];

#[derive(Deserialize)]
struct ImportFile {
    path: String,
    name: Option<String>,
}

fn import_file(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ImportFile { path, name } = parse(input)?;
    let path = Path::new(path.trim());
    if !path.is_absolute() {
        return Err("The path has to start with /".into());
    }
    if !path.is_file() {
        return Err(format!("There is no file {}", path.display()));
    }
    let own = path.file_stem().unwrap_or_default().to_string_lossy();
    let origin = Origin {
        tool: "import_file".into(),
        ..Origin::default()
    };
    saved(tools, path, name.as_deref().unwrap_or(&own), &origin)
}

/// Adds a picture that came with a message to the media, unless the project has
/// it already. Returns a line about the file, for the AI.
pub fn keep_picture(host: &dyn Host, project: &str, path: &Path) -> Result<String, String> {
    let importer = library(host, |l| Ok(l.importer()))?;
    let (incoming, kind, size) = bring_in(&importer, path)?;
    let name = path.file_stem().unwrap_or_default().to_string_lossy();
    let (project, name) = (project.to_string(), name.into_owned());
    let item = library(host, move |l| {
        let known = l.media(&project)?;
        if let Some(item) = known.iter().find(|item| incoming.is_file_of(item)) {
            return Ok(item.clone());
        }
        let media = NewMedia {
            kind,
            details: MediaDetails {
                name: unused_name(&name, &known),
                ..MediaDetails::default()
            },
            size,
            origin: Origin {
                tool: "upload".into(),
                ..Origin::default()
            },
            workflow: None,
        };
        l.add_media(&project, incoming, &media)
    })?;
    Ok(media_line(&item))
}

#[derive(Deserialize)]
struct ListMedia {
    #[serde(default)]
    search: String,
    about: Option<String>,
    kind: Option<String>,
}

fn list_media(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let ListMedia {
        search,
        about,
        kind,
    } = parse(input)?;
    let media = tools.media()?;
    let kind = kind.map(|kind| match kind.as_str() {
        "video" => MediaKind::Video,
        "sound" => MediaKind::Audio,
        _ => MediaKind::Image,
    });
    let found = media
        .iter()
        .filter(|m| m.matches(&search) && kind.is_none_or(|k| m.kind == k));
    let mut found: Vec<MediaItem> = found.cloned().collect();
    let about = about.as_deref().map_or("", str::trim);
    if !about.is_empty() {
        let best = files_about(&*tools.host, &*tools.keys, about, &found, cancel)?;
        let best = best.into_iter().take(MOST_CLOSE);
        found = best.map(|i| found[i].clone()).collect();
    }
    let lines: Vec<String> = found.iter().map(media_line).collect();
    Ok(match (lines.is_empty(), media.is_empty()) {
        (true, true) => "There are no files yet. People can drop files in the window to add them.",
        (true, false) => "No file fits.",
        (false, _) => return Ok(lines.join("\n").into()),
    }
    .to_string()
    .into())
}

#[derive(Deserialize)]
struct ChangeMedia {
    media: String,
    name: Option<String>,
    description: Option<String>,
    tags: Option<Vec<String>>,
    favorite: Option<bool>,
}

fn change_media(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: ChangeMedia = parse(input)?;
    let media = tools.media()?;
    let item = find_media(&media, &wish.media)?;
    let mut details = item.details.clone();
    details.name = wish.name.unwrap_or(details.name);
    details.description = wish.description.unwrap_or(details.description);
    details.tags = wish.tags.unwrap_or(details.tags);
    details.favorite = wish.favorite.unwrap_or(details.favorite);
    let (project, id) = (tools.project.clone(), item.id.clone());
    let changed = tools.library(move |l| {
        l.update_media(&project, &id, &details)?;
        l.media_item(&project, &id)
    })?;
    Ok(media_line(&changed).into())
}

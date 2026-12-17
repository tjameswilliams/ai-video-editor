//! Style guides: what projects follow, and how models change them.

use ave_ai::{Cancel, Output};
use ave_core::model::Overlay;
use ave_store::{BrandFile, BrandGraphic, Guide, Library, MediaKind};
use serde::Deserialize;
use serde_json::Value;

use crate::describe::{media_line, num, short};
use crate::input::{object, one_of, parse, switch, text};
use crate::{Def, Group, Toolbox, audiograms, find, find_graphic, find_media, track_of};

type Done = Result<Output, String>;

/// What a picture of a brand can be for, with the words for people.
pub const ROLES: [(&str, &str); 7] = [
    ("primary-logo", "Main logo"),
    ("secondary-logo", "Second logo"),
    ("wordmark", "Wordmark"),
    ("icon", "Icon"),
    ("accent-image", "Decoration"),
    ("color-swatch", "Colors"),
    ("reference", "Example"),
];

/// What the ids of graphics in style guides start with.
const STYLE: &str = "style.";

pub const TOOLS: &[Def] = &[
    Def {
        name: "read_style_guide",
        group: Group::Guides,
        about: "Shows a style guide: its rules, files and graphics. Without a name it lists all that there are, and which ones this project follows.",
        input: || object(&[("guide", text(GUIDE))]),
        run: read_style_guide,
        label: "Read the style guides",
    },
    Def {
        name: "follow_style_guide",
        group: Group::Guides,
        about: "Has this project follow a style guide, or no longer follow it.",
        input: || {
            object(&[
                ("guide*", text(GUIDE)),
                ("follow*", switch("Whether the project follows it")),
            ])
        },
        run: follow_style_guide,
        label: "Choose a style guide",
    },
    Def {
        name: "write_style_guide",
        group: Group::Guides,
        about: "Makes a new style guide, or replaces parts of one. People cannot undo this. For small changes to the rules, use patch_style_guide.",
        input: || {
            object(&[
                (
                    "guide",
                    text("The id or name of the one to change. Without it, a new one is made"),
                ),
                ("name", text("What to call it, usually the brand")),
                ("description", text("One line on what it is for")),
                (
                    "rules",
                    text(
                        "All of its rules, in Markdown: the voice, colors with their codes, fonts, how to use the logo, how things move, and what never to do",
                    ),
                ),
            ])
        },
        run: write_style_guide,
        label: "Write a style guide",
    },
    Def {
        name: "patch_style_guide",
        group: Group::Guides,
        about: "Replaces one piece of the rules of a style guide. Read them before you do this. People cannot undo it.",
        input: || {
            object(&[
                ("guide*", text(GUIDE)),
                ("search*", text("Text that is in the rules exactly once")),
                ("replace*", text("What to put there instead")),
            ])
        },
        run: patch_style_guide,
        label: "Change a style guide",
    },
    Def {
        name: "use_brand_file",
        group: Group::Guides,
        about: "Puts a picture of a style guide, such as the logo, in the media of this project. Then other tools can use it like any other picture.",
        input: || object(&[("file*", text("The id or name of a file in a style guide"))]),
        run: use_brand_file,
        label: "Take a file from a style guide",
    },
    Def {
        name: "add_brand_file",
        group: Group::Guides,
        about: "Keeps a picture from the media of this project in a style guide.",
        input: || {
            object(&[
                ("guide*", text(GUIDE)),
                ("media*", text("The id or name of a picture")),
                ("role*", role()),
                ("label", text(LABEL)),
            ])
        },
        run: add_brand_file,
        label: "Add a file to a style guide",
    },
    Def {
        name: "change_brand_file",
        group: Group::Guides,
        about: "Changes what a file in a style guide is for.",
        input: || {
            object(&[
                ("file*", text("The id or name of a file in a style guide")),
                ("role", role()),
                ("label", text(LABEL)),
            ])
        },
        run: change_brand_file,
        label: "Describe a file of a style guide",
    },
    Def {
        name: "save_brand_graphic",
        group: Group::Guides,
        about: "Keeps a graphic from the timeline in a style guide, to use it again with add_graphic. It takes the place of one with the same name. To make a new one, put it on the timeline first and look at it.",
        input: || {
            object(&[
                ("guide*", text(GUIDE)),
                ("id*", text("The id of a graphic on the timeline")),
                ("name*", text("What to call it")),
                ("description", text("One line on when to use it")),
            ])
        },
        run: save_brand_graphic,
        label: "Keep a graphic in a style guide",
    },
    Def {
        name: "remove_brand_graphic",
        group: Group::Guides,
        about: "Takes a graphic out of a style guide. Where it is on a timeline, it stays. People cannot undo this.",
        input: || object(&[("graphic*", text("Its id, such as style.3fa85f64"))]),
        run: remove_brand_graphic,
        label: "Remove a graphic from a style guide",
    },
];

pub(crate) const GUIDE: &str = "The id or name of a style guide";
pub(crate) const LABEL: &str = "More about it, such as: for dark backgrounds";

pub(crate) fn role() -> Value {
    one_of("What it is for", &ROLES.map(|(role, _)| role))
}

/// A style guide with all that is in it.
pub struct Style {
    pub guide: Guide,
    pub files: Vec<BrandFile>,
    pub graphics: Vec<BrandGraphic>,
}

impl Style {
    pub fn read(library: &Library, guide: Guide) -> ave_store::Result<Self> {
        Ok(Self {
            files: library.brand_files(&guide.id)?,
            graphics: library.brand_graphics(&guide.id)?,
            guide,
        })
    }

    /// The ones that a project follows.
    pub fn of_project(library: &Library, project: &str) -> ave_store::Result<Vec<Self>> {
        let guides = library.project_guides(project)?.into_iter();
        guides.map(|g| Self::read(library, g)).collect()
    }

    /// The rules, between marks so that their headings do not mix with others.
    fn rules(&self) -> String {
        let Guide {
            id,
            name,
            description,
            text,
            ..
        } = &self.guide;
        let mut words = format!("<style_guide id=\"{}\" name={name:?}>\n", short(id));
        for part in [description, text] {
            if !part.trim().is_empty() {
                words += part.trim();
                words += "\n\n";
            }
        }
        words.truncate(words.trim_end().len());
        words + "\n</style_guide>\n"
    }

    /// All of it, for a model with tools.
    fn in_words(&self) -> String {
        let mut words = self.rules();
        if !self.files.is_empty() {
            words += &format!("Files of {:?}:\n", self.guide.name);
            words.extend(self.files.iter().map(file_line));
        }
        if !self.graphics.is_empty() {
            words += &format!("Graphics of {:?}:\n", self.guide.name);
            words.extend(self.graphics.iter().map(graphic_line));
        }
        words
    }
}

pub(crate) fn file_line(file: &BrandFile) -> String {
    let mut line = format!("- {} {:?}, {}", short(&file.id), file.name, file.role);
    if !file.label.is_empty() {
        line += &format!(", {}", file.label);
    }
    if let Some((width, height)) = file.size {
        line += &format!(", {width} x {height}");
    }
    line + "\n"
}

pub fn graphic_line(saved: &BrandGraphic) -> String {
    let mut line = format!("- {STYLE}{} {:?}", short(&saved.id), saved.name);
    if !saved.description.is_empty() {
        line += &format!(": {}", saved.description);
    }
    line + "\n"
}

/// What a model in the chat of a project has to know about the style guides it
/// follows. Empty if there are none.
pub fn styles_in_words(styles: &[Style]) -> String {
    if styles.is_empty() {
        return String::new();
    }
    let mut words = String::from(
        "\n# The style guides of this project\n\nPeople chose these. Follow them in everything you make, write and choose, unless people ask for something else.\n\n",
    );
    words.extend(styles.iter().map(Style::in_words));
    words
}

/// What a model that only designs one graphic has to know about them.
pub fn rules_in_words(styles: &[Style]) -> String {
    styles.iter().map(Style::rules).collect()
}

/// A graphic as it is kept in a guide.
pub fn to_keep(graphic: &Overlay) -> Result<Overlay, String> {
    if track_of(graphic).is_some() {
        return Err("Captions belong to what is said in one project".into());
    }
    let mut kept = Overlay {
        id: String::new(),
        start: 0.0,
        end: graphic.end - graphic.start,
        ..graphic.clone()
    };
    audiograms::forget(&mut kept);
    Ok(kept)
}

/// A graphic from a guide, as it is put on a timeline.
pub fn to_use(saved: &BrandGraphic, start: f64) -> Overlay {
    Overlay {
        start,
        end: start + saved.graphic.end,
        ..saved.graphic.clone()
    }
}

impl Toolbox {
    /// What the project follows.
    pub(crate) fn styles(&self) -> Result<Vec<Style>, String> {
        let project = self.project.clone();
        self.library(move |l| Style::of_project(l, &project))
    }

    pub(crate) fn guide(&self, given: &str) -> Result<Guide, String> {
        let all = self.library(|l| l.guides())?;
        let same = |g: &&Guide| g.name.eq_ignore_ascii_case(given.trim());
        let mut named = all.iter().filter(same);
        if let (Some(guide), None) = (named.next(), named.next()) {
            return Ok(guide.clone());
        }
        let id = find("style guide", given, all.iter().map(|g| &g.id));
        let id = id.map_err(|e| e.0.replace("get_timeline", "read_style_guide"))?;
        Ok(all.into_iter().find(|g| g.id == id).expect("just found"))
    }

    /// Every guide, those that the project follows first.
    fn all_styles(&self) -> Result<Vec<Style>, String> {
        let project = self.project.clone();
        self.library(move |l| {
            let mut all = Style::of_project(l, &project)?;
            for guide in l.guides()? {
                if all.iter().all(|s| s.guide.id != guide.id) {
                    all.push(Style::read(l, guide)?);
                }
            }
            Ok(all)
        })
    }

    /// A file of a guide. A name means that of the first guide that has it.
    pub(crate) fn brand_file(&self, given: &str) -> Result<BrandFile, String> {
        let styles = self.all_styles()?;
        let same = |f: &&BrandFile| f.name.eq_ignore_ascii_case(given.trim());
        for style in &styles {
            let mut named = style.files.iter().filter(same);
            if let (Some(file), None) = (named.next(), named.next()) {
                return Ok(file.clone());
            }
        }
        let mut files = styles.into_iter().flat_map(|s| s.files);
        let ids: Vec<BrandFile> = files.by_ref().collect();
        let id = find("file", given, ids.iter().map(|f| &f.id));
        let id = id.map_err(|e| e.0.replace("get_timeline", "read_style_guide"))?;
        Ok(ids.into_iter().find(|f| f.id == id).expect("just found"))
    }

    /// The graphic of a guide that an id stands for. Nothing if the id is not
    /// about guides.
    pub(crate) fn brand_graphic(&self, given: &str) -> Result<Option<BrandGraphic>, String> {
        let Some(given) = given.trim().strip_prefix(STYLE) else {
            return Ok(None);
        };
        let all: Vec<BrandGraphic> = self
            .all_styles()?
            .into_iter()
            .flat_map(|s| s.graphics)
            .collect();
        let id = find(
            "graphic in the style guides",
            given,
            all.iter().map(|g| &g.id),
        );
        let id = id.map_err(|e| e.0.replace("get_timeline", "list_graphics"))?;
        Ok(all.into_iter().find(|g| g.id == id))
    }
}

#[derive(Deserialize)]
struct Read {
    guide: Option<String>,
}

fn read_style_guide(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Read { guide } = parse(input)?;
    if let Some(guide) = guide.filter(|g| !g.trim().is_empty()) {
        let guide = tools.guide(&guide)?;
        let style = tools.library(move |l| Style::read(l, guide))?;
        return Ok(style.in_words().into());
    }
    let project = tools.project.clone();
    let (all, followed) = tools.library(move |l| Ok((l.guides()?, l.project_guides(&project)?)))?;
    if all.is_empty() {
        return Ok("There are no style guides yet.".to_string().into());
    }
    let lines = all.iter().map(|guide| {
        let mut line = format!("- {} {:?}", short(&guide.id), guide.name);
        if !guide.description.is_empty() {
            line += &format!(": {}", guide.description);
        }
        if followed.iter().any(|f| f.id == guide.id) {
            line += " (this project follows it)";
        }
        line + "\n"
    });
    Ok(lines.collect::<String>().into())
}

#[derive(Deserialize)]
struct Follow {
    guide: String,
    follow: bool,
}

fn follow_style_guide(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Follow { guide, follow } = parse(input)?;
    let guide = tools.guide(&guide)?;
    let (project, id, name) = (tools.project.clone(), guide.id.clone(), guide.name.clone());
    let style = tools.library(move |l| {
        l.follow_guide(&project, &id, follow)?;
        Style::read(l, guide)
    })?;
    Ok(match follow {
        true => format!(
            "The project follows {name:?} from now on:\n{}",
            style.in_words()
        ),
        false => format!("The project no longer follows {name:?}."),
    }
    .into())
}

#[derive(Deserialize)]
struct Write {
    guide: Option<String>,
    name: Option<String>,
    description: Option<String>,
    rules: Option<String>,
}

fn write_style_guide(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Write = parse(input)?;
    let guide = wish.guide.filter(|g| !g.trim().is_empty());
    let (mut guide, is_new) = match guide {
        Some(guide) => (tools.guide(&guide)?, false),
        None => {
            let name = wish.name.clone().unwrap_or_default();
            let same = |g: &Guide| g.name.eq_ignore_ascii_case(name.trim());
            if tools.library(|l| l.guides())?.iter().any(same) {
                return Err(format!(
                    "There is a style guide {name:?} already. Give it as `guide` to change it"
                ));
            }
            let guide = tools.library(move |l| {
                let id = l.create_guide(&name)?;
                l.guide(&id)
            })?;
            (guide, true)
        }
    };
    guide.name = wish.name.unwrap_or(guide.name);
    guide.description = wish.description.unwrap_or(guide.description);
    guide.text = wish.rules.unwrap_or(guide.text);
    let (id, name) = (short(&guide.id).to_string(), guide.name.clone());
    tools.library(move |l| {
        l.change_guide(&guide.id, &guide.name, &guide.description, &guide.text)
    })?;
    Ok(match is_new {
        true => format!(
            "Made the style guide {id} {name:?}. No project follows it yet: use follow_style_guide if this one should."
        ),
        false => format!("Changed the style guide {id} {name:?}."),
    }
    .into())
}

#[derive(Deserialize)]
struct Patch {
    guide: String,
    search: String,
    replace: String,
}

fn patch_style_guide(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Patch {
        guide,
        search,
        replace,
    } = parse(input)?;
    let guide = tools.guide(&guide)?;
    let count = guide.text.matches(&search).count();
    if search.is_empty() || count != 1 {
        return Err(format!(
            "`search` has to be in the rules once, but is there {count} times"
        ));
    }
    let text = guide.text.replacen(&search, &replace, 1);
    let name = guide.name.clone();
    tools.library(move |l| l.change_guide(&guide.id, &guide.name, &guide.description, &text))?;
    Ok(format!("Changed the rules of {name:?}.").into())
}

#[derive(Deserialize)]
struct File {
    file: String,
    role: Option<String>,
    label: Option<String>,
}

fn use_brand_file(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let File { file, .. } = parse(input)?;
    let file = tools.brand_file(&file)?;
    let project = tools.project.clone();
    let item = tools.library(move |l| l.use_brand_file(&file.id, &project))?;
    Ok(format!("It is in the media:\n{}", media_line(&item)).into())
}

fn change_brand_file(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let File { file, role, label } = parse(input)?;
    let file = tools.brand_file(&file)?;
    let role = role.unwrap_or(file.role);
    let label = label.unwrap_or(file.label);
    let changed = tools.library(move |l| {
        l.change_brand_file(&file.id, &role, &label)?;
        l.brand_file(&file.id)
    })?;
    Ok(file_line(&changed).into())
}

#[derive(Deserialize)]
struct AddFile {
    guide: String,
    media: String,
    role: String,
    #[serde(default)]
    label: String,
}

fn add_brand_file(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let AddFile {
        guide,
        media,
        role,
        label,
    } = parse(input)?;
    let guide = tools.guide(&guide)?;
    let all = tools.media()?;
    let item = find_media(&all, &media)?.clone();
    if item.kind != MediaKind::Image {
        return Err("Only pictures can be kept in a style guide".into());
    }
    let file = tools.library(move |l| l.add_brand_media(&guide.id, &item, &role, &label))?;
    Ok(file_line(&file).into())
}

#[derive(Deserialize)]
struct SaveGraphic {
    guide: String,
    id: String,
    name: String,
    #[serde(default)]
    description: String,
}

fn save_brand_graphic(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let SaveGraphic {
        guide,
        id,
        name,
        description,
    } = parse(input)?;
    let guide = tools.guide(&guide)?;
    let timeline = tools.timeline()?;
    let id = find_graphic(&timeline, &id).map_err(|e| e.0)?;
    let graphic = to_keep(timeline.overlay(&id).expect("just found"))?;
    let saved = tools.library(move |l| {
        let id = l.save_brand_graphic(&guide.id, &name, &description, &graphic)?;
        let all = l.brand_graphics(&guide.id)?;
        Ok(all.into_iter().find(|g| g.id == id))
    })?;
    let line = saved.as_ref().map(graphic_line).unwrap_or_default();
    Ok(format!("It is in the style guide:\n{line}").into())
}

#[derive(Deserialize)]
struct RemoveGraphic {
    graphic: String,
}

fn remove_brand_graphic(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let RemoveGraphic { graphic } = parse(input)?;
    let saved = tools.brand_graphic(&graphic)?;
    let saved = saved.ok_or("The id of a graphic in a style guide starts with style.")?;
    let name = saved.name.clone();
    tools.library(move |l| l.remove_brand_graphic(&saved.id))?;
    Ok(format!("Took {name:?} out of the style guide.").into())
}

/// What a graphic of a guide is like, before its settings.
pub fn about(saved: &BrandGraphic) -> String {
    format!(
        "{}It stays {} seconds.\n",
        graphic_line(saved).trim_start_matches("- "),
        num(saved.graphic.end)
    )
}

//! Style guides from websites: what a site looks like, and a model that writes
//! a guide from it.

use std::fs;
use std::path::PathBuf;
use std::thread;

use ave_ai::{
    Access, Agent, AgentError, Asked, Cancel, Entry, Error, Event, Output, Picture, Tool, Tools,
};
use ave_connect::{Brand, Mark, read_brand};
use ave_core::model::Id;
use ave_graphics::{picture_size, small_picture, svg_to_png};
use ave_store::{BrandFile, NewBrandFile};
use image::RgbaImage;
use image::codecs::jpeg::JpegEncoder;
use serde::Deserialize;
use serde_json::Value;
use tempfile::TempDir;

use crate::guides::{GUIDE, LABEL, file_line, role};
use crate::input::{check, list, object, parse, text};
use crate::web::{LARGEST_PICTURE, kind_of};
use crate::{Def, Group, Host, Toolbox, bring_in, library};

type Done = Result<Output, String>;

/// What the model has to know.
const BRANDING: &str = include_str!("branding.md");
/// Pages after the first one.
const MOST_PAGES: usize = 4;
/// Shorter rules leave something out.
const SHORTEST_RULES: usize = 300;
/// The longest side of a picture that a model sees.
const SEEN_SIDE: u32 = 640;
/// Smaller pictures are of no use in a video.
const SMALLEST: u32 = 32;

const PAGE: &str = "The address of a page, such as https://example.com";

pub const TOOLS: &[Def] = &[
    Def {
        name: "read_site_look",
        group: Group::Guides,
        about: "Finds out how a website looks and speaks: its colors with their codes and how much each is used, its fonts, buttons, text and other pages. Shows pictures that may be its logo. Use it to write a style guide for a brand that has a site.",
        input: || object(&[("address*", text(PAGE))]),
        run: read_site_look,
        label: "Look at a website",
    },
    Def {
        name: "add_site_picture",
        group: Group::Guides,
        about: "Keeps a picture that read_site_look showed, such as the logo, in a style guide.",
        input: || {
            object(&[
                ("guide*", text(GUIDE)),
                ("address*", text("The page that read_site_look read")),
                ("picture*", text("The id of the picture, as it was shown")),
                ("role*", role()),
                ("label", text(LABEL)),
            ])
        },
        run: add_site_picture,
        label: "Keep a picture of a website",
    },
];

/// A picture of a site that can be used.
struct Found {
    id: String,
    file: PathBuf,
    /// What it is and how it looks, for a model.
    words: String,
    seen: Picture,
}

/// Gets pictures of a site. Those that cannot be used are left out.
fn fetch(marks: &[Mark], folder: &TempDir, cancel: &Cancel) -> Vec<Found> {
    let got = thread::scope(|scope| {
        let asked: Vec<_> = marks
            .iter()
            .map(|mark| scope.spawn(move || fetch_one(mark, folder, cancel)))
            .collect();
        let got = asked.into_iter().map(|a| a.join().ok().flatten());
        got.collect::<Vec<_>>()
    });
    let mut all: Vec<Found> = vec![];
    for found in got.into_iter().flatten() {
        if all.iter().all(|known| known.seen != found.seen) {
            all.push(found);
        }
    }
    all
}

fn fetch_one(mark: &Mark, folder: &TempDir, cancel: &Cancel) -> Option<Found> {
    let id = mark.id();
    let raw = folder.path().join(&id);
    mark.save(&raw, LARGEST_PICTURE, cancel).ok()?;
    let mut extension = kind_of(&raw)?;
    if extension == "svg" {
        fs::write(&raw, svg_to_png(&fs::read(&raw).ok()?)?).ok()?;
        extension = "png";
    }
    let file = raw.with_extension(extension);
    fs::rename(&raw, &file).ok()?;
    let (width, height) = picture_size(&file)?;
    if width.max(height) < SMALLEST {
        return None;
    }
    let small = small_picture(&file, SEEN_SIDE)?;
    let (seen, look) = on_paper(&small)?;
    Some(Found {
        words: format!("{id}: {}, {width} x {height}, {look}", mark.what),
        id,
        file,
        seen,
    })
}

/// Puts a picture on a background that it can be seen on, and tells which.
/// Nothing if it is empty.
fn on_paper(picture: &RgbaImage) -> Option<(Picture, &'static str)> {
    let (mut light, mut solid) = (0.0, 0.0);
    for pixel in picture.pixels() {
        let [r, g, b, a] = pixel.0.map(f64::from);
        light += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0 * a / 255.0;
        solid += a / 255.0;
    }
    let count = f64::from(picture.width() * picture.height());
    if solid < count * 0.001 {
        return None;
    }
    let light = light / solid;
    let (paper, look) = match () {
        () if solid > count * 0.98 => (255.0, "with its own background"),
        () if light > 0.8 => (
            34.0,
            "without a background, light, so only for dark backgrounds",
        ),
        () if light < 0.35 => (
            255.0,
            "without a background, dark, so only for light backgrounds",
        ),
        () => (255.0, "without a background"),
    };
    let mut pixels = Vec::with_capacity(picture.len());
    for pixel in picture.pixels() {
        let alpha = f64::from(pixel.0[3]) / 255.0;
        let mixed = pixel.0[..3].iter();
        pixels.extend(mixed.map(|p| (f64::from(*p) * alpha + paper * (1.0 - alpha)).round() as u8));
    }
    let mut jpeg = vec![];
    let (width, height) = picture.dimensions();
    let kind = image::ExtendedColorType::Rgb8;
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg, 85);
    encoder.encode(&pixels, width, height, kind).ok()?;
    Some((jpeg.into(), look))
}

/// What a model is told about a page and the pictures on it.
fn in_words(brand: &Brand, pictures: &[&Found]) -> String {
    let mut words = brand.in_words();
    words += "\nPictures that may be the logo, in the order in which you see them:\n";
    if pictures.is_empty() {
        words += "None could be found.\n";
    }
    for picture in pictures {
        words += &format!("- {}\n", picture.words);
    }
    words
}

#[derive(Deserialize)]
struct Address {
    address: String,
}

fn read_site_look(_: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let Address { address } = parse(input)?;
    let brand = read_brand(&address, cancel)?;
    let folder = TempDir::new().map_err(|e| e.to_string())?;
    let found = fetch(&brand.marks, &folder, cancel);
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    Ok(Output {
        text: in_words(&brand, &found.iter().collect::<Vec<_>>()),
        pictures: found.into_iter().map(|f| f.seen).collect(),
    })
}

/// A picture to keep, and what for.
#[derive(Deserialize)]
struct Keep {
    #[serde(alias = "picture")]
    id: String,
    role: String,
    #[serde(default)]
    label: String,
}

fn add_site_picture(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Input {
        guide: String,
        address: String,
        #[serde(flatten)]
        keep: Keep,
    }
    let Input {
        guide,
        address,
        keep,
    } = parse(input)?;
    let guide = tools.guide(&guide)?;
    let brand = read_brand(&address, cancel)?;
    let mark = brand.marks.iter().find(|m| m.id() == keep.id.trim());
    let mark = mark.ok_or_else(|| {
        format!(
            "There is no picture {:?} on this page. Use read_site_look to see which there are",
            keep.id
        )
    })?;
    let folder = TempDir::new().map_err(|e| e.to_string())?;
    let found = fetch_one(mark, &folder, cancel).ok_or("This picture cannot be used")?;
    let guide = guide.id;
    let added = add(&*tools.host, &brand.name, &[(&found, &keep)], move |_| {
        Ok(guide)
    })?;
    Ok(added.1.iter().map(file_line).collect::<String>().into())
}

/// Copies pictures into the library, and then into the guide that `guide`
/// finds or makes.
fn add(
    host: &dyn Host,
    brand: &str,
    pictures: &[(&Found, &Keep)],
    guide: impl FnOnce(&mut ave_store::Library) -> ave_store::Result<Id> + Send + 'static,
) -> Result<(Id, Vec<BrandFile>), String> {
    let importer = library(host, |l| Ok(l.importer()))?;
    let mut ready = vec![];
    for (found, keep) in pictures {
        let (incoming, _, size) = bring_in(&importer, &found.file)?;
        let role = keep.role.replace('-', " ");
        let new = NewBrandFile {
            name: format!("{} {role}", short_name(brand)),
            role: keep.role.clone(),
            label: keep.label.trim().into(),
            size: size.width.zip(size.height),
        };
        ready.push((incoming, new));
    }
    library(host, move |l| {
        let guide = guide(l)?;
        let add = |(incoming, new)| l.add_brand_file(&guide, incoming, &new);
        let files = ready.into_iter().map(add).collect::<Result<_, _>>()?;
        Ok((guide, files))
    })
}

/// A name without the slogan that many sites put behind it.
fn short_name(name: &str) -> &str {
    const BEFORE_SLOGANS: [&str; 6] = [" | ", " - ", " \u{2013} ", " \u{2014} ", ": ", " \u{b7} "];
    let ends = BEFORE_SLOGANS.iter().filter_map(|sign| name.find(sign));
    let short = ends.min().map_or(name, |end| &name[..end]).trim();
    if short.is_empty() { "Brand" } else { short }
}

/// A guide that was made from a site.
#[derive(Debug, Clone, PartialEq)]
pub struct Branded {
    pub guide: Id,
    pub name: String,
}

/// Has a model write a style guide from a website. This takes a few minutes.
/// `tell` hears what it does. Nothing is made if it fails.
pub fn guide_from_site(
    address: &str,
    host: &dyn Host,
    model: &Access,
    eyes: Option<&Access>,
    cancel: &Cancel,
    tell: &mut dyn FnMut(String),
) -> Result<Branded, String> {
    tell("Reading the website".into());
    let brand = read_brand(address, cancel)?;
    let folder = TempDir::new().map_err(|e| e.to_string())?;
    let found = fetch(&brand.marks, &folder, cancel);
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    let asked = Asked {
        text: "Write the style guide of this brand, and save it.".into(),
        context: in_words(&brand, &found.iter().collect::<Vec<_>>()),
        pictures: found.iter().map(|f| f.seen.clone()).collect(),
        ..Asked::default()
    };
    tell("Thinking".into());
    // Nothing is left to do once the guide is there.
    let own = cancel.part();
    let mut writer = Writer {
        host,
        pages: vec![brand],
        looks: 0,
        folder: &folder,
        found,
        was_warned: false,
        made: None,
        done: own.clone(),
        tell,
    };
    let mut log = vec![Entry::Asked(asked)];
    let agent = Agent {
        model,
        eyes,
        instructions: BRANDING,
        is_blind: false,
    };
    let mut hear = |_: Event| {};
    let ended = agent.run(&mut log, &mut writer, &mut Vec::new, &own, &mut hear);
    if let Some(made) = writer.made {
        return Ok(made);
    }
    Err(match ended {
        Err(AgentError::Ask(Error::Cancelled)) => "Stopped".into(),
        Err(e) => e.to_string(),
        Ok(()) => format!(
            "{} wrote no style guide. Perhaps it cannot use tools. Try another model",
            model.model.name
        ),
    })
}

struct Writer<'a> {
    host: &'a dyn Host,
    /// What was read, the first page first.
    pages: Vec<Brand>,
    looks: usize,
    folder: &'a TempDir,
    found: Vec<Found>,
    /// Whether it knows that some of its colors are not on the site.
    was_warned: bool,
    made: Option<Branded>,
    /// Ends the work when the guide is there.
    done: Cancel,
    tell: &'a mut dyn FnMut(String),
}

const LOOK: &str = "read_site_look";
const SAVE: &str = "save_style_guide";

impl Tools for Writer<'_> {
    fn list(&self) -> Vec<Tool> {
        let look = Tool {
            name: LOOK,
            description: "Reads another page of the site: how it looks, and what is written on it."
                .into(),
            input: object(&[("address*", text(PAGE))]),
        };
        let picture = object(&[
            ("id*", text("The id of a picture that you were shown")),
            ("role*", role()),
            ("label", text(LABEL)),
        ]);
        let save = Tool {
            name: SAVE,
            description: "Saves the style guide. Use it once, at the end.".into(),
            input: object(&[
                ("name*", text("The name of the brand")),
                ("description*", text("One line on what it is for")),
                ("rules*", text("All of the rules, as Markdown")),
                ("pictures*", list("The pictures to keep", picture)),
            ]),
        };
        vec![look, save]
    }

    fn run(&mut self, name: &str, input: Value, cancel: &Cancel) -> Result<Output, String> {
        let tools = self.list();
        let tool = tools.iter().find(|t| t.name == name);
        let tool = tool.ok_or_else(|| format!("There is no tool {name}"))?;
        let input = check(input, &tool.input)?;
        match name {
            SAVE => self.save(input),
            _ => self.look(input, cancel),
        }
    }

    fn unfinished(&mut self) -> Option<String> {
        let missing = self.made.is_none();
        missing.then(|| {
            "The style guide is not saved yet. Use save_style_guide now, with what you have.".into()
        })
    }
}

impl Writer<'_> {
    fn look(&mut self, input: Value, cancel: &Cancel) -> Done {
        let Address { address } = parse(input)?;
        if self.looks >= MOST_PAGES {
            return Err("That was enough to read. Write the guide with what you have".into());
        }
        self.looks += 1;
        (self.tell)(format!("Reading {address}"));
        let brand = read_brand(&address, cancel)?;
        let new: Vec<Mark> = {
            let is_new = |m: &&Mark| self.found.iter().all(|f| f.id != m.id());
            brand.marks.iter().filter(is_new).cloned().collect()
        };
        let mut new = fetch(&new, self.folder, cancel);
        new.retain(|n| self.found.iter().all(|f| f.seen != n.seen));
        let output = Output {
            text: in_words(&brand, &new.iter().collect::<Vec<_>>()),
            pictures: new.iter().map(|f| f.seen.clone()).collect(),
        };
        self.found.extend(new);
        self.pages.push(brand);
        Ok(output)
    }

    fn save(&mut self, input: Value) -> Done {
        #[derive(Deserialize)]
        struct Input {
            name: String,
            description: String,
            rules: String,
            pictures: Vec<Keep>,
        }
        let input: Input = parse(input)?;
        let (name, rules) = (input.name.trim().to_string(), input.rules.trim());
        if name.is_empty() || rules.len() < SHORTEST_RULES {
            return Err("Give `name`, and the whole rules with all their parts".into());
        }
        let mut keep = vec![];
        for picture in &input.pictures {
            let found = self.found.iter().find(|f| f.id == picture.id.trim());
            let found = found.ok_or_else(|| {
                let ids: Vec<_> = self.found.iter().map(|f| f.id.as_str()).collect();
                format!(
                    "There is no picture {:?}. There are: {}",
                    picture.id,
                    ids.join(", ")
                )
            })?;
            keep.push((found, picture));
        }
        let strange = self.pages.iter().map(|page| page.strange_colors(rules));
        let strange = strange.reduce(|a, b| a.into_iter().filter(|c| b.contains(c)).collect());
        let strange = strange.unwrap_or_default();
        if !strange.is_empty() && !self.was_warned {
            self.was_warned = true;
            return Err(format!(
                "These colors are not on the site: {}. Replace them with ones that are. If you saw one in a picture, say that in the rules and save again",
                strange.join(", ")
            ));
        }
        (self.tell)("Saving the style guide".into());
        let from = &self.pages[0].address;
        let rules = format!("{rules}\n\nWritten from {from}\n");
        let about = input.description;
        let make = move |l: &mut ave_store::Library| {
            let all = l.guides()?;
            let is_free = |name: &String| all.iter().all(|g| !g.name.eq_ignore_ascii_case(name));
            let others = (2..).map(|n| format!("{name} {n}"));
            let mut names = std::iter::once(name.clone()).chain(others);
            let name = names.find(is_free).unwrap_or_default();
            let id = l.create_guide(&name)?;
            l.change_guide(&id, &name, &about, &rules)?;
            Ok(id)
        };
        let (guide, _) = add(self.host, &input.name, &keep, make)?;
        let id = guide.clone();
        let name = library(self.host, move |l| Ok(l.guide(&id)?.name))?;
        self.made = Some(Branded { guide, name });
        self.done.cancel();
        Ok("Saved".to_string().into())
    }
}

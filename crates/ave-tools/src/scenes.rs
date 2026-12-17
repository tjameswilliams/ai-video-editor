//! Finding the scenes of videos, and having a model write down what can be
//! seen in them.

use std::panic::resume_unwind;
use std::thread;

use ave_ai::{Access, Cancel, Keys, Message, Output, Part, Request, ask};
use ave_core::scenes::{Scene, Scenes, Shot, scenes_between};
use ave_media::{MediaError, USUAL_CUT, cuts, probe};
use serde::Deserialize;
use serde_json::Value;

use crate::describe::num;
use crate::input::{number, object, parse, switch, text};
use crate::listening::MODELS;
use crate::look::{film, pictures};
use crate::meaning::in_order;
use crate::transcripts::{MOST_CLOSE, MOST_FOUND, MOST_LINES, Spot, spots};
use crate::{Def, Group, Host, Toolbox, library};

type Done = Result<Output, String>;

/// Scenes that a service is asked about at the same time.
const AT_ONCE: usize = 4;
const MOST_TAGS: usize = 8;
const WHERE: &str = "The id of a clip or track, or the id or name of a file. With a file, times are seconds in that file. Without this, it is everything on the timeline whose scenes were found";

pub const TOOLS: &[Def] = &[
    Def {
        name: "find_scenes",
        group: Group::Looking,
        about: "Divides the videos of a clip, a track or a file into scenes, where the picture cuts to something else, and has an AI model write down what can be seen in each. It always does whole files, so it stays right when clips are cut or moved later, and what was done before is not done again. This can take minutes and may cost money, as the model looks at a picture of every scene.",
        input: || {
            object(&[
                (
                    "id*",
                    text("The id of a clip or track, or the id or name of a file"),
                ),
                (
                    "describe",
                    switch("False to only find the cuts, which is fast and free"),
                ),
                (
                    "threshold",
                    number(
                        "How different the picture has to be at a cut, from 0.05 to 0.9. Usually 0.3. Lower finds more cuts. Scenes that were found before are found again with this",
                    ),
                ),
                ("again", switch("Also describe what was described before")),
            ])
        },
        run: find_scenes,
        label: "Find the scenes",
    },
    Def {
        name: "read_scenes",
        group: Group::Looking,
        about: "Shows the scenes, with when they are seen and what is in them.",
        input: || {
            object(&[
                ("id", text(WHERE)),
                ("start", number("Only from this time on")),
                ("end", number("Only up to this time")),
            ])
        },
        run: read_scenes,
        label: "Read the scenes",
    },
    Def {
        name: "search_scenes",
        group: Group::Looking,
        about: "Finds where something can be seen. It looks for words in the descriptions and tags of scenes, or with `about` for what is close in meaning, whatever the words are.",
        input: || {
            object(&[
                ("search", text("Words that all have to be there")),
                (
                    "about",
                    text(
                        "Instead of `search`: what can be seen, in your own words. The closest come first, also if nothing really fits, so judge them yourself. It uses a service that may cost a little",
                    ),
                ),
                ("id", text(WHERE)),
                ("start", number("Only from this time on")),
                ("end", number("Only up to this time")),
            ])
        },
        run: search_scenes,
        label: "Search the scenes",
    },
];

/// How far it is with a file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Seeing {
    /// Which share of it was searched for cuts.
    Finding(f64),
    /// How many scenes were described, and how many there are to describe.
    Describing(usize, usize),
}

/// Divides a file where the picture cuts, and keeps that in the library.
/// Scenes that were there before keep their descriptions.
pub fn divide(
    host: &dyn Host,
    file: &str,
    threshold: f64,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Seeing),
) -> Result<Vec<Scene>, String> {
    let (path, known) = {
        let file = file.to_string();
        library(host, move |l| {
            let known = l.scenes([file.as_str()])?.remove(&file);
            Ok((l.file_path(&file), known.unwrap_or_default()))
        })?
    };
    let duration = probe(&path).map_err(|e| e.to_string())?.duration;
    let mut told = 0.0;
    let found = cuts(&path, threshold, |time| {
        let share = (time / duration.max(0.001)).clamp(0.0, 1.0);
        if share - told >= 0.01 {
            told = share;
            progress(Seeing::Finding(share));
        }
        !cancel.is_cancelled()
    });
    let mut scenes = match found {
        Ok(Some(cuts)) => scenes_between(&cuts, duration),
        Ok(None) => return Err(STOPPED.into()),
        // Nothing can be seen in it, which is worth remembering.
        Err(MediaError::NoVideo(_)) => vec![],
        Err(e) => return Err(e.to_string()),
    };
    for scene in &mut scenes {
        let same = |s: &&Scene| (s.start, s.end) == (scene.start, scene.end);
        if let Some(before) = known.iter().find(same) {
            scene.clone_from(before);
        }
    }
    let (file, saved) = (file.to_string(), scenes.clone());
    library(host, move |l| l.save_scenes(&file, &saved))?;
    Ok(scenes)
}

const STOPPED: &str = "Stopped";

/// Has a model look at the scenes of a file that were not described yet, or at
/// all of them with `again`. Every description is kept at once. Returns how
/// many there are. This can take many minutes.
pub fn describe(
    host: &dyn Host,
    keys: &dyn Keys,
    file: &str,
    again: bool,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Seeing),
) -> Result<usize, String> {
    let (folder, scenes) = {
        let file = file.to_string();
        library(host, move |l| {
            let scenes = l.scenes([file.as_str()])?.remove(&file);
            Ok((l.file_path(""), scenes.unwrap_or_default()))
        })?
    };
    let mut open = scenes;
    open.retain(|s| again || !s.is_described());
    if open.is_empty() {
        return Ok(0);
    }
    // Reading keys can ask people for permission, so only if it is needed.
    let eyes = eyes_of(host, keys)?;
    let info = probe(&folder.join(file)).map_err(|e| e.to_string())?;
    let size = info.video.map(|v| v.shown_size());
    let (width, height) = size.ok_or("This file has no picture")?;
    let timeline = film(file, width, height, info.duration);
    // Computers of people usually do one thing at a time.
    let at_once = if eyes.model.is_local() { 1 } else { AT_ONCE };
    progress(Seeing::Describing(0, open.len()));
    let mut done = 0;
    for part in open.chunks(at_once) {
        let middles: Vec<f64> = part.iter().map(|s| f64::midpoint(s.start, s.end)).collect();
        let pictures = pictures(&timeline, folder.clone(), &middles)?;
        let answers: Vec<Result<String, String>> = thread::scope(|scope| {
            let eyes = &eyes;
            let asked = pictures.into_iter();
            let asked = asked.map(|p| scope.spawn(move || see(p.jpeg, eyes, cancel)));
            let asked: Vec<_> = asked.collect();
            let answers = asked.into_iter().map(|a| a.join());
            answers
                .map(|a| a.unwrap_or_else(|e| resume_unwind(e)))
                .collect()
        });
        // What is done is kept if one of them fails.
        let mut problem = None;
        for (scene, answer) in part.iter().zip(answers) {
            match answer {
                Ok(answer) => {
                    let (about, tags) = read_answer(&answer);
                    let described = Scene {
                        about,
                        tags,
                        ..scene.clone()
                    };
                    let file = file.to_string();
                    library(host, move |l| l.describe_scene(&file, &described))?;
                    done += 1;
                    progress(Seeing::Describing(done, open.len()));
                }
                Err(e) => problem = Some(e),
            }
        }
        if cancel.is_cancelled() {
            return Err(STOPPED.into());
        }
        if let Some(problem) = problem {
            return Err(problem);
        }
    }
    Ok(done)
}

/// The model that people chose for looking at pictures, with its key.
pub(crate) fn eyes_of(host: &dyn Host, keys: &dyn Keys) -> Result<Access, String> {
    let models: Option<ave_ai::Settings> = library(host, |l| l.setting(MODELS))?;
    let models = models.unwrap_or_default();
    if models.is_untouched() {
        return Err(
            "No AI model was chosen yet. Choose one that can look at pictures in the AI settings"
                .into(),
        );
    }
    let model = models.reviewer().clone();
    let key = match model.has_key {
        true => keys.get(&model.id)?,
        false => String::new(),
    };
    Ok(Access { model, key })
}

/// Asks what can be seen in a scene.
fn see(jpeg: Vec<u8>, eyes: &Access, cancel: &Cancel) -> Result<String, String> {
    let question = "This is a frame of a scene in a video. Say in one or two short sentences what \
                    can be seen: who or what is there, what happens, and where. Do not begin with \
                    \"the image shows\" or anything like it. Then write a last line that starts \
                    with \"Tags:\" and has three to five keywords, with commas between them.";
    let system = "You describe scenes of videos, so that people who edit them find the right one.";
    let answer = look(jpeg, system, question, eyes, cancel)?;
    match read_answer(&answer).0.is_empty() {
        true => Err(format!("{} did not say anything", eyes.model.name)),
        false => Ok(answer),
    }
}

/// Asks a model something about a picture.
pub(crate) fn look(
    jpeg: Vec<u8>,
    system: &str,
    question: &str,
    eyes: &Access,
    cancel: &Cancel,
) -> Result<String, String> {
    let request = Request {
        system,
        messages: &[Message::User(vec![
            Part::Jpeg(jpeg),
            Part::Text(question.into()),
        ])],
        tools: &[],
        thinks: false,
    };
    let answer = ask(&eyes.model, &eyes.key, &request, cancel, &mut |_| {});
    let answer = answer.map_err(|e| match e.refuses_pictures() {
        true => format!(
            "{} cannot look at pictures. Choose another model for looking in the AI settings",
            eyes.model.name
        ),
        false => e.to_string(),
    })?;
    Ok(answer.text)
}

/// The description and the tags in an answer.
fn read_answer(answer: &str) -> (String, Vec<String>) {
    let (mut about, mut tags) = (vec![], vec![]);
    for line in answer.lines() {
        // Some models make everything bold.
        let line = line.replace("**", "");
        let line = line.trim();
        let start = line.get(..5).unwrap_or_default();
        if start.eq_ignore_ascii_case("tags:") {
            let all = line[5..].split(',');
            let all = all.map(|t| t.trim().trim_start_matches('#').trim_end_matches('.'));
            tags.extend(all.filter(|t| !t.is_empty()).map(String::from));
        } else if !line.is_empty() {
            about.push(line.to_string());
        }
    }
    tags.truncate(MOST_TAGS);
    (about.join(" "), tags)
}

/// What is known about some spots.
fn scenes_of(tools: &Toolbox, spots: &[Spot]) -> Result<Scenes, String> {
    let files = spots.iter().flat_map(|s| s.track.filmed_files());
    let files: Vec<String> = files.map(String::from).collect();
    tools.library(move |l| l.scenes(files.iter().map(String::as_str)))
}

#[derive(Deserialize)]
struct FindScenes {
    id: String,
    describe: Option<bool>,
    threshold: Option<f64>,
    #[serde(default)]
    again: bool,
}

fn find_scenes(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: FindScenes = parse(input)?;
    if let Some(threshold) = wish.threshold
        && !(0.05..=0.9).contains(&threshold)
    {
        return Err("`threshold` has to be from 0.05 to 0.9".into());
    }
    let spots = spots(tools, Some(&wish.id))?;
    let files: Vec<&str> = spots.iter().flat_map(|s| s.track.filmed_files()).collect();
    if files.is_empty() {
        return Err("There is no video in it".into());
    }
    let known = scenes_of(tools, &spots)?;
    let media = tools.media()?;
    let describes = wish.describe.unwrap_or(true);
    let (mut text, mut worked) = (String::new(), false);
    // If the model does not work for one file, it does not for others.
    let mut problem = None;
    for file in files {
        let name = media.iter().find(|m| m.file == file);
        let name = name.map_or("A file", |m| &m.details.name);
        let scenes = match known.get(file).filter(|_| wish.threshold.is_none()) {
            Some(scenes) => Ok(scenes.clone()),
            None => {
                let threshold = wish.threshold.unwrap_or(USUAL_CUT);
                divide(&*tools.host, file, threshold, cancel, &mut |_| {})
            }
        };
        let count = match scenes {
            Ok(scenes) => scenes.len(),
            Err(e) if cancel.is_cancelled() => return Err(e),
            Err(e) => {
                text += &format!("{name:?} could not be searched: {e}.\n");
                continue;
            }
        };
        worked = true;
        let scenes = if count == 1 { "scene" } else { "scenes" };
        text += &format!("{name:?}: {count} {scenes}");
        if describes && problem.is_none() {
            let (host, keys) = (&*tools.host, &*tools.keys);
            match describe(host, keys, file, wish.again, cancel, &mut |_| {}) {
                Ok(0) if count > 0 => text += ", described before",
                Ok(0) => {}
                Ok(done) => text += &format!(", {done} described now"),
                Err(e) if cancel.is_cancelled() => return Err(e),
                Err(e) => problem = Some(e),
            }
        }
        text += ".\n";
    }
    if let Some(problem) = problem {
        text += &format!(
            "Not everything was described: {problem}. You can look at the scenes yourself with look_at_media.\n"
        );
    }
    match worked {
        true => Ok(format!("{text}Use read_scenes to read them.").into()),
        false => Err(text),
    }
}

/// A spot with what is shown in it.
type Seen = (Spot, Vec<Shot>);

/// What a tool is asked about.
#[derive(Deserialize)]
struct Span {
    id: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
}

impl Span {
    /// The scenes in it, for each spot that has some. Fails if none were found
    /// yet.
    fn shots(&self, tools: &Toolbox) -> Result<(Vec<Seen>, Scenes), String> {
        let spots = spots(tools, self.id.as_deref())?;
        let scenes = scenes_of(tools, &spots)?;
        if scenes.is_empty() {
            return Err("Its scenes were not found yet. Use find_scenes first".into());
        }
        let (from, to) = (self.start.unwrap_or(0.0), self.end.unwrap_or(f64::MAX));
        let shots = spots.into_iter().map(|spot| {
            let mut shots = spot.track.shots(&scenes);
            shots.retain(|s| s.end > from && s.start < to);
            (spot, shots)
        });
        let shots = shots.filter(|(_, shots)| !shots.is_empty()).collect();
        Ok((shots, scenes))
    }
}

fn in_words(shot: &Shot, scenes: &Scenes) -> String {
    let scene = shot.of(scenes).filter(|s| s.is_described());
    scene.map_or("not described".into(), Scene::in_words)
}

fn read_scenes(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let part: Span = parse(input)?;
    let (spots, scenes) = part.shots(tools)?;
    let mut text = String::new();
    let mut room = MOST_LINES;
    for (spot, shots) in spots {
        text += &format!("In {}, in seconds {}:\n", spot.name, spot.clock());
        for (i, shot) in shots.iter().enumerate() {
            let (start, end) = (num(shot.start), num(shot.end));
            if room == 0 {
                let rest = shots.len() - i;
                text += &format!("{rest} more scenes. Go on with `start` {start}.\n");
                break;
            }
            room -= 1;
            text += &format!("{start} to {end}: {}\n", in_words(shot, &scenes));
        }
    }
    match text.is_empty() {
        true => Ok("There are no scenes.".to_string().into()),
        false => Ok(text.into()),
    }
}

#[derive(Deserialize)]
struct SearchScenes {
    #[serde(default)]
    search: String,
    about: Option<String>,
    #[serde(flatten)]
    part: Span,
}

fn search_scenes(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: SearchScenes = parse(input)?;
    let about = wish.about.as_deref().map_or("", str::trim);
    if about.is_empty() == wish.search.trim().is_empty() {
        return Err("Give either `search` or `about`".into());
    }
    let (spots, scenes) = wish.part.shots(tools)?;
    let all = spots.iter().flat_map(|(spot, shots)| {
        let scene = |shot: &Shot| Some(shot.of(&scenes)?.clone()).filter(Scene::is_described);
        shots.iter().filter_map(move |s| Some((spot, s, scene(s)?)))
    });
    let mut all: Vec<(&Spot, &Shot, Scene)> = all.collect();
    if all.is_empty() {
        return Err("These scenes were not described yet. Use find_scenes first".into());
    }
    let most = if about.is_empty() {
        all.retain(|(_, _, scene)| scene.matches(&wish.search));
        MOST_FOUND
    } else {
        let texts: Vec<String> = all.iter().map(|(_, _, scene)| scene.in_words()).collect();
        let order = in_order(&*tools.host, &*tools.keys, about, &texts, cancel)?;
        all = order.into_iter().map(|i| all[i].clone()).collect();
        MOST_CLOSE
    };
    if all.is_empty() {
        return Ok(
            "No scene fits. With `about` it does not depend on the words."
                .to_string()
                .into(),
        );
    }
    let count = all.len();
    let lines = all.iter().take(most).map(|(spot, shot, scene)| {
        let (start, end) = (num(shot.start), num(shot.end));
        format!("{start} to {end} in {}: {}\n", spot.name, scene.in_words())
    });
    let lines: String = lines.collect();
    Ok(match about.is_empty() {
        false => format!("The closest first:\n{lines}"),
        true if count > most => format!("{lines}{} more\n", count - most),
        true => lines,
    }
    .into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_are_divided_into_description_and_tags() {
        let read = |answer: &str| {
            let (about, tags) = read_answer(answer);
            (about, tags.join("|"))
        };
        let clean = read("A dog runs.\nIt is wet.\n\nTags: dog, beach, sunset.");
        assert_eq!(
            clean,
            ("A dog runs. It is wet.".into(), "dog|beach|sunset".into())
        );
        let loud = read("**A dog runs.**\n**Tags:** #dog, , Beach");
        assert_eq!(loud, ("A dog runs.".into(), "dog|Beach".into()));
        assert_eq!(read("Ein Hündchen"), ("Ein Hündchen".into(), String::new()));
    }
}

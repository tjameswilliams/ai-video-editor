//! Tools for what is said, and for captions.

use ave_ai::{Cancel, Output};
use ave_core::model::{Clip, Timeline, Track, TrackKind};
use ave_core::transcript::{Line, Transcript, Transcripts, plain_words, search, text_of};
use ave_store::{MediaItem, MediaKind};
use regex::RegexBuilder;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::captions::{CAPTIONS, Captions, renew, track_of};
use crate::describe::{num, short};
use crate::graphics::chosen;
use crate::input::{number, object, one_of, parse, settings, switch, text};
use crate::listening::transcribe as write_down;
use crate::meaning::said_about;
use crate::{Def, Group, Toolbox, find_clip, find_graphic, find_media, find_track};

type Done = Result<Output, String>;

/// Lines that are shown without being asked for more.
pub(crate) const MOST_LINES: usize = 200;
pub(crate) const MOST_FOUND: usize = 50;
/// Parts that are close in meaning. Those further down rarely fit.
pub(crate) const MOST_CLOSE: usize = 10;
const WHERE: &str = "The id of a clip or track, or the id or name of a file. With a file, times are seconds in that file. Without this, it is everything on the timeline that was transcribed";

pub const TOOLS: &[Def] = &[
    Def {
        name: "transcribe",
        group: Group::Speech,
        about: "Writes down what is said in a clip, a track or a file, with the time of every word. It always does whole files, so it stays right when clips are cut or moved later, and what was transcribed before is not done again. This can take minutes and uses a service that may cost money.",
        input: || {
            object(&[
                (
                    "id*",
                    text("The id of a clip or track, or the id or name of a file"),
                ),
                (
                    "language",
                    text("What is spoken, as a code such as en or de. Usually it is recognized"),
                ),
                ("again", switch("Also what was transcribed before")),
            ])
        },
        run: transcribe,
        label: "Transcribe",
    },
    Def {
        name: "read_transcript",
        group: Group::Speech,
        about: "Shows what is said, line by line, with when and by whom.",
        input: || {
            object(&[
                ("id", text(WHERE)),
                ("start", number("Only from this time on")),
                ("end", number("Only up to this time")),
                (
                    "words",
                    switch("Show the time of every word, to cut between words"),
                ),
            ])
        },
        run: read_transcript,
        label: "Read the transcript",
    },
    Def {
        name: "search_transcript",
        group: Group::Speech,
        about: "Finds where something is said. It looks for the exact words, or with `about` for what is close in meaning, whatever the words are.",
        input: || {
            object(&[
                ("search", text("The words, in the order they are said")),
                (
                    "about",
                    text(
                        "Instead of `search`: what people talk about, as a question or a description, such as what it costs. The closest come first, also if nothing really fits, so judge them yourself. It uses a service that may cost a little",
                    ),
                ),
                ("id", text(WHERE)),
                ("start", number("Only from this time on")),
                ("end", number("Only up to this time")),
                (
                    "pattern",
                    switch("Take `search` as a regular expression for each line"),
                ),
            ])
        },
        run: search_transcript,
        label: "Search the transcript",
    },
    Def {
        name: "correct_transcript",
        group: Group::Speech,
        about: "Replaces words that were misheard, such as names, wherever they are in the transcript. The times stay. Captions show it after you update them with add_captions. People cannot undo this, but you can replace them back.",
        input: || {
            object(&[
                ("search*", text("The words as they are now")),
                (
                    "replace*",
                    text("What is really said. Empty to leave the words out"),
                ),
                ("id", text(WHERE)),
            ])
        },
        run: correct_transcript,
        label: "Correct the transcript",
    },
    Def {
        name: "rename_speaker",
        group: Group::Speech,
        about: "Gives someone who speaks another name in the transcript. Only some models for transcribing tell speakers apart.",
        input: || {
            object(&[
                ("speaker*", text("The name in the transcript now")),
                ("name*", text("The new name")),
                ("id", text(WHERE)),
            ])
        },
        run: rename_speaker,
        label: "Name a speaker",
    },
    Def {
        name: "add_captions",
        group: Group::Speech,
        about: "Puts captions on the video that follow the spoken words of a track or clip, which has to be transcribed first. Captions do not change by themselves when clips are edited later: call this again with `update`.",
        input: || {
            object(&[
                ("id", text("The id of a clip or track. Not with `update`")),
                (
                    "update",
                    text(
                        "The id of captions on the timeline, to take the words again. All else about them stays",
                    ),
                ),
                ("start", number("Only from this time on")),
                ("end", number("Only up to this time")),
                (
                    "style",
                    one_of(
                        "tiktok: the words pop up one by one, the usual. karaoke: the current word is highlighted. subtitle: plain lines",
                        &["tiktok", "karaoke", "subtitle"],
                    ),
                ),
                (
                    "settings",
                    settings("Other settings of the graphic captions.kinetic, as in list_graphics"),
                ),
            ])
        },
        run: add_captions,
        label: "Add captions",
    },
];

/// Something with speech or scenes in it.
pub(crate) struct Spot {
    /// What to call it.
    pub name: String,
    /// The track, with only the clips that are meant.
    pub track: Track,
    /// Times are seconds in the file, not on the timeline.
    is_file: bool,
}

impl Spot {
    /// What its times are counted on.
    pub fn clock(&self) -> &'static str {
        match self.is_file {
            true => "in the file",
            false => "on the timeline",
        }
    }
}

/// What a tool should work on. Without an id, all tracks.
pub(crate) fn spots(tools: &Toolbox, id: Option<&str>) -> Result<Vec<Spot>, String> {
    let timeline = tools.timeline()?;
    let on_track = |track: &Track| Spot {
        name: format!("track {} {:?}", short(&track.id), track.name),
        track: track.clone(),
        is_file: false,
    };
    let Some(id) = id else {
        let tracks = timeline.tracks.iter().filter(|t| !t.clips.is_empty());
        return Ok(tracks.map(on_track).collect());
    };
    if let Some((track, clip)) = clip_in(&timeline, id) {
        return Ok(vec![Spot {
            name: format!("clip {}", short(&clip.id)),
            track: Track {
                clips: vec![clip.clone()],
                ..track.clone()
            },
            is_file: false,
        }]);
    }
    let media = tools.media()?;
    // Tracks are often named after the file on them, but the name of a file
    // means the file.
    let is_file = media
        .iter()
        .any(|m| m.details.name.eq_ignore_ascii_case(id.trim()));
    if let Ok(id) = find_track(&timeline, id)
        && !is_file
    {
        let track = timeline.tracks.iter().filter(|t| t.id == id);
        return Ok(track.map(on_track).collect());
    }
    let file = find_media(&media, id)
        .map_err(|e| e.replace("There is no file", "There is no clip, track or file"))?;
    if file.kind == MediaKind::Image {
        return Err("This works with videos and sound, not with pictures".into());
    }
    Ok(vec![Spot {
        name: format!("file {:?}", file.details.name),
        track: as_track(file),
        is_file: true,
    }])
}

/// A file as if all of it was on a timeline of its own, to read what is said
/// and seen.
/// The track has the id and the name of the file.
pub fn as_track(file: &MediaItem) -> Track {
    let clip = Clip {
        file: file.file.clone(),
        trim_end: file.size.duration.unwrap_or(f64::MAX),
        ..Clip::default()
    };
    Track {
        id: file.id.clone(),
        name: file.details.name.clone(),
        kind: match file.kind {
            MediaKind::Audio => TrackKind::Audio,
            _ => TrackKind::Video,
        },
        clips: vec![clip],
        ..Track::default()
    }
}

pub(crate) fn clip_in<'a>(timeline: &'a Timeline, given: &str) -> Option<(&'a Track, &'a Clip)> {
    let id = find_clip(timeline, given).ok()?;
    let mut tracks = timeline.tracks.iter();
    tracks.find_map(|t| Some((t, t.clip(&id)?)))
}

fn transcripts(tools: &Toolbox, spots: &[Spot]) -> Result<Transcripts, String> {
    let files = spots.iter().flat_map(|s| s.track.spoken_files());
    let files: Vec<String> = files.map(String::from).collect();
    tools.library(move |l| l.transcripts(files.iter().map(String::as_str)))
}

/// What was transcribed of some spots. Fails if that is nothing.
fn heard(tools: &Toolbox, id: Option<&str>) -> Result<(Vec<Spot>, Transcripts), String> {
    let spots = spots(tools, id)?;
    let said = transcripts(tools, &spots)?;
    match said.is_empty() {
        true => Err("This was not transcribed yet. Use transcribe first".into()),
        false => Ok((spots, said)),
    }
}

#[derive(Deserialize)]
struct Transcribe {
    id: String,
    language: Option<String>,
    #[serde(default)]
    again: bool,
}

fn transcribe(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: Transcribe = parse(input)?;
    let spots = spots(tools, Some(&wish.id))?;
    let known = transcripts(tools, &spots)?;
    let files: Vec<&str> = spots.iter().flat_map(|s| s.track.spoken_files()).collect();
    if files.is_empty() {
        return Err("There is nothing to hear: it has no clips with sound".into());
    }
    let media = tools.media()?;
    let mut text = String::new();
    for file in files {
        let name = media.iter().find(|m| m.file == file);
        let name = name.map_or("A file", |m| &m.details.name);
        if known.contains_key(file) && !wish.again {
            text += &format!("{name:?} was transcribed before.\n");
            continue;
        }
        let language = wish.language.as_deref();
        let done = write_down(
            &*tools.host,
            &*tools.keys,
            file,
            language,
            cancel,
            &mut |_| {},
        );
        text += &match done {
            Ok(transcript) => in_short(name, &transcript),
            Err(e) if cancel.is_cancelled() => return Err(e),
            // The others may work, and what is done is kept.
            Err(e) => format!("{name:?} was not transcribed: {e}.\n"),
        };
    }
    let after = transcripts(tools, &spots)?;
    match after.is_empty() {
        true => Err(text),
        false => Ok(format!("{text}Use read_transcript to read it.").into()),
    }
}

fn in_short(name: &str, transcript: &Transcript) -> String {
    let mut text = format!("{name:?}: {} lines", transcript.segments.len());
    if let Some(language) = &transcript.language {
        text += &format!(", language {language}");
    }
    let speakers = transcript.speakers();
    if !speakers.is_empty() {
        text += &format!(", speakers: {}", speakers.join(", "));
    }
    if !transcript.is_timed() {
        text += ". The model does not tell when each word is said, so the times of words are guesses. Captions will not follow the voice exactly";
    }
    text + ".\n"
}

#[derive(Deserialize)]
struct Read {
    id: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
    #[serde(default)]
    words: bool,
}

fn read_transcript(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Read = parse(input)?;
    let (spots, said) = heard(tools, wish.id.as_deref())?;
    let (from, to) = (wish.start.unwrap_or(0.0), wish.end.unwrap_or(f64::MAX));
    let mut text = String::new();
    let mut room = MOST_LINES;
    for spot in spots {
        let mut lines = spot.track.lines(&said);
        lines.retain(|l| l.end > from && l.start < to);
        if lines.is_empty() {
            continue;
        }
        text += &format!("In {}, in seconds {}:\n", spot.name, spot.clock());
        for (i, line) in lines.iter().enumerate() {
            if room == 0 {
                let rest = lines.len() - i;
                let next = num(line.start);
                text += &format!("{rest} more lines. Go on with `start` {next}.\n");
                break;
            }
            room -= 1;
            text += &line_in_words(line, wish.words);
        }
    }
    match text.is_empty() {
        true => Ok("Nothing is said there.".to_string().into()),
        false => Ok(text.into()),
    }
}

fn speaker_of(line: &Line) -> String {
    let speaker = line.speaker.as_ref();
    speaker.map(|s| format!(" {s}:")).unwrap_or_default()
}

fn line_in_words(line: &Line, with_words: bool) -> String {
    let (start, end) = (num(line.start), num(line.end));
    let speaker = speaker_of(line);
    if !with_words {
        return format!("{start} to {end}{speaker} {}\n", line.text);
    }
    let words = line.words.iter();
    let words = words.map(|w| format!("{} ({} to {})", w.text, num(w.start), num(w.end)));
    let words: Vec<String> = words.collect();
    let guess = if line.is_timed {
        ""
    } else {
        ", times are guesses"
    };
    format!("{start} to {end}{guess}{speaker} {}\n", words.join(" "))
}

#[derive(Deserialize)]
struct Search {
    #[serde(default)]
    search: String,
    about: Option<String>,
    id: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
    #[serde(default)]
    pattern: bool,
}

fn search_transcript(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let wish: Search = parse(input)?;
    let about = wish.about.as_deref().map(str::trim);
    if let Some(about) = about.filter(|a| !a.is_empty()) {
        return match wish.search.trim() {
            "" => search_meaning(tools, &wish, about, cancel),
            _ => Err("Give either `search` or `about`".into()),
        };
    }
    let pattern = RegexBuilder::new(&wish.search)
        .case_insensitive(true)
        .build();
    let pattern = match wish.pattern {
        true => Some(pattern.map_err(|e| e.to_string())?),
        false => None,
    };
    let words = plain_words(&wish.search);
    if words.is_empty() && pattern.is_none() {
        return Err("`search` has no words in it. Give `search` or `about`".into());
    }
    let (spots, said) = heard(tools, wish.id.as_deref())?;
    let mut found = vec![];
    for spot in &spots {
        let lines = wish.lines(spot, &said);
        let mut add = |line: &Line, start, end| {
            found.push((start, end, line.text.clone(), &spot.name));
        };
        match &pattern {
            Some(pattern) => {
                let fits = lines.iter().filter(|l| pattern.is_match(&l.text));
                fits.for_each(|l| add(l, l.start, l.end));
            }
            None => {
                let places = search(&lines, &wish.search).into_iter();
                places.for_each(|f| add(&lines[f.line], f.start, f.end));
            }
        }
    }
    if found.is_empty() {
        return Ok(format!("{:?} is not said.", wish.search).into());
    }
    let count = found.len();
    let found = found.iter().take(MOST_FOUND);
    let found = found.map(|(start, end, text, name)| {
        format!("{} to {} in {name}: {text}\n", num(*start), num(*end))
    });
    let found: String = found.collect();
    let rest = match count > MOST_FOUND {
        true => format!("{} more\n", count - MOST_FOUND),
        false => String::new(),
    };
    Ok(format!("{found}{rest}").into())
}

impl Search {
    /// What is said in the time that was asked for.
    fn lines(&self, spot: &Spot, said: &Transcripts) -> Vec<Line> {
        let (from, to) = (self.start.unwrap_or(0.0), self.end.unwrap_or(f64::MAX));
        let mut lines = spot.track.lines(said);
        lines.retain(|l| l.end > from && l.start < to);
        lines
    }
}

fn search_meaning(tools: &Toolbox, wish: &Search, about: &str, cancel: &Cancel) -> Done {
    let (spots, said) = heard(tools, wish.id.as_deref())?;
    let tracks: Vec<Vec<Line>> = spots.iter().map(|s| wish.lines(s, &said)).collect();
    let fits = said_about(&*tools.host, &*tools.keys, about, &tracks, &said, cancel)?;
    if fits.is_empty() {
        return Ok("Nothing is said there.".to_string().into());
    }
    let best = fits.iter().take(MOST_CLOSE).map(|fit| {
        let lines = &tracks[fit.track][fit.lines.clone()];
        let end = lines.iter().map(|l| l.end).fold(0.0, f64::max);
        let (start, name) = (num(lines[0].start), &spots[fit.track].name);
        format!("{start} to {} in {name}: {}\n", num(end), text_of(lines))
    });
    Ok(format!("The closest first:\n{}", best.collect::<String>()).into())
}

/// Changes what was transcribed of some spots. Returns how much that was.
fn change(
    tools: &Toolbox,
    id: Option<&str>,
    change: impl Fn(&mut Transcript) -> usize + Send + 'static,
) -> Result<usize, String> {
    let (_, said) = heard(tools, id)?;
    tools.library(move |l| {
        let mut count = 0;
        for (file, mut transcript) in said {
            let changes = change(&mut transcript);
            if changes > 0 {
                l.save_transcript(&file, &transcript)?;
            }
            count += changes;
        }
        Ok(count)
    })
}

#[derive(Deserialize)]
struct Correct {
    search: String,
    replace: String,
    id: Option<String>,
}

fn correct_transcript(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Correct = parse(input)?;
    let what = format!("{:?}", wish.search);
    let count = change(tools, wish.id.as_deref(), move |t| {
        let count = t.replace(&wish.search, &wish.replace);
        t.tidy();
        count
    })?;
    match count {
        0 => Err(format!("{what} is not in the transcript")),
        1 => Ok("Replaced once.".to_string().into()),
        count => Ok(format!("Replaced {count} times.").into()),
    }
}

#[derive(Deserialize)]
struct Rename {
    speaker: String,
    name: String,
    id: Option<String>,
}

fn rename_speaker(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: Rename = parse(input)?;
    let (_, said) = heard(tools, wish.id.as_deref())?;
    let all = said.values().flat_map(Transcript::speakers);
    let mut all: Vec<String> = all.map(String::from).collect();
    all.sort_unstable();
    all.dedup();
    let same = |s: &&String| s.trim().eq_ignore_ascii_case(wish.speaker.trim());
    let Some(from) = all.iter().find(same).cloned() else {
        return Err(match all.is_empty() {
            true => "The transcript does not tell who speaks. A model that tells speakers apart has to make it".into(),
            false => format!("Nobody is called {:?}. There are: {}", wish.speaker, all.join(", ")),
        });
    };
    let count = change(tools, wish.id.as_deref(), move |t| {
        t.rename_speaker(&from, &wish.name)
    })?;
    Ok(format!("Changed in {count} lines.").into())
}

#[derive(Deserialize)]
struct AddCaptions {
    id: Option<String>,
    update: Option<String>,
    start: Option<f64>,
    end: Option<f64>,
    style: Option<String>,
    #[serde(default)]
    settings: Map<String, Value>,
}

fn add_captions(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: AddCaptions = parse(input)?;
    let mut given = wish.settings;
    if let Some(style) = wish.style {
        given.insert("style".into(), style.into());
    }
    let fields = ave_graphics::find(CAPTIONS)
        .expect("it is in the library")
        .fields;
    if given.contains_key("spans") {
        return Err(
            "The words come from the transcript. Change them with correct_transcript".into(),
        );
    }
    let given = chosen(fields, given, &tools.media()?)?;
    let timeline = tools.timeline()?;
    if let Some(update) = wish.update {
        let id = find_graphic(&timeline, &update).map_err(|e| e.0)?;
        let overlay = timeline.overlay(&id).expect("just found");
        let track = track_of(overlay).map(String::from);
        let track = track.ok_or("These captions were not made from a transcript")?;
        let (_, said) = heard(tools, Some(&track))?;
        return tools.edit(move |t| {
            t.change_overlay(&id, |o| o.properties.extend(given))?;
            renew(t, &id, &said)
        });
    }
    let id = wish.id.ok_or("Give the `id` of a clip or track")?;
    let clip = clip_in(&timeline, &id);
    let track = match clip {
        Some((track, _)) => track.id.clone(),
        None => find_track(&timeline, &id).map_err(|e| e.0.replace("track", "clip or track"))?,
    };
    let part = match (clip, wish.start, wish.end) {
        (Some((_, clip)), start, end) => Some((
            start.unwrap_or(clip.start).max(clip.start),
            end.unwrap_or(clip.end()).min(clip.end()),
        )),
        (None, None, None) => None,
        (None, start, end) => Some((start.unwrap_or(0.0), end.unwrap_or(f64::MAX))),
    };
    let (_, said) = heard(tools, Some(&track))?;
    let guessed = said.values().any(|t| !t.is_timed());
    let captions = Captions {
        track,
        part,
        settings: given,
    };
    let overlay = captions.make(&timeline, &said).map_err(|e| e.0)?;
    let mut output = tools.edit(move |t| {
        t.add_overlay(overlay)?;
        Ok(())
    })?;
    if guessed {
        output.text += "\nThe model that transcribed this does not tell when each word is said, so the words may not match the voice exactly. Tell people that.";
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn styles_are_those_of_the_graphic() {
        let fields = ave_graphics::find(CAPTIONS).unwrap().fields;
        for style in ["tiktok", "karaoke", "subtitle"] {
            let given = [("style".to_string(), style.into())].into_iter().collect();
            assert!(chosen(fields, given, &[]).is_ok());
        }
    }
}

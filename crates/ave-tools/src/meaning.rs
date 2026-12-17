//! Finding things by what they are about, with a service that knows what texts
//! mean.

use std::collections::HashSet;
use std::ops::Range;

use ave_ai::{Cancel, Error, Keys, Model, embed};
use ave_core::scenes::Scene;
use ave_core::transcript::{Line, Transcripts, passages, text_of};
use ave_store::MediaItem;
use serde::{Deserialize, Serialize};

use crate::listening::{MODELS, key_for, sibling_of};
use crate::transcripts::as_track;
use crate::{Host, library};

/// The name of [`Meaning`] in the library, and of its key in the keychain.
pub const MEANING: &str = "search-by-meaning";
/// Texts that services take at once.
const AT_ONCE: usize = 96;

/// Which service tells what texts mean.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Meaning {
    pub address: String,
    pub model: String,
    /// Whether it has a key of its own in the keychain.
    pub has_key: bool,
}

impl Default for Meaning {
    fn default() -> Self {
        Self {
            address: "https://api.openai.com/v1".into(),
            model: "text-embedding-3-small".into(),
            has_key: false,
        }
    }
}

impl Meaning {
    pub fn service(&self) -> Model {
        Model {
            address: self.address.clone(),
            model: self.model.clone(),
            ..Model::default()
        }
    }

    /// An AI model at the same address, whose key is used if there is no other.
    pub fn sibling<'a>(&self, models: &'a ave_ai::Settings) -> Option<&'a Model> {
        sibling_of(&self.service(), models)
    }

    /// Can wait for people to open the keychain.
    fn key(&self, models: &ave_ai::Settings, keys: &dyn Keys) -> Result<String, String> {
        let own = self.has_key.then_some(MEANING);
        key_for(&self.service(), own, models, keys).ok_or(
            "Searching by meaning needs an API key of OpenAI, or the address of another service. Both are in the settings for search",
        )?
    }
}

fn explained(error: &Error) -> String {
    match error {
        Error::Failed { status: 401, .. } => {
            "The API key was not accepted. Check it in the settings for search".into()
        }
        Error::Failed { status: 404, .. } => {
            "The service has no such model, or cannot search by meaning. Check the settings for search".into()
        }
        Error::Failed { status, message } => {
            format!("The service answered with error {status}: {message}")
        }
        Error::Silent => "The service stopped answering".into(),
        other => other.to_string(),
    }
}

/// How close each text is to a question in meaning. Only larger than another
/// or not says something: what is close differs between models.
///
/// The service is only asked about texts that it was not asked about before, so
/// the first search can take a while.
fn closeness(
    host: &dyn Host,
    keys: &dyn Keys,
    question: &str,
    texts: &[String],
    cancel: &Cancel,
) -> Result<Vec<f32>, String> {
    if texts.is_empty() {
        return Ok(vec![]);
    }
    let mut all = vec![question.trim().to_string()];
    all.extend_from_slice(texts);
    let (settings, models, name, mut known) = {
        let all = all.clone();
        library(host, move |l| {
            let settings: Option<Meaning> = l.setting(MEANING)?;
            let settings = settings.unwrap_or_default();
            let models: Option<ave_ai::Settings> = l.setting(MODELS)?;
            // Models of other services can have the same name.
            let name = format!("{} {}", settings.address.trim(), settings.model.trim());
            let known = l.meanings(&name, &all)?;
            Ok((settings, models, name, known))
        })?
    };
    let mut seen = HashSet::new();
    let missing = (0..all.len()).filter(|&i| known[i].is_none() && seen.insert(&all[i]));
    let missing: Vec<usize> = missing.collect();
    if !missing.is_empty() {
        let key = settings.key(&models.unwrap_or_default(), keys)?;
        let service = settings.service();
        for part in missing.chunks(AT_ONCE) {
            let asked: Vec<&str> = part.iter().map(|&i| all[i].as_str()).collect();
            let found = embed(&service, &key, &asked, cancel).map_err(|e| explained(&e))?;
            let found: Vec<_> = part.iter().map(|&i| all[i].clone()).zip(found).collect();
            for (text, direction) in &found {
                for (i, _) in all.iter().enumerate().filter(|(_, t)| *t == text) {
                    known[i] = Some(direction.clone());
                }
            }
            // What is done is kept if a later part fails.
            let name = name.clone();
            library(host, move |l| l.save_meanings(&name, &found))?;
        }
    }
    let known: Option<Vec<Vec<f32>>> = known.into_iter().collect();
    let known = known.unwrap_or_default();
    let (question, texts) = known.split_first().ok_or("The service left out a text")?;
    if texts.iter().any(|t| t.len() != question.len()) {
        return Err("The service answers differently than before. Choose another model, or write its name differently, in the settings for search".into());
    }
    let product = |text: &Vec<f32>| text.iter().zip(question).map(|(a, b)| a * b).sum();
    Ok(texts.iter().map(product).collect())
}

/// Which files are about something, the best first, by what is known about them
/// and by what is said and seen in them. All of them are returned.
pub fn files_about(
    host: &dyn Host,
    keys: &dyn Keys,
    question: &str,
    files: &[MediaItem],
    cancel: &Cancel,
) -> Result<Vec<usize>, String> {
    let names: Vec<String> = files.iter().map(|f| f.file.clone()).collect();
    let (said, scenes) = library(host, move |l| {
        let names = || names.iter().map(String::as_str);
        Ok((l.transcripts(names())?, l.scenes(names())?))
    })?;
    let (mut texts, mut of) = (vec![], vec![]);
    for (i, file) in files.iter().enumerate() {
        texts.push(file.in_words());
        let lines = as_track(file).lines(&said);
        let passages = passages(&lines, &said).into_iter();
        let passages = passages.map(|p| text_of(&lines[p]));
        texts.extend(passages.filter(|t| !t.is_empty()));
        let seen = scenes.get(&file.file).into_iter().flatten();
        let seen = seen.filter(|s| s.is_described());
        texts.extend(seen.map(Scene::in_words));
        of.resize(texts.len(), i);
    }
    let close = closeness(host, keys, question, &texts, cancel)?;
    let mut best = vec![f32::MIN; files.len()];
    for (file, close) in of.into_iter().zip(close) {
        best[file] = best[file].max(close);
    }
    let mut order: Vec<usize> = (0..files.len()).collect();
    order.sort_by(|&a, &b| best[b].total_cmp(&best[a]));
    Ok(order)
}

/// The order of texts by how close they are to a question, the best first. All
/// of them are returned.
pub fn in_order(
    host: &dyn Host,
    keys: &dyn Keys,
    question: &str,
    texts: &[String],
    cancel: &Cancel,
) -> Result<Vec<usize>, String> {
    let close = closeness(host, keys, question, texts, cancel)?;
    let mut order: Vec<usize> = (0..texts.len()).collect();
    order.sort_by(|&a, &b| close[b].total_cmp(&close[a]));
    Ok(order)
}

/// A part of what is said that is about something.
#[derive(Debug, Clone, PartialEq)]
pub struct Fit {
    /// Which of the tracks that were given.
    pub track: usize,
    /// Which of its lines.
    pub lines: Range<usize>,
    pub closeness: f32,
}

/// Where tracks are about something, the best first. All of them are returned,
/// as it cannot be known from where on they do not fit.
pub fn said_about(
    host: &dyn Host,
    keys: &dyn Keys,
    question: &str,
    tracks: &[Vec<Line>],
    said: &Transcripts,
    cancel: &Cancel,
) -> Result<Vec<Fit>, String> {
    let (mut texts, mut fits) = (vec![], vec![]);
    for (track, lines) in tracks.iter().enumerate() {
        for passage in passages(lines, said) {
            let text = text_of(&lines[passage.clone()]);
            if text.is_empty() {
                continue;
            }
            texts.push(text);
            fits.push(Fit {
                track,
                lines: passage,
                closeness: 0.0,
            });
        }
    }
    let close = closeness(host, keys, question, &texts, cancel)?;
    for (fit, closeness) in fits.iter_mut().zip(close) {
        fit.closeness = closeness;
    }
    fits.sort_by(|a, b| b.closeness.total_cmp(&a.closeness));
    Ok(fits)
}

//! Writing down what is said in media files, with a service for that.

use ave_ai::{Cancel, Error, Keys, Model, listen};
use ave_core::transcript::Transcript;
use ave_media::{MediaError, SpeechReader, probe};
use serde::{Deserialize, Serialize};
use tempfile::TempDir;

use crate::{Host, library};

/// The name of [`Listening`] in the library, and of its key in the keychain.
pub const LISTENING: &str = "speech-to-text";
/// The name of the settings of AI models in the library.
pub const MODELS: &str = "ai";

/// Which service writes down what is said.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Listening {
    pub address: String,
    pub model: String,
    /// A code such as `en`. Empty to have it guessed.
    pub language: String,
    /// Whether it has a key of its own in the keychain.
    pub has_key: bool,
}

impl Default for Listening {
    fn default() -> Self {
        Self {
            address: "https://api.openai.com/v1".into(),
            // The only one there that tells when each word is said.
            model: "whisper-1".into(),
            language: String::new(),
            has_key: false,
        }
    }
}

impl Listening {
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
    pub fn key(&self, models: &ave_ai::Settings, keys: &dyn Keys) -> Result<String, String> {
        let own = self.has_key.then_some(LISTENING);
        key_for(&self.service(), own, models, keys).ok_or(
            "Transcribing needs an API key of OpenAI, or the address of another service. Both are in the transcription settings",
        )?
    }
}

/// An AI model at the address of another service, as both take the same key.
pub(crate) fn sibling_of<'a>(service: &Model, models: &'a ave_ai::Settings) -> Option<&'a Model> {
    let host = service.host();
    let mut models = models.models().iter().filter(|m| m.has_key);
    models.find(|m| !host.is_empty() && m.host() == host)
}

/// The key for a service: the one with the name `own`, or that of an AI model.
/// Empty if it probably needs none, and nothing if it surely does.
pub(crate) fn key_for(
    service: &Model,
    own: Option<&str>,
    models: &ave_ai::Settings,
    keys: &dyn Keys,
) -> Option<Result<String, String>> {
    let sibling = || sibling_of(service, models).map(|m| m.id.as_str());
    match own.or_else(sibling) {
        Some(name) => Some(keys.get(name)),
        None if service.host() == "api.openai.com" => None,
        None => Some(Ok(String::new())),
    }
}

/// What went wrong, for people.
pub fn explained(error: &Error) -> String {
    match error {
        Error::Failed { status: 401, .. } => {
            "The API key was not accepted. Check it in the transcription settings".into()
        }
        Error::Failed { status: 404, .. } => {
            "The service has no such model, or cannot transcribe. Check the transcription settings"
                .into()
        }
        Error::Failed { status, message } if message.contains("response_format") => {
            format!(
                "The model cannot tell when something is said. Use one that can, such as whisper-1 ({status}: {message})"
            )
        }
        Error::Failed { status, message } => {
            format!("The service answered with error {status}: {message}")
        }
        Error::Silent => "The service stopped answering".into(),
        other => other.to_string(),
    }
}

/// Writes down what is said in a file and keeps that in the library. This can
/// take many minutes. `progress` is told which share of the file is done.
pub fn transcribe(
    host: &dyn Host,
    keys: &dyn Keys,
    file: &str,
    language: Option<&str>,
    cancel: &Cancel,
    progress: &mut dyn FnMut(f64),
) -> Result<Transcript, String> {
    let (path, settings, models) = {
        let file = file.to_string();
        library(host, move |l| {
            let settings: Option<Listening> = l.setting(LISTENING)?;
            let models: Option<ave_ai::Settings> = l.setting(MODELS)?;
            Ok((l.file_path(&file), settings, models))
        })?
    };
    let settings = settings.unwrap_or_default();
    let service = settings.service();
    let language = language.unwrap_or(&settings.language).trim();
    let language = Some(language).filter(|l| !l.is_empty());

    let in_words = |e: MediaError| e.to_string();
    let folder = TempDir::new().map_err(|e| e.to_string())?;
    let sound = folder.path().join("sound.flac");
    let length = probe(&path).map_err(in_words)?.duration.max(0.001);
    let mut reader = match SpeechReader::open(&path) {
        // Nothing can be said in it, which is worth remembering.
        Err(MediaError::NoAudio(_)) => None,
        reader => Some(reader.map_err(in_words)?),
    };
    // Reading keys can ask people for permission, so only if it is needed.
    let key = match reader {
        Some(_) => settings.key(&models.unwrap_or_default(), keys)?,
        None => String::new(),
    };
    let mut transcript = Transcript::default();
    let mut number = 0;
    let go_on = || !cancel.is_cancelled();
    while let Some(reader) = &mut reader
        && let Some(part) = reader.next(&sound, go_on).map_err(in_words)?
    {
        if !part.is_silent {
            number += 1;
            let heard = listen(&service, &key, &sound, language, cancel);
            let mut heard = heard.map_err(|e| explained(&e))?;
            // Every part is heard on its own, so "A" may be someone else now.
            for segment in heard.segments.iter_mut().filter(|_| number > 1) {
                if let Some(speaker) = &mut segment.speaker {
                    *speaker += &format!(" ({number})");
                }
            }
            transcript.extend(heard, part.start);
        }
        progress((part.end / length).min(1.0));
    }
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    let file = file.to_string();
    let saved = transcript.clone();
    library(host, move |l| l.save_transcript(&file, &saved))?;
    Ok(transcript)
}

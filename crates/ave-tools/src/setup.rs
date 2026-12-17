//! Checks whether the services that people chose can be used.

use std::panic::resume_unwind;
use std::path::PathBuf;
use std::thread;

use ave_ai::{Cancel, Error, Keys, Model, Output, advice, models, try_out};
use ave_store::Library;
use serde_json::Value;

use crate::follow::{TRACKING, Tracking};
use crate::input::object;
use crate::listening::{LISTENING, Listening, MODELS, key_for};
use crate::making::{COMFY, ComfySettings, comfy_for};
use crate::meaning::{MEANING, Meaning};
use crate::paint::{PAINTING, Painting};
use crate::web::{WEB, Web, downloads_in_words, programs_folder};
use crate::{Def, Group, Toolbox};

pub const TOOLS: &[Def] = &[Def {
    name: "check_setup",
    group: Group::Editing,
    about: "Checks whether transcribing, searching by meaning, ComfyUI, pictures by Google, the web and following objects are set up and answer, and tells where people can set them up. Use it when one of them fails, or before you guide people through something that needs one.",
    input: || object(&[]),
    run: check_setup,
    label: "Check the setup",
}];

/// Something that people can set up.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Service {
    Ai,
    Listening,
    Meaning,
    Comfy,
    Painting,
    Web,
    Tracking,
}

impl Service {
    pub const ALL: [Self; 7] = [
        Self::Ai,
        Self::Listening,
        Self::Meaning,
        Self::Comfy,
        Self::Painting,
        Self::Web,
        Self::Tracking,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Ai => "AI model",
            Self::Listening => "Transcription",
            Self::Meaning => "Search by meaning",
            Self::Comfy => "ComfyUI",
            Self::Painting => "Pictures by Google",
            Self::Web => "Web",
            Self::Tracking => "Following objects",
        }
    }

    /// What does not work without it.
    pub fn purpose(self) -> &'static str {
        match self {
            Self::Ai => "Edits with you in the chat, and writes graphics",
            Self::Listening => "Writes down what is said, for captions and cutting by text",
            Self::Meaning => "Finds files and sentences by what they are about",
            Self::Comfy => "Generates videos, pictures and sound",
            Self::Painting => "Makes and changes pictures with Nano Banana",
            Self::Web => "Searches, reads pages and downloads pictures and videos",
            Self::Tracking => "Zooms that stay on something that moves",
        }
    }

    /// Where people set it up.
    fn entry(self) -> &'static str {
        match self {
            Self::Ai => "AI Models...",
            Self::Listening => "Transcription...",
            Self::Meaning => "Search by Meaning...",
            Self::Comfy => "ComfyUI...",
            Self::Painting => "Pictures by Google...",
            Self::Web => "Web...",
            Self::Tracking => "Following Objects...",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Health {
    Ready,
    /// People did not set it up, and may not need it.
    Missing,
    Broken,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Finding {
    pub health: Health,
    pub words: String,
}

/// What people chose.
#[derive(Clone)]
pub struct Setup {
    models: ave_ai::Settings,
    listening: Listening,
    meaning: Meaning,
    comfy: ComfySettings,
    workflows: usize,
    painting: Painting,
    web: Web,
    tracking: Tracking,
    /// Where the app keeps programs.
    programs: PathBuf,
}

impl Setup {
    pub fn read(library: &Library) -> ave_store::Result<Self> {
        let workflows: Vec<Value> = library.workflows()?;
        Ok(Self {
            models: library.setting(MODELS)?.unwrap_or_default(),
            listening: library.setting(LISTENING)?.unwrap_or_default(),
            meaning: library.setting(MEANING)?.unwrap_or_default(),
            comfy: library.setting(COMFY)?.unwrap_or_default(),
            workflows: workflows.len(),
            painting: library.setting(PAINTING)?.unwrap_or_default(),
            web: library.setting(WEB)?.unwrap_or_default(),
            tracking: library.setting(TRACKING)?.unwrap_or_default(),
            programs: programs_folder(library),
        })
    }

    /// Asks a service. Only the AI model and Brave are asked to do something,
    /// which is very short. This can wait for people to open the keychain.
    pub fn check(&self, service: Service, keys: &dyn Keys, cancel: &Cancel) -> Finding {
        let found = match service {
            Service::Ai => self.check_ai(keys, cancel),
            Service::Listening => {
                let own = self.listening.has_key.then_some(LISTENING);
                self.check_service(&self.listening.service(), own, keys, cancel)
            }
            Service::Meaning => {
                let own = self.meaning.has_key.then_some(MEANING);
                self.check_service(&self.meaning.service(), own, keys, cancel)
            }
            Service::Comfy => self.check_comfy(cancel),
            Service::Painting => self.check_painting(keys, cancel),
            Service::Web => self.check_web(keys, cancel),
            Service::Tracking => self.check_tracking(),
        };
        let (health, words) = match found {
            Ok(words) => (Health::Ready, words),
            Err((health, words)) => (health, words),
        };
        Finding { health, words }
    }

    fn check_ai(&self, keys: &dyn Keys, cancel: &Cancel) -> Found {
        let model = self.models.active();
        if self.models.is_untouched() {
            return Err((Health::Missing, "No model was chosen yet".into()));
        }
        let key = match model.has_key {
            true => keys.get(&model.id).map_err(broken)?,
            false => String::new(),
        };
        try_out(model, &key, cancel).map_err(|e| broken(advice(&e, model)))?;
        Ok(format!("{} answers at {}", model.model, model.host()))
    }

    /// Looks whether a service has the model, as using it would cost something.
    fn check_service(
        &self,
        service: &Model,
        own: Option<&str>,
        keys: &dyn Keys,
        cancel: &Cancel,
    ) -> Found {
        let key = key_for(service, own, &self.models, keys);
        let missing = || {
            let words = "It needs an API key of OpenAI, or the address of another service";
            (Health::Missing, words.to_string())
        };
        let key = key.ok_or_else(missing)?.map_err(broken)?;
        let (name, host) = (&service.model, service.host());
        let offers = match models(service, &key, cancel) {
            Ok(offers) => offers,
            // Small servers often have no list.
            Err(Error::Failed {
                status: 404 | 405 | 501,
                ..
            }) => {
                return Ok(format!(
                    "{host} answers, but does not tell whether it has {name}"
                ));
            }
            Err(e) => return Err(broken(advice(&e, service))),
        };
        // Some have a version behind the name.
        let is_there = |offer: &ave_ai::Offer| {
            let rest = offer.name.strip_prefix(name.as_str());
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with(':'))
        };
        match offers.iter().any(is_there) {
            true => Ok(format!("{host} answers, and has {name}")),
            false => Err(broken(format!("{host} answers, but has no model {name}"))),
        }
    }

    fn check_comfy(&self, cancel: &Cancel) -> Found {
        let is_chosen = !self.comfy.address.trim().is_empty() || self.workflows > 0;
        let comfy = comfy_for(&Default::default(), self.comfy.clone());
        let version = comfy.check(cancel).map_err(|e| match is_chosen {
            true => broken(e.to_string()),
            false => (Health::Missing, e.to_string()),
        })?;
        let answers = format!("ComfyUI {version} answers at {}", comfy.address());
        let answers = answers.replace("  ", " ");
        match self.workflows {
            0 => Err((
                Health::Missing,
                format!("{answers}, but no workflow was added yet"),
            )),
            1 => Ok(format!("{answers}, with 1 workflow")),
            n => Ok(format!("{answers}, with {n} workflows")),
        }
    }

    fn check_painting(&self, keys: &dyn Keys, cancel: &Cancel) -> Found {
        let painter = self.painting.painter(keys).map_err(broken)?;
        let missing = || (Health::Missing, "It needs an API key of Google".to_string());
        let painter = painter.ok_or_else(missing)?;
        painter.check(cancel).map_err(broken)?;
        Ok(format!("Google answers, and has {}", painter.model))
    }

    fn check_tracking(&self) -> Found {
        let tracker = self.tracking.tracker().map_err(|e| {
            let is_chosen = !self.tracking.python.trim().is_empty();
            let health = if is_chosen {
                Health::Broken
            } else {
                Health::Missing
            };
            (health, e)
        })?;
        let python = tracker.python.display();
        Ok(format!(
            "{python} has what it needs. The model {} is downloaded when it is first used",
            tracker.model
        ))
    }

    fn check_web(&self, keys: &dyn Keys, cancel: &Cancel) -> Found {
        let searcher = self.web.searcher(keys).map_err(broken)?;
        let searching = match searcher.key {
            Some(_) => {
                searcher.search("weather", 1, cancel).map_err(broken)?;
                "Brave searches"
            }
            // It allows only a few, so none is spent on this.
            None => "DuckDuckGo searches, but often refuses after a few times",
        };
        let found = self.web.downloader(&self.programs, cancel);
        match downloads_in_words(found.as_ref()) {
            Ok(words) => Ok(format!("{searching}, and {words}")),
            Err(words) => Err((Health::Missing, format!("{searching}. {words}"))),
        }
    }
}

/// How it is in words, or what is wrong with it.
type Found = Result<String, (Health, String)>;

fn broken(words: String) -> (Health, String) {
    (Health::Broken, words)
}

fn check_setup(tools: &mut Toolbox, _: Value, cancel: &Cancel) -> Result<Output, String> {
    let setup = tools.library(|l| Setup::read(l))?;
    let keys = &*tools.keys;
    // One that does not answer takes a while.
    let found: Vec<_> = thread::scope(|scope| {
        let setup = &setup;
        let check = |service| scope.spawn(move || (service, setup.check(service, keys, cancel)));
        // The model that asks this works.
        let work: Vec<_> = Service::ALL[1..].iter().copied().map(check).collect();
        let done = work.into_iter().map(|w| w.join());
        done.map(|d| d.unwrap_or_else(|e| resume_unwind(e)))
            .collect()
    });
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    let lines = found.iter().map(|(service, finding)| {
        let (name, words) = (service.name(), &finding.words);
        let how = match finding.health {
            Health::Ready => return format!("{name}: ready. {words}."),
            Health::Missing => "not set up",
            Health::Broken => "does not work",
        };
        let entry = service.entry();
        format!("{name}: {how}. {words}. Set up in the menu AI Video Editor > {entry}")
    });
    Ok(lines.collect::<Vec<_>>().join("\n").into())
}

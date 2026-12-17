//! Which models can be used, and for what.

use std::fmt;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

const LONGEST_NAME: usize = 80;

/// A model and where to find it. Its key is kept in [`Keys`](crate::Keys).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Model {
    pub id: String,
    /// What people call it.
    pub name: String,
    pub address: String,
    #[serde(default)]
    pub protocol: Protocol,
    /// What the service calls it.
    pub model: String,
    /// `None` leaves it to the service. Anthropic always decides it itself.
    #[serde(default)]
    pub temperature: Option<f64>,
    /// The most it may write, in tokens.
    #[serde(default)]
    pub max_output: Option<u32>,
    /// How long a conversation it can take, in tokens.
    #[serde(default)]
    pub context: Option<u32>,
    /// What people tell it about how to work, in every chat.
    #[serde(default)]
    pub instructions: String,
    /// Whether a key was saved, to know that without opening the keychain.
    #[serde(default)]
    pub has_key: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    /// Decided by the address.
    #[default]
    Auto,
    Anthropic,
    /// `chat/completions`, as offered by OpenAI and most others.
    Chat,
    /// The newer API of OpenAI.
    Responses,
}

impl Default for Model {
    fn default() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: "Default".into(),
            address: "http://localhost:11434/v1".into(),
            protocol: Protocol::Auto,
            model: "llama3.2".into(),
            temperature: None,
            max_output: None,
            context: None,
            instructions: String::new(),
            has_key: false,
        }
    }
}

/// What people are told when `is_address` says no.
pub const NO_ADDRESS: &str = "The address has to be one that starts with https:// or http://";

/// Whether this can be the address of a service.
pub fn is_address(text: &str) -> bool {
    let url = reqwest::Url::parse(text.trim());
    url.is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

impl Model {
    fn url(&self) -> Option<reqwest::Url> {
        reqwest::Url::parse(self.address.trim()).ok()
    }

    /// The server it is on. Empty if the address makes no sense.
    pub fn host(&self) -> String {
        let url = self.url();
        let host = url.as_ref().and_then(|u| u.host_str());
        host.unwrap_or_default().to_string()
    }

    /// Whether it runs on this computer.
    pub fn is_local(&self) -> bool {
        matches!(
            self.host().as_str(),
            "localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0"
        )
    }

    pub(crate) fn port(&self) -> Option<u16> {
        self.url()?.port_or_known_default()
    }

    /// Whether this is Anthropic itself, not another service that speaks the
    /// same protocol.
    pub(crate) fn is_anthropic(&self) -> bool {
        self.host() == "api.anthropic.com"
    }

    /// The protocol to use. Never `Auto`.
    pub(crate) fn speaks(&self) -> Protocol {
        let host = self.host();
        match self.protocol {
            Protocol::Auto if self.is_anthropic() => Protocol::Anthropic,
            Protocol::Auto if host == "openai.com" || host.ends_with(".openai.com") => {
                Protocol::Responses
            }
            Protocol::Auto => Protocol::Chat,
            chosen => chosen,
        }
    }

    /// How long a conversation may get, in tokens. The services do not say, so
    /// without a setting this is what their smallest current models take.
    pub fn room(&self) -> u64 {
        let usual = match self.speaks() {
            Protocol::Anthropic => 200_000,
            Protocol::Responses => 128_000,
            _ => 32_000,
        };
        self.context.map_or(usual, u64::from)
    }

    /// The full address of one of the service's functions. An address without
    /// a path gets the usual one.
    pub(crate) fn address_of(&self, function: &str) -> String {
        let base = self.address.trim().trim_end_matches('/');
        let is_bare = self.url().is_some_and(|u| u.path() == "/");
        let version = if is_bare { "/v1" } else { "" };
        format!("{base}{version}/{function}")
    }
}

#[derive(Debug, PartialEq)]
pub enum NameError {
    Empty,
    TooLong,
    Taken,
}

impl fmt::Display for NameError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("Enter a name"),
            Self::TooLong => write!(f, "Use at most {LONGEST_NAME} letters"),
            Self::Taken => f.write_str("Another model already has this name"),
        }
    }
}

impl std::error::Error for NameError {}

/// The models people set up. There is always at least one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(from = "Saved")]
pub struct Settings {
    models: Vec<Model>,
    active: String,
    reviewer: Option<String>,
    helper: Option<String>,
}

/// Settings as read, which may have been changed by hand.
#[derive(Deserialize)]
struct Saved {
    #[serde(default)]
    models: Vec<Model>,
    #[serde(default)]
    active: String,
    #[serde(default)]
    reviewer: Option<String>,
    #[serde(default)]
    helper: Option<String>,
}

impl From<Saved> for Settings {
    fn from(saved: Saved) -> Self {
        let mut models = saved.models;
        if models.is_empty() {
            models.push(Model::default());
        }
        let has = |id: &String| models.iter().any(|m| m.id == *id);
        let active = Some(saved.active).filter(has);
        Self {
            reviewer: saved.reviewer.filter(has),
            helper: saved.helper.filter(has),
            active: active.unwrap_or_else(|| models[0].id.clone()),
            models,
        }
    }
}

impl Default for Settings {
    fn default() -> Self {
        Saved {
            models: Vec::new(),
            active: String::new(),
            reviewer: None,
            helper: None,
        }
        .into()
    }
}

impl Settings {
    pub fn models(&self) -> &[Model] {
        &self.models
    }

    pub fn get(&self, id: &str) -> Option<&Model> {
        self.models.iter().find(|m| m.id == id)
    }

    /// The model that writes.
    pub fn active(&self) -> &Model {
        self.get(&self.active).unwrap_or(&self.models[0])
    }

    /// The model that looks at pictures. The one that writes, unless another
    /// was chosen.
    pub fn reviewer(&self) -> &Model {
        let chosen = self.reviewer.as_ref().and_then(|id| self.get(id));
        chosen.unwrap_or_else(|| self.active())
    }

    pub fn has_own_reviewer(&self) -> bool {
        self.reviewer.is_some()
    }

    /// The model that does the tasks which the AI in the chat hands over. The
    /// one that writes, unless another was chosen.
    pub fn helper(&self) -> &Model {
        let chosen = self.helper.as_ref().and_then(|id| self.get(id));
        chosen.unwrap_or_else(|| self.active())
    }

    pub fn has_own_helper(&self) -> bool {
        self.helper.is_some()
    }

    pub fn set_helper(&mut self, id: Option<&str>) {
        self.helper = id.filter(|id| self.get(id).is_some()).map(Into::into);
    }

    pub fn set_active(&mut self, id: &str) {
        if self.get(id).is_some() {
            self.active = id.into();
        }
    }

    pub fn set_reviewer(&mut self, id: Option<&str>) {
        self.reviewer = id.filter(|id| self.get(id).is_some()).map(Into::into);
    }

    /// Whether people never set up anything.
    pub fn is_untouched(&self) -> bool {
        let start = Model {
            id: self.models[0].id.clone(),
            ..Model::default()
        };
        self.models.len() == 1 && self.models[0] == start
    }

    /// The model that [`Settings::connect`] would change.
    pub fn at(&self, address: &str) -> Option<&Model> {
        let same = |m: &&Model| {
            m.address.trim().trim_end_matches('/') == address.trim().trim_end_matches('/')
        };
        let at = |m: &&Model| !self.is_untouched() && same(m);
        // The one that is used now, if there are more.
        let active = Some(self.active()).filter(at);
        active.or_else(|| self.models.iter().find(at))
    }

    /// Has a model at this address write from now on. It takes the place of one
    /// that was there, or is added. Returns its id, which its key belongs to.
    pub fn connect(&mut self, name: &str, address: &str, model: &str, has_key: bool) -> String {
        let known = self.at(address).cloned();
        let is_named = known.is_some();
        let untouched = || self.is_untouched().then(|| self.models[0].clone());
        let mut connected = Model {
            address: address.trim().into(),
            model: model.trim().into(),
            has_key,
            ..known.or_else(untouched).unwrap_or_default()
        };
        if !is_named {
            let name: String = name.chars().take(LONGEST_NAME - 5).collect();
            let names = (2..).map(|n| format!("{name} {n}"));
            let mut names = std::iter::once(name.clone()).chain(names);
            let free = names.find(|n| self.check_name(&connected.id, n).is_ok());
            connected.name = free.unwrap_or_default();
        }
        let id = connected.id.clone();
        match self.models.iter_mut().find(|m| m.id == id) {
            Some(old) => *old = connected,
            None => self.models.push(connected),
        }
        self.active.clone_from(&id);
        id
    }

    /// Adds a copy of a model, for people to change. Returns its id.
    pub fn add_copy_of(&mut self, id: &str) -> String {
        let mut copy = self.get(id).unwrap_or(self.active()).clone();
        copy.id = Uuid::new_v4().to_string();
        let base = copy.name.chars().take(LONGEST_NAME - 5).collect::<String>();
        let names = (2..).map(|n| format!("{base} {n}"));
        let free = names
            .into_iter()
            .find(|n| self.check_name(&copy.id, n).is_ok());
        copy.name = free.unwrap_or(base);
        let id = copy.id.clone();
        self.models.push(copy);
        id
    }

    /// Changes the model with the same id.
    pub fn update(&mut self, mut model: Model) -> Result<(), NameError> {
        model.name = model.name.trim().into();
        self.check_name(&model.id, &model.name)?;
        if let Some(old) = self.models.iter_mut().find(|m| m.id == model.id) {
            *old = model;
        }
        Ok(())
    }

    fn check_name(&self, id: &str, name: &str) -> Result<(), NameError> {
        let same = |m: &Model| m.id != id && m.name.to_lowercase() == name.to_lowercase();
        match name.chars().count() {
            0 => Err(NameError::Empty),
            n if n > LONGEST_NAME => Err(NameError::TooLong),
            _ if self.models.iter().any(same) => Err(NameError::Taken),
            _ => Ok(()),
        }
    }

    /// Removes a model, unless it is the active one.
    pub fn remove(&mut self, id: &str) -> bool {
        if self.active().id == id || self.get(id).is_none() {
            return false;
        }
        self.models.retain(|m| m.id != id);
        self.reviewer.take_if(|r| r == id);
        self.helper.take_if(|h| h == id);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(address: &str) -> Model {
        Model {
            address: address.into(),
            ..Model::default()
        }
    }

    #[test]
    fn the_address_decides_the_protocol() {
        for (address, protocol) in [
            ("https://api.anthropic.com", Protocol::Anthropic),
            ("https://api.openai.com/v1", Protocol::Responses),
            ("http://localhost:11434/v1", Protocol::Chat),
            ("https://notopenai.com/v1", Protocol::Chat),
            ("https://example.com/api.anthropic.com", Protocol::Chat),
            ("nonsense", Protocol::Chat),
        ] {
            assert_eq!(at(address).speaks(), protocol, "{address}");
        }
        let chosen = Model {
            protocol: Protocol::Anthropic,
            ..at("http://localhost:1")
        };
        assert_eq!(chosen.speaks(), Protocol::Anthropic);
    }

    #[test]
    fn names_of_models_are_not_addresses() {
        for address in ["https://example.com", " http://localhost:8642/v1 "] {
            assert!(is_address(address), "{address}");
        }
        for other in ["", "maker/Model-35B-GGUF:Q8_0", "llama3.2:8b", "https://"] {
            assert!(!is_address(other), "{other}");
        }
    }

    #[test]
    fn a_bare_address_gets_the_usual_path() {
        for (address, full) in [
            ("http://localhost:8080", "http://localhost:8080/v1/x"),
            ("http://localhost:8080/ ", "http://localhost:8080/v1/x"),
            (
                "https://openrouter.ai/api/v1/",
                "https://openrouter.ai/api/v1/x",
            ),
        ] {
            assert_eq!(at(address).address_of("x"), full);
        }
    }

    #[test]
    fn models_can_be_added_renamed_and_removed() {
        let mut settings = Settings::default();
        let first = settings.active().id.clone();
        assert!(!settings.remove(&first));
        let second = settings.add_copy_of(&first);
        let third = settings.add_copy_of(&first);
        let names: Vec<_> = settings.models().iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["Default", "Default 2", "Default 3"]);

        let named = |name: &str| Model {
            id: second.clone(),
            name: name.into(),
            ..at("http://a")
        };
        assert_eq!(settings.update(named(" ")), Err(NameError::Empty));
        assert_eq!(settings.update(named("default")), Err(NameError::Taken));
        assert_eq!(
            settings.update(named(&"a".repeat(81))),
            Err(NameError::TooLong)
        );
        assert_eq!(settings.update(named(" Cloud ")), Ok(()));
        assert_eq!(settings.get(&second).unwrap().name, "Cloud");

        assert_eq!(settings.reviewer().id, first);
        settings.set_reviewer(Some(&third));
        assert_eq!(settings.reviewer().id, third);
        assert_eq!(settings.helper().id, first);
        settings.set_helper(Some(&third));
        assert_eq!(settings.helper().id, third);
        assert!(settings.remove(&third));
        assert_eq!(settings.reviewer().id, first);
        assert_eq!(settings.helper().id, first);
        settings.set_active(&second);
        assert!(settings.remove(&first));
        assert_eq!(settings.models().len(), 1);
    }

    #[test]
    fn connecting_changes_what_is_there_or_adds() {
        let mut settings = Settings::default();
        let first = settings.active().id.clone();
        assert!(settings.is_untouched());
        assert_eq!(settings.at("http://localhost:11434/v1"), None);

        let cloud = "https://cloud.example/v1";
        assert_eq!(settings.connect("Cloud", cloud, "big", true), first);
        let mut tuned = settings.active().clone();
        assert_eq!((&*tuned.name, &*tuned.model), ("Cloud", "big"));
        assert!(tuned.has_key && !settings.is_untouched());
        (tuned.name, tuned.instructions) = ("Mine".into(), "Be kind".into());
        settings.update(tuned).unwrap();

        // What people chose for it stays.
        let same = settings.connect("Cloud", "https://cloud.example/v1/", "small", true);
        let active = settings.active();
        assert_eq!((same, settings.models().len()), (first.clone(), 1));
        assert_eq!((&*active.name, &*active.model), ("Mine", "small"));
        assert_eq!(active.instructions, "Be kind");

        let second = settings.connect("Mine", "http://localhost:1/v1", "x", false);
        let active = settings.active();
        assert_eq!((&active.id, &*active.name), (&second, "Mine 2"));
        assert_eq!(active.instructions, "");
        assert_eq!(settings.at(cloud).unwrap().id, first);
    }

    #[test]
    fn settings_survive_being_saved_and_damaged() {
        let mut settings = Settings::default();
        let id = settings.active().id.clone();
        settings.add_copy_of(&id);
        let saved = serde_json::to_string(&settings).unwrap();
        assert_eq!(serde_json::from_str::<Settings>(&saved).unwrap(), settings);
        let damaged: Settings = serde_json::from_str(r#"{"active":"x","reviewer":"y"}"#).unwrap();
        assert_eq!(damaged.models().len(), 1);
        assert!(!damaged.has_own_reviewer());
    }
}

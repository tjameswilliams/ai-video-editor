//! The form about a service: the one that writes down what is said, or the one
//! that tells what texts mean.

use ave_tools::{LISTENING, Listening, MEANING, Meaning};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::prelude::*;
use gpui_kit::{App, Context, Entity, EventEmitter, Subscription, Window, div, px};

use crate::ai::Ai;
use crate::finder::Finder;
use crate::listener::Listener;
use crate::theme;
use crate::widgets::{dialog, note, row};

/// What the service is for, with what uses it.
#[derive(Clone)]
pub enum Purpose {
    Listening(Entity<Listener>),
    Meaning(Entity<Finder>),
}

/// The name, address and model of a service.
type Known = (&'static str, &'static str, &'static str);

/// Services that tell when each word is said.
const LISTENERS: &[Known] = &[
    ("OpenAI", "https://api.openai.com/v1", "whisper-1"),
    (
        "Groq",
        "https://api.groq.com/openai/v1",
        "whisper-large-v3-turbo",
    ),
    (
        "A server on this computer",
        "http://localhost:8000/v1",
        "whisper-1",
    ),
];

const FINDERS: &[Known] = &[
    (
        "OpenAI",
        "https://api.openai.com/v1",
        "text-embedding-3-small",
    ),
    ("Mistral", "https://api.mistral.ai/v1", "mistral-embed"),
    (
        "Ollama on this computer",
        "http://localhost:11434/v1",
        "nomic-embed-text",
    ),
    (
        "LM Studio on this computer",
        "http://localhost:1234/v1",
        "text-embedding-nomic-embed-text-v1.5",
    ),
];

impl Purpose {
    /// The settings, where those of the other kind have no language.
    fn settings(&self, cx: &App) -> Listening {
        match self {
            Self::Listening(listener) => listener.read(cx).settings.clone(),
            Self::Meaning(finder) => {
                let settings = finder.read(cx).settings.clone();
                Listening {
                    address: settings.address,
                    model: settings.model,
                    language: String::new(),
                    has_key: settings.has_key,
                }
            }
        }
    }

    fn set_key(&self, key: &str, cx: &App) -> Result<(), String> {
        match self {
            Self::Listening(listener) => listener.read(cx).keys.set(LISTENING, key),
            Self::Meaning(finder) => finder.read(cx).keys.set(MEANING, key),
        }
    }

    fn save(&self, settings: Listening, cx: &mut App) {
        match self {
            Self::Listening(listener) => {
                listener.update(cx, |l, cx| l.set_settings(settings, cx));
            }
            Self::Meaning(finder) => {
                let settings = Meaning {
                    address: settings.address,
                    model: settings.model,
                    has_key: settings.has_key,
                };
                finder.update(cx, |f, cx| f.set_settings(settings, cx));
            }
        }
    }

    fn known(&self) -> &'static [Known] {
        match self {
            Self::Listening(_) => LISTENERS,
            Self::Meaning(_) => FINDERS,
        }
    }

    fn title(&self) -> &'static str {
        match self {
            Self::Listening(_) => "Transcription",
            Self::Meaning(_) => "Search by meaning",
        }
    }

    fn about(&self) -> &'static str {
        match self {
            Self::Listening(_) => {
                "A service writes down what is said. Only the sound is sent there. To have captions follow each word, use a model that tells when words are said, such as whisper-1."
            }
            Self::Meaning(_) => {
                "A service tells what texts are about, so that a search finds them in other words. Transcripts, descriptions of scenes, and the names, descriptions and prompts of files, are sent there when you search."
            }
        }
    }
}

const NO_KEY: &str = "None";

pub struct Closed;

pub struct ServiceForm {
    purpose: Purpose,
    ai: Entity<Ai>,
    address: Entity<InputState>,
    model: Entity<InputState>,
    language: Entity<InputState>,
    key: Entity<InputState>,
    has_key: bool,
    /// The saved key is not wanted any more.
    drops_key: bool,
    problem: Option<String>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<Closed> for ServiceForm {}

impl ServiceForm {
    pub fn new(
        purpose: Purpose,
        ai: Entity<Ai>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let settings = purpose.settings(cx);
        let mut field = |value: &str, placeholder: &'static str, masked: bool| {
            let value = value.to_string();
            cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .masked(masked)
                    .default_value(value)
            })
        };
        let key = match settings.has_key {
            true => "Saved. Type to replace it",
            false => NO_KEY,
        };
        let address = field(&settings.address, "https://...", false);
        let model = field(&settings.model, "What the service calls it", false);
        let language = field(
            &settings.language,
            "Recognized by itself, or en, de...",
            false,
        );
        let key = field("", key, true);
        let _subscriptions = vec![cx.observe(&address, |_, _, cx| cx.notify())];
        Self {
            purpose,
            ai,
            address,
            model,
            language,
            key,
            has_key: settings.has_key,
            drops_key: false,
            problem: None,
            _subscriptions,
        }
    }

    fn settings(&self, cx: &Context<Self>) -> Listening {
        let read = |input: &Entity<InputState>| input.read(cx).value().trim().to_string();
        Listening {
            address: read(&self.address),
            model: read(&self.model),
            language: read(&self.language),
            has_key: self.has_key || !read(&self.key).is_empty(),
        }
    }

    fn drop_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.drops_key |= self.has_key;
        self.has_key = false;
        self.key.update(cx, |i, cx| {
            i.set_value("", window, cx);
            i.set_placeholder(NO_KEY, window, cx);
        });
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let settings = self.settings(cx);
        let is_address =
            settings.address.starts_with("http://") || settings.address.starts_with("https://");
        self.problem = if !is_address {
            Some("The address has to start with https:// or http://".into())
        } else if settings.model.is_empty() {
            Some("Enter the model, as the service calls it".into())
        } else {
            None
        };
        if self.problem.is_some() {
            return;
        }
        let key = self.key.read(cx).value().trim().to_string();
        if (!key.is_empty() || self.drops_key)
            && let Err(e) = self.purpose.set_key(&key, cx)
        {
            self.problem = Some(e);
            return;
        }
        self.purpose.save(settings, cx);
        cx.emit(Closed);
    }

    fn services(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        let known = self.purpose.known();
        Button::new("known-services")
            .outline()
            .xsmall()
            .label("Fill in for...")
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                known.iter().fold(menu, |menu, &(name, address, model)| {
                    let this = this.clone();
                    menu.item(PopupMenuItem::new(name).on_click(move |_, window, cx| {
                        this.update(cx, |this, cx| {
                            if this.address.read(cx).value().trim() != address {
                                // Or one service would get the key of another.
                                this.drop_key(window, cx);
                            }
                            for (input, text) in [(&this.address, address), (&this.model, model)] {
                                input.update(cx, |i, cx| i.set_value(text, window, cx));
                            }
                        });
                    }))
                })
            })
    }
}

impl Render for ServiceForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(div().flex_1().child(input)))
        };
        let settings = self.settings(cx);
        let sibling = settings.sibling(&self.ai.read(cx).settings);
        let shared = sibling
            .filter(|_| !settings.has_key)
            .map(|model| format!("It uses the key of your AI model {}", model.name));
        let key = row(
            "API key",
            div()
                .child(
                    div().flex_1().child(
                        Input::new(&self.key)
                            .id("service-key")
                            .aria_label("API key")
                            .small(),
                    ),
                )
                .when(self.has_key, |row| {
                    row.child(
                        Button::new("remove-service-key")
                            .ghost()
                            .xsmall()
                            .label("Remove")
                            .accessibility_label("Remove the saved key")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.drop_key(window, cx);
                            })),
                    )
                }),
        );
        let services = self.services(cx);
        let has_language = matches!(self.purpose, Purpose::Listening(_));
        dialog(self.purpose.title(), px(460.0), |panel| {
            panel
                .child(note(theme::MUTED, self.purpose.about()))
                .child(div().flex().child(services))
                .child(text("Address", "service-address", &self.address))
                .child(text("Model", "service-model", &self.model))
                .child(key)
                .children(shared.map(|text| note(theme::MUTED, text)))
                .when(has_language, |panel| {
                    panel.child(text("Language", "service-language", &self.language))
                })
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-service")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-service")
                                .primary()
                                .small()
                                .label("Save")
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

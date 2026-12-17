//! The form to set up AI models: where they are, their keys, and which one
//! does what.

use std::collections::HashMap;

use ave_ai::{Model, NO_ADDRESS, Protocol, Settings, advice, is_address, try_out};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{AnyElement, Context, Div, Entity, EventEmitter, Window, div, px};

use crate::ai::Ai;
use crate::away::{Look, away};
use crate::model_list::{ModelList, put_in_order, with_key};
use crate::services::SERVICES;
use crate::theme;
use crate::widgets::{caption, choice, dialog, note, options, picker, row};

const NO_KEY: &str = "None";
const PROTOCOLS: [(&str, Protocol); 4] = [
    ("Automatic", Protocol::Auto),
    ("Anthropic", Protocol::Anthropic),
    ("OpenAI chat", Protocol::Chat),
    ("OpenAI responses", Protocol::Responses),
];

pub struct Closed;

pub struct AiSettings {
    ai: Entity<Ai>,
    /// Only saved at the end.
    settings: Settings,
    /// Keys that were typed. An empty one removes the saved key.
    typed: HashMap<String, String>,
    /// The model in the fields.
    shown: Model,
    name: Entity<InputState>,
    address: Entity<InputState>,
    model: Entity<InputState>,
    offers: Entity<ModelList>,
    key: Entity<InputState>,
    temperature: Entity<InputState>,
    most: Entity<InputState>,
    room: Entity<InputState>,
    instructions: Entity<TextareaState>,
    problem: Option<String>,
    trial: Trial,
}

enum Trial {
    None,
    Running(#[expect(dead_code, reason = "it is only kept")] Look),
    Done(Result<(), String>),
}

impl EventEmitter<Closed> for AiSettings {}

impl AiSettings {
    pub fn new(ai: Entity<Ai>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let settings = ai.read(cx).settings.clone();
        let instructions = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 5)
                .placeholder("What it should always know or do in the chat, such as your style")
        });
        let mut field = |placeholder: &'static str, masked: bool| {
            cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .masked(masked)
            })
        };
        let (name, address) = (field("Name", false), field("https://...", false));
        let (key, temperature) = (field("", true), field("Standard", false));
        let (most, room) = (field("Standard", false), field("Standard", false));
        let model = field("What the service calls it", false);
        let mut this = Self {
            offers: cx.new(|cx| ModelList::new(model.clone(), cx)),
            model,
            room,
            instructions,
            shown: settings.active().clone(),
            name,
            address,
            key,
            temperature,
            most,
            ai,
            settings,
            typed: HashMap::new(),
            problem: None,
            trial: Trial::None,
        };
        this.show(this.shown.clone(), window, cx);
        this
    }

    /// Puts a model in the fields.
    fn show(&mut self, model: Model, window: &mut Window, cx: &mut Context<Self>) {
        self.trial = Trial::None;
        self.offers.update(cx, ModelList::close);
        self.problem = None;
        let typed = self.typed.get(&model.id).cloned().unwrap_or_default();
        let key = if model.has_key {
            "Saved. Type to replace it"
        } else {
            NO_KEY
        };
        let temperature = model.temperature.map(|t| t.to_string());
        let most = model.max_output.map(|m| m.to_string());
        let room = model.context.map(|m| m.to_string());
        for (input, text) in [
            (&self.name, model.name.clone()),
            (&self.address, model.address.clone()),
            (&self.model, model.model.clone()),
            (&self.key, typed),
            (&self.temperature, temperature.unwrap_or_default()),
            (&self.most, most.unwrap_or_default()),
            (&self.room, room.unwrap_or_default()),
        ] {
            input.update(cx, |i, cx| i.set_value(text, window, cx));
        }
        let instructions = model.instructions.clone();
        self.instructions
            .update(cx, |i, cx| i.set_value(instructions, window, cx));
        self.key
            .update(cx, |i, cx| i.set_placeholder(key, window, cx));
        self.shown = model;
        cx.notify();
    }

    /// Reads the fields into the settings. Returns whether they make sense.
    fn keep(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        cx.notify();
        put_in_order(&self.address, &self.model, window, cx);
        let read = |input: &Entity<InputState>| input.read(cx).value().trim().to_string();
        let temperature = read(&self.temperature).replace(',', ".");
        let most = read(&self.most);
        let room = read(&self.room);
        let mut model = Model {
            context: room.parse().ok(),
            instructions: self.instructions.read(cx).value().trim().into(),
            name: read(&self.name),
            address: read(&self.address),
            model: read(&self.model),
            temperature: temperature.parse().ok(),
            max_output: most.parse().ok(),
            ..self.shown.clone()
        };
        let fits = |t: f64| (0.0..=2.0).contains(&t);
        let problem = if !is_address(&model.address) {
            Some(NO_ADDRESS)
        } else if model.model.is_empty() {
            Some("Enter the model, as the service calls it")
        } else if !temperature.is_empty() && !model.temperature.is_some_and(fits) {
            Some("The temperature is a number from 0 to 2")
        } else if !most.is_empty() && model.max_output.is_none_or(|m| m < 1000) {
            Some("The longest answer is a number of tokens, at least 1000")
        } else if !room.is_empty() && model.context.is_none_or(|m| m < 4000) {
            Some("The longest chat is a number of tokens, at least 4000")
        } else {
            None
        };
        if let Some(problem) = problem {
            self.problem = Some(problem.into());
            return false;
        }
        let key = read(&self.key);
        if !key.is_empty() {
            self.typed.insert(model.id.clone(), key);
            model.has_key = true;
        } else if self.typed.get(&model.id).is_some_and(|k| !k.is_empty()) {
            // Typed and taken away again, so it stays as it was.
            self.typed.remove(&model.id);
            let saved = self.ai.read(cx).settings.get(&model.id);
            model.has_key = saved.is_some_and(|m| m.has_key);
        }
        if let Err(e) = self.settings.update(model.clone()) {
            self.problem = Some(e.to_string());
            return false;
        }
        model.name = model.name.trim().into();
        self.shown = model;
        self.problem = None;
        true
    }

    fn select(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.keep(window, cx)
            && let Some(model) = self.settings.get(id).cloned()
        {
            self.show(model, window, cx);
        }
    }

    /// Adds a model like the one shown, with the same key.
    fn add(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(window, cx) {
            return;
        }
        let from = self.shown.clone();
        let id = self.settings.add_copy_of(&from.id);
        if from.has_key && !self.typed.contains_key(&from.id) {
            match self.ai.read(cx).keys.get(&from.id) {
                Ok(key) => _ = self.typed.insert(id.clone(), key),
                Err(e) => self.problem = Some(e),
            }
        } else if let Some(key) = self.typed.get(&from.id).cloned() {
            self.typed.insert(id.clone(), key);
        }
        self.select(&id, window, cx);
    }

    fn remove(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let id = self.shown.id.clone();
        if self.settings.remove(&id) {
            self.typed.remove(&id);
            self.show(self.settings.active().clone(), window, cx);
        }
    }

    /// Forgets the key of the model shown.
    fn drop_key(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.typed.insert(self.shown.id.clone(), String::new());
        self.shown.has_key = false;
        self.key.update(cx, |i, cx| {
            i.set_value("", window, cx);
            i.set_placeholder(NO_KEY, window, cx);
        });
        cx.notify();
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(window, cx) {
            return;
        }
        let keys = self.ai.read(cx).keys.clone();
        let old = &self.ai.read(cx).settings;
        let gone = old.models().iter().filter(|m| m.has_key);
        let gone = gone.filter(|m| self.settings.get(&m.id).is_none());
        let gone: Vec<_> = gone.map(|m| (m.id.clone(), String::new())).collect();
        for (id, key) in self
            .typed
            .iter()
            .map(|(a, b)| (a.clone(), b.clone()))
            .chain(gone)
        {
            if let Err(e) = keys.set(&id, &key) {
                self.problem = Some(e);
                return;
            }
        }
        let settings = self.settings.clone();
        self.ai.update(cx, |ai, cx| ai.set_settings(settings, cx));
        cx.emit(Closed);
    }

    /// Asks the model shown something short, to see whether it answers.
    fn try_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(window, cx) {
            return;
        }
        let keys = self.ai.read(cx).keys.clone();
        let (model, typed) = (self.shown.clone(), self.typed.get(&self.shown.id).cloned());
        let work = move |cancel: &_| {
            let access = with_key(model, typed, &*keys)?;
            let answer = try_out(&access.model, &access.key, cancel);
            answer.map_err(|e| advice(&e, &access.model))
        };
        let done = |this: &mut Self, answer, _: &mut Window, _: &mut Context<Self>| {
            this.trial = Trial::Done(answer);
        };
        self.trial = Trial::Running(away(work, done, window, cx));
    }

    /// Shows which models the service has.
    fn show_offers(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        put_in_order(&self.address, &self.model, window, cx);
        self.problem = None;
        let model = Model {
            address: self.address.read(cx).value().trim().into(),
            ..self.shown.clone()
        };
        if !is_address(&model.address) {
            self.problem = Some(NO_ADDRESS.into());
            self.offers.update(cx, ModelList::close);
            cx.notify();
            return;
        }
        let typed = self.key.read(cx).value().trim().to_string();
        let saved = self.ai.read(cx).settings.get(&model.id);
        let is_other = saved.is_none_or(|saved| saved.host() != model.host());
        let key = match self.typed.get(&model.id) {
            _ if !typed.is_empty() => Some(typed),
            Some(key) => Some(key.clone()),
            // The saved key is for another service.
            None if is_other => Some(String::new()),
            None => None,
        };
        let keys = self.ai.read(cx).keys.clone();
        self.offers
            .update(cx, |o, cx| o.look(model, key, keys, window, cx));
        cx.notify();
    }

    fn list(&self, cx: &mut Context<Self>) -> Div {
        let models = self.settings.models().iter().enumerate().map(|(i, model)| {
            let id = model.id.clone();
            choice(Button::new(("ai-model", i)), id == self.shown.id)
                .small()
                .w_full()
                .label(model.name.clone())
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.select(&id, window, cx);
                }))
        });
        let models: Vec<_> = models.collect();
        div()
            .flex_none()
            .w(px(150.0))
            .flex()
            .flex_col()
            .gap_1()
            .children(models)
            .child(
                Button::new("add-ai-model")
                    .ghost()
                    .small()
                    .icon(IconName::Plus)
                    .label("Add")
                    .tooltip("Add another, starting as a copy of this one")
                    .on_click(cx.listener(|this, _, window, cx| this.add(window, cx))),
            )
    }

    fn services(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        Button::new("ai-service")
            .outline()
            .xsmall()
            .label("Fill in for...")
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                SERVICES.iter().fold(menu, |menu, known| {
                    let (address, model) = (known.address, known.model);
                    let this = this.clone();
                    menu.item(
                        PopupMenuItem::new(known.name).on_click(move |_, window, cx| {
                            this.update(cx, |this, cx| {
                                let now = this.address.read(cx).value();
                                if now.trim() != address {
                                    // Or one service would get the key of another.
                                    this.drop_key(window, cx);
                                }
                                let mut set = |input: &Entity<InputState>, text: &'static str| {
                                    input.update(cx, |i, cx| i.set_value(text, window, cx));
                                };
                                set(&this.address, address);
                                set(&this.model, model);
                                this.shown.protocol = Protocol::Auto;
                                this.offers.update(cx, ModelList::close);
                                cx.notify();
                            });
                        }),
                    )
                })
            })
    }

    fn protocols(&self, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity();
        let now = Some(&self.shown.protocol);
        let all = options(&PROTOCOLS);
        picker(
            "ai-protocol",
            "Protocol",
            all,
            now,
            move |protocol, _, cx| {
                this.update(cx, |this, cx| {
                    this.shown.protocol = protocol;
                    cx.notify();
                });
            },
        )
    }

    fn fields(&self, cx: &mut Context<Self>) -> Div {
        let id = self.shown.id.clone();
        let is_active = self.settings.active().id == id;
        let looks = self.settings.has_own_reviewer() && self.settings.reviewer().id == id;
        let helps = self.settings.has_own_helper() && self.settings.helper().id == id;
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(input))
        };
        let (reviewer, helper) = (id.clone(), id.clone());
        let offers = self.offers.read(cx).is_open().then(|| self.offers.clone());
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap_2()
            .child(text("Name", "ai-name", &self.name))
            .child(row("Service", div().child(self.services(cx))))
            .child(text("Address", "ai-address", &self.address))
            .child(
                text("Model", "ai-model-name", &self.model).child(
                    Button::new("show-ai-models")
                        .ghost()
                        .xsmall()
                        .label("Show")
                        .tooltip("Asks the service which models it has")
                        .accessibility_label("Show the models of the service")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.show_offers(window, cx);
                        })),
                ),
            )
            .children(offers)
            .child(
                text("API key", "ai-key", &self.key).when(self.shown.has_key, |row| {
                    row.child(
                        Button::new("forget-key")
                            .ghost()
                            .xsmall()
                            .label("Forget")
                            .accessibility_label("Forget the API key")
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.drop_key(window, cx);
                            })),
                    )
                }),
            )
            .child(row("Protocol", div().child(self.protocols(cx))))
            .child(text("Temperature", "ai-temperature", &self.temperature))
            .child(text("Longest answer", "ai-most", &self.most))
            .child(text("Longest chat", "ai-room", &self.room))
            .child(row(
                "Instructions",
                div().child(
                    Textarea::new(&self.instructions)
                        .aria_label("Instructions")
                        .small(),
                ),
            ))
            .child(row(
                "Used for",
                div()
                    .child(
                        choice(Button::new("ai-writes"), is_active)
                            .xsmall()
                            .label("Writing")
                            .tooltip("Chats with you, and writes graphics")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.settings.set_active(&id);
                                cx.notify();
                            })),
                    )
                    .child(
                        choice(Button::new("ai-looks"), looks)
                            .xsmall()
                            .label("Looking")
                            .tooltip(
                                "Looks at the results. It has to understand pictures. \
                                 If none is chosen, the one that writes does it",
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let chosen = (!looks).then_some(reviewer.as_str());
                                this.settings.set_reviewer(chosen);
                                cx.notify();
                            })),
                    )
                    .child(
                        choice(Button::new("ai-helps"), helps)
                            .xsmall()
                            .label("Helping")
                            .tooltip(
                                "Does larger tasks that the AI in the chat hands over, such as \
                                 making a shot. If none is chosen, the one that writes does it",
                            )
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let chosen = (!helps).then_some(helper.as_str());
                                this.settings.set_helper(chosen);
                                cx.notify();
                            })),
                    ),
            ))
    }
}

impl Render for AiSettings {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let trial = match &self.trial {
            Trial::None => None,
            Trial::Running(_) => Some(note(theme::MUTED, "Waiting for an answer...")),
            Trial::Done(Ok(())) => Some(note(theme::AUDIO, "It works")),
            Trial::Done(Err(e)) => Some(note(theme::PLAYHEAD, e.clone())),
        };
        let can_remove = self.settings.active().id != self.shown.id;
        let (list, fields) = (self.list(cx), self.fields(cx));
        dialog("AI models", px(620.0), |panel| {
            panel
                .child(div().flex().gap_4().child(list).child(fields))
                .child(caption(
                    "Keys are kept in the keychain of this computer, not in the library.",
                ))
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .children(trial)
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            Button::new("remove-ai-model")
                                .ghost()
                                .small()
                                .label("Remove")
                                .disabled(!can_remove)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.remove(window, cx);
                                })),
                        )
                        .child(
                            Button::new("try-ai-model")
                                .outline()
                                .small()
                                .label("Try it")
                                .tooltip("Sends one very short question")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.try_out(window, cx);
                                })),
                        )
                        .child(div().flex_1())
                        .child(
                            Button::new("cancel-ai-settings")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-ai-settings")
                                .primary()
                                .small()
                                .label("Save")
                                .on_click(cx.listener(|this, _, window, cx| this.save(window, cx))),
                        ),
                )
        })
    }
}

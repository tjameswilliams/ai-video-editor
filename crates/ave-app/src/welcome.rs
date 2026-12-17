//! What people see first: connecting an AI, and something to start with.

use ave_ai::{Model, NO_ADDRESS, advice, is_address, try_out};
use gpui_kit::assets::IconName;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{Disableable, Sizable, TITLE_BAR_HEIGHT};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Div, Entity, EventEmitter, FontWeight, Subscription, TestSupportExt, Window, div, px,
    rgb,
};

use crate::ai::Ai;
use crate::away::{Look, away};
use crate::model_list::{ModelList, put_in_order, with_key};
use crate::services::{Known, SERVICES};
use crate::starters::{STARTERS, Starter};
use crate::theme;
use crate::widgets::{caption, card, note, row};

/// Whether people saw this before, in the settings of the library.
pub const WELCOMED: &str = "welcomed";

pub enum Event {
    /// People want to look around by themselves.
    Closed,
    Start(&'static Starter),
}

#[derive(Clone, Copy)]
enum Step {
    Services,
    Connect(&'static Known),
    Starters,
}

enum Trial {
    None,
    Running(#[expect(dead_code, reason = "it is only kept")] Look),
    Failed(String),
}

pub struct Welcome {
    ai: Entity<Ai>,
    step: Step,
    address: Entity<InputState>,
    key: Entity<InputState>,
    model: Entity<InputState>,
    offers: Entity<ModelList>,
    trial: Trial,
    /// What cannot be right in the fields.
    problem: Option<String>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<Event> for Welcome {}

impl Welcome {
    pub fn new(ai: Entity<Ai>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut field = |placeholder: &'static str, masked: bool| {
            cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(placeholder)
                    .masked(masked)
            })
        };
        let address = field("https://...", false);
        let key = field("", true);
        let model = field("What the service calls it", false);
        let entered = |this: &mut Self,
                       _: &Entity<InputState>,
                       event: &InputEvent,
                       window: &mut Window,
                       cx: &mut Context<Self>| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.connect(window, cx);
            }
        };
        let fields = [&address, &key, &model];
        let mut _subscriptions: Vec<_> = fields
            .map(|field| cx.subscribe_in(field, window, entered))
            .into();
        // Where things are sent depends on it.
        _subscriptions.push(cx.observe(&address, |_, _, cx| cx.notify()));
        let is_new = ai.read(cx).settings.is_untouched();
        Self {
            ai,
            step: if is_new {
                Step::Services
            } else {
                Step::Starters
            },
            offers: cx.new(|cx| ModelList::new(model.clone(), cx)),
            address,
            key,
            model,
            trial: Trial::None,
            problem: None,
            _subscriptions,
        }
    }

    fn go_to(&mut self, step: Step, cx: &mut Context<Self>) {
        self.step = step;
        self.trial = Trial::None;
        self.problem = None;
        self.offers.update(cx, ModelList::close);
        cx.notify();
    }

    fn choose(&mut self, known: &'static Known, window: &mut Window, cx: &mut Context<Self>) {
        self.go_to(Step::Connect(known), cx);
        let before = self.ai.read(cx).settings.at(known.address).cloned();
        let has_key = before.as_ref().is_some_and(|m| m.has_key);
        let model = before.map_or(known.model.to_string(), |m| m.model);
        for (field, text) in [
            (&self.address, known.address.to_string()),
            (&self.key, String::new()),
            (&self.model, model),
        ] {
            field.update(cx, |f, cx| f.set_value(text, window, cx));
        }
        let hint = match (has_key, known.needs_key) {
            (true, _) => "Saved. Type to replace it",
            (false, true) => "Paste it here",
            (false, false) => "None",
        };
        self.key
            .update(cx, |key, cx| key.set_placeholder(hint, window, cx));
        let first = match known {
            _ if known.address.is_empty() => &self.address,
            _ if known.needs_key => &self.key,
            _ => &self.model,
        };
        first.update(cx, |f, cx| f.focus(window, cx));
        if known.is_local() {
            self.show_offers(window, cx);
        }
    }

    /// The model in the fields, and the key if one was typed.
    fn typed(&self, cx: &Context<Self>) -> (Model, Option<String>) {
        let read = |field: &Entity<InputState>| field.read(cx).value().trim().to_string();
        let address = read(&self.address);
        let before = self.ai.read(cx).settings.at(&address).cloned();
        let key = read(&self.key);
        let model = Model {
            address,
            model: read(&self.model),
            ..before.unwrap_or_default()
        };
        (model, Some(key).filter(|k| !k.is_empty()))
    }

    fn show_offers(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        put_in_order(&self.address, &self.model, window, cx);
        self.problem = None;
        let (model, key) = self.typed(cx);
        if !is_address(&model.address) {
            self.refuse_address(cx);
            return;
        }
        let keys = self.ai.read(cx).keys.clone();
        self.offers
            .update(cx, |o, cx| o.look(model, key, keys, window, cx));
        cx.notify();
    }

    fn refuse_address(&mut self, cx: &mut Context<Self>) {
        self.problem = Some(NO_ADDRESS.into());
        self.offers.update(cx, ModelList::close);
        cx.notify();
    }

    /// Asks the model something short, and goes on if it answers.
    fn connect(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Step::Connect(known) = self.step else {
            return;
        };
        cx.notify();
        self.trial = Trial::None;
        put_in_order(&self.address, &self.model, window, cx);
        let (model, key) = self.typed(cx);
        if !is_address(&model.address) {
            self.refuse_address(cx);
            return;
        }
        let problem = if known.needs_key && key.is_none() && !model.has_key {
            Some("Paste your API key first")
        } else if model.model.is_empty() {
            Some("Choose a model first")
        } else {
            None
        };
        self.problem = problem.map(Into::into);
        if self.problem.is_some() {
            return;
        }
        let keys = self.ai.read(cx).keys.clone();
        let work = move |cancel: &_| {
            let access = with_key(model, key, &*keys)?;
            let answer = try_out(&access.model, &access.key, cancel);
            answer.map_err(|e| advice(&e, &access.model))
        };
        let done =
            |this: &mut Self, answer, window: &mut Window, cx: &mut Context<Self>| match answer {
                Ok(()) => this.save(window, cx),
                Err(e) => this.trial = Trial::Failed(e),
            };
        self.trial = Trial::Running(away(work, done, window, cx));
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Step::Connect(known) = self.step else {
            return;
        };
        let (model, key) = self.typed(cx);
        let name = match known.address {
            "" => model.host(),
            _ => known.name.into(),
        };
        let has_key = key.is_some() || model.has_key;
        let mut settings = self.ai.read(cx).settings.clone();
        let id = settings.connect(&name, &model.address, &model.model, has_key);
        if let Some(key) = key
            && let Err(e) = self.ai.read(cx).keys.set(&id, &key)
        {
            self.trial = Trial::None;
            self.problem = Some(e);
            cx.notify();
            return;
        }
        self.ai.update(cx, |ai, cx| ai.set_settings(settings, cx));
        self.key.update(cx, |k, cx| k.set_value("", window, cx));
        self.go_to(Step::Starters, cx);
    }

    fn services(&self, cx: &mut Context<Self>) -> Div {
        let cards = SERVICES.iter().enumerate().map(|(i, known)| {
            let icon = match known {
                _ if known.address.is_empty() => IconName::Plug,
                _ if known.is_local() => IconName::Laptop,
                _ => IconName::Cloud,
            };
            card(("service", i), Some(icon), known.name, known.about)
                .w(px(308.0))
                .on_click(cx.listener(move |this, _, window, cx| this.choose(known, window, cx)))
                .test_support()
        });
        let cards: Vec<_> = cards.collect();
        div()
            .flex()
            .flex_col()
            .gap_4()
            .child(div().flex().flex_wrap().gap_2().children(cards))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(caption(
                        "Everything but the AI works without this. You can do it later in the menu AI Video Editor.",
                    ))
                    .child(self.leave("Start without AI", cx)),
            )
    }

    fn leave(&self, label: &'static str, cx: &mut Context<Self>) -> Button {
        Button::new("leave-welcome")
            .ghost()
            .small()
            .label(label)
            .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed)))
    }

    fn fields(&self, known: &'static Known, cx: &mut Context<Self>) -> Div {
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(input))
        };
        let offers = self.offers.read(cx).is_open().then(|| self.offers.clone());
        let is_trying = matches!(self.trial, Trial::Running(_));
        let trial = match &self.trial {
            Trial::None => None,
            Trial::Running(_) => Some(note(theme::MUTED, "Waiting for an answer...")),
            Trial::Failed(e) => Some(note(theme::PLAYHEAD, e.clone())),
        };
        let page = match known.needs_key {
            true => "Get an API key",
            false => "Open its website",
        };
        let privacy = match self.typed(cx).0.is_local() {
            true => "It runs on this computer, so nothing that you ask is sent anywhere else.",
            false => {
                "What you ask, and pictures of your project when the AI looks at it, are sent to this service. Your key is kept in the keychain of this computer."
            }
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(
                div()
                    .p_3()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap_2()
                    .bg(rgb(theme::PANEL))
                    .border_1()
                    .border_color(rgb(theme::LINE))
                    .rounded(px(6.0))
                    .child(div().w_full().child(known.how))
                    .when(!known.page.is_empty(), |panel| {
                        panel.child(
                            Button::new("service-page")
                                .outline()
                                .small()
                                .label(page)
                                .on_click(cx.listener(|_, _, _, cx| cx.open_url(known.page))),
                        )
                    }),
            )
            .child(text("Address", "welcome-address", &self.address))
            .child(text("API key", "welcome-key", &self.key))
            .child(
                text("Model", "welcome-model", &self.model).child(
                    Button::new("show-models")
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
            .child(caption(privacy))
            .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
            .children(trial)
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        Button::new("back-to-services")
                            .ghost()
                            .small()
                            .label("Back")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.go_to(Step::Services, cx);
                            })),
                    )
                    .child(div().flex_1())
                    .when(matches!(self.trial, Trial::Failed(_)), |bar| {
                        bar.child(
                            Button::new("save-anyway")
                                .ghost()
                                .small()
                                .label("Save anyway")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.save(window, cx);
                                })),
                        )
                    })
                    .child(
                        Button::new("connect-service")
                            .primary()
                            .small()
                            .label("Connect")
                            .tooltip("Sends one very short question")
                            .disabled(is_trying)
                            .on_click(cx.listener(|this, _, window, cx| this.connect(window, cx))),
                    ),
            )
    }

    fn starters(&self, cx: &mut Context<Self>) -> Div {
        let cards = STARTERS.iter().enumerate().map(|(i, starter)| {
            card(
                ("starter", i),
                Some(starter.icon),
                starter.title,
                starter.about,
            )
            .on_click(cx.listener(move |_, _, _, cx| cx.emit(Event::Start(starter))))
            .test_support()
        });
        let cards: Vec<_> = cards.collect();
        div()
            .flex()
            .flex_col()
            .gap_4()
            .child(div().flex().flex_col().gap_2().children(cards))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .child(
                        Button::new("other-service")
                            .ghost()
                            .small()
                            .label("Connect another AI")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.go_to(Step::Services, cx);
                            })),
                    )
                    .child(self.leave("Look around first", cx)),
            )
    }
}

impl Render for Welcome {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (title, about, content) = match self.step {
            Step::Services => (
                "Welcome to AI Video Editor".to_string(),
                "Who should run the AI? It edits with you in a chat and makes graphics for you."
                    .to_string(),
                self.services(cx),
            ),
            Step::Connect(known) => (
                match known.address {
                    "" => "Connect to another service".into(),
                    _ => format!("Connect to {}", known.name),
                },
                known.about.into(),
                self.fields(known, cx),
            ),
            Step::Starters => (
                "What do you want to make first?".into(),
                format!(
                    "Each of these makes a project, and {} takes you through it in the chat.",
                    self.ai.read(cx).settings.active().model
                ),
                self.starters(cx),
            ),
        };
        div()
            .absolute()
            .top(TITLE_BAR_HEIGHT)
            .left_0()
            .right_0()
            .bottom_0()
            .occlude()
            .bg(rgb(theme::APP))
            .child(
                div()
                    .id("welcome")
                    .test_support()
                    .size_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .items_center()
                    .px_6()
                    .py(px(48.0))
                    .child(
                        div()
                            .flex_none()
                            .w(px(624.0))
                            .flex()
                            .flex_col()
                            .gap_6()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_xl()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .child(title),
                                    )
                                    .child(div().text_color(rgb(theme::MUTED)).child(about)),
                            )
                            .child(content),
                    ),
            )
    }
}

//! The forms to describe a new graphic for the AI, and to edit its script.

use ave_core::model::{Id, Timeline};
use ave_graphics::script::{self, SCRIPT, SOURCE};
use ave_graphics::{Properties, graphic_of};
use ave_tools::size_in;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{
    Editor, EditorState, InputEvent, InputState, Textarea, TextareaState,
};
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Entity, EventEmitter, SharedString, Subscription, TestSupportExt, Window, div, px, rgb,
};

use crate::ai::{Ai, Target, Wish};
use crate::session::{Session, frame_start};
use crate::theme;
use crate::widgets::{caption, dialog, number_box};

const SECONDS: f64 = 5.0;
const LONGEST: f64 = 600.0;

pub enum Event {
    Closed,
    /// People want to choose another model first.
    Settings,
}

pub struct AiForm {
    session: Entity<Session>,
    ai: Entity<Ai>,
    request: Entity<TextareaState>,
    seconds: Entity<InputState>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<Event> for AiForm {}

impl AiForm {
    pub fn new(
        session: Entity<Session>,
        ai: Entity<Ai>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let request = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(5, 12)
                .placeholder("A counter that goes up to 12,480 with a small chart of the months below it, dark with cyan")
        });
        let seconds = cx.new(|cx| InputState::new(window, cx).default_value(SECONDS.to_string()));
        let typed = cx.subscribe(&request, |this, _, event, cx| match event {
            InputEvent::PressEnter {
                secondary: true, ..
            } => this.start(cx),
            _ => cx.notify(),
        });
        let changed = cx.observe(&ai, |_, _, cx| cx.notify());
        let this = Self {
            session,
            ai,
            request,
            seconds,
            _subscriptions: vec![typed, changed],
        };
        this.focus(window, cx);
        this
    }

    pub fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.request.update(cx, |r, cx| r.focus(window, cx));
    }

    fn start(&mut self, cx: &mut Context<Self>) {
        let request = self.request.read(cx).value().trim().to_string();
        if request.is_empty() || self.ai.read(cx).is_working() {
            return;
        }
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let text = self.seconds.read(cx).value().replace(',', ".");
        let seconds: Option<f64> = text.trim().parse().ok();
        let seconds = seconds.filter(|s| (0.5..=LONGEST).contains(s));
        let wish = Wish {
            project: open.id.clone(),
            request,
            target: Target::New {
                start: frame_start(&open.timeline, open.player.position()),
                seconds: seconds.unwrap_or(SECONDS),
            },
        };
        self.ai.update(cx, |ai, cx| ai.start(wish, cx));
        cx.emit(Event::Closed);
    }
}

impl Render for AiForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ai = self.ai.read(cx);
        let model = ai.settings.active();
        let writer = format!("Written by {} ({})", model.name, model.model);
        let reviews = ai.reviews;
        let is_empty = self.request.read(cx).value().trim().is_empty();
        let is_working = ai.is_working();
        dialog("Graphic with AI", px(480.0), |panel| {
            panel
                .child(caption("What should it show, and how should it look?"))
                .child(
                    div().id("ai-request").test_support().child(
                        Textarea::new(&self.request)
                            .aria_label("Description")
                            .small(),
                    ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(number_box(&self.seconds, "ai-seconds", "Seconds"))
                        .child(caption("seconds long, from the playhead")),
                )
                .child(
                    Checkbox::new("ai-reviews")
                        .label("Have the AI look at the result and improve it once")
                        .small()
                        .checked(reviews)
                        .on_click(cx.listener(|this, on: &bool, _, cx| {
                            this.ai.update(cx, |ai, cx| ai.set_reviews(*on, cx));
                        })),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(caption(writer).min_w_0().truncate())
                        .child(
                            Button::new("open-ai-settings")
                                .ghost()
                                .xsmall()
                                .label("AI settings...")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Settings))),
                        ),
                )
                .when(is_working, |p| {
                    p.child(caption("The AI is still busy with another graphic"))
                })
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .pt_1()
                        .child(
                            Button::new("cancel-ai-form")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
                        )
                        .child(
                            Button::new("write-graphic")
                                .primary()
                                .small()
                                .label("Write it")
                                .tooltip("Command Return")
                                .disabled(is_empty || is_working)
                                .on_click(cx.listener(|this, _, _, cx| this.start(cx))),
                        ),
                )
        })
    }
}

/// Shows the script of a graphic, to read or change by hand.
pub struct ScriptForm {
    session: Entity<Session>,
    graphic: Id,
    source: Entity<EditorState>,
    problem: Option<String>,
}

pub struct Closed;

impl EventEmitter<Closed> for ScriptForm {}

impl ScriptForm {
    /// Nothing if it is not a graphic with a script.
    pub fn new(
        session: Entity<Session>,
        graphic: &str,
        window: &mut Window,
        cx: &mut gpui_kit::App,
    ) -> Option<Entity<Self>> {
        let timeline = session.read(cx).open.as_ref()?.timeline.clone();
        let overlay = timeline.overlay(graphic)?;
        let source = overlay.properties.get(SOURCE)?.as_str()?.to_string();
        Some(cx.new(|cx| {
            let source = cx.new(|cx| EditorState::new(window, cx).default_value(source));
            source.update(cx, |s, cx| s.focus(window, cx));
            Self {
                session,
                graphic: graphic.into(),
                source,
                problem: None,
            }
        }))
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let source = self.source.read(cx).value().to_string();
        let open = self.session.read(cx).open.as_ref();
        let Some(timeline) = open.map(|o| o.timeline.clone()) else {
            return;
        };
        let Some(overlay) = timeline.overlay(&self.graphic) else {
            self.problem = Some("This graphic is no longer in the project".into());
            return;
        };
        let size = size_in(&timeline, &overlay.first_spot().placement);
        let properties = with_source(&overlay.properties, &source);
        if let Err(e) = script::check(&source, &properties, overlay.whole(), size) {
            self.problem = Some(e.to_string());
            return;
        }
        let graphic = self.graphic.clone();
        let change =
            move |t: &mut Timeline| t.change_overlay(&graphic, |o| o.properties = properties);
        let saved = self.session.update(cx, |s, cx| {
            s.edit("Edit script", change, cx).ok_or(s.problem.clone())
        });
        match saved {
            Ok(()) => cx.emit(Closed),
            Err(problem) => self.problem = problem,
        }
    }
}

/// Puts another script in, and the settings that are new in it.
fn with_source(properties: &Properties, source: &str) -> Properties {
    let mut properties = properties.clone();
    properties.insert(SOURCE.into(), source.into());
    let start = graphic_of(SCRIPT, &properties).map(|g| g.start());
    for (key, value) in start.into_iter().flatten() {
        properties.entry(key).or_insert(value);
    }
    properties
}

impl Render for ScriptForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        dialog("Script", px(820.0), |panel| {
            panel
                .child(
                    div().id("script").test_support().child(
                        Editor::new(&self.source)
                            .aria_label("Script")
                            .text_xs()
                            .h(px(440.0)),
                    ),
                )
                .children(self.problem.clone().map(|problem| {
                    div()
                        .text_xs()
                        .text_color(rgb(theme::PLAYHEAD))
                        .child(SharedString::from(problem))
                }))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-script")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-script")
                                .primary()
                                .small()
                                .label("Save")
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

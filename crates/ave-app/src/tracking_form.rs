//! The form about following objects: which Python does it, and with what model.

use ave_connect::{TRACKING_MODEL, TRACKING_SETUP, Tracker};
use ave_tools::{TRACKING, Tracking};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{ClipboardItem, Context, Entity, EventEmitter, Window, div, px, rgb};

use crate::away::{Look, away};
use crate::session::Session;
use crate::theme;
use crate::widgets::{dialog, note, row};

pub struct Closed;

enum State {
    Asking(#[expect(dead_code, reason = "it is only kept")] Look),
    Found(Tracker),
    Missing(String),
}

pub struct TrackingForm {
    session: Entity<Session>,
    python: Entity<InputState>,
    model: Entity<InputState>,
    state: State,
}

impl EventEmitter<Closed> for TrackingForm {}

impl TrackingForm {
    pub fn new(session: Entity<Session>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let settings: Option<Tracking> = session.update(cx, |s, _| s.setting(TRACKING));
        let settings = settings.unwrap_or_default();
        let field = |text: &str, empty: &'static str, window: &mut Window, cx: &mut Context<_>| {
            InputState::new(window, cx)
                .default_value(text.to_string())
                .placeholder(empty)
        };
        let python = cx.new(|cx| field(&settings.python, "Looks for one that works", window, cx));
        let model = cx.new(|cx| field(&settings.model, TRACKING_MODEL, window, cx));
        Self {
            state: Self::look(settings, window, cx),
            session,
            python,
            model,
        }
    }

    #[cfg(test)]
    pub fn found(&self) -> Option<Result<&std::path::Path, &str>> {
        match &self.state {
            State::Asking(_) => None,
            State::Found(tracker) => Some(Ok(&tracker.python)),
            State::Missing(problem) => Some(Err(problem)),
        }
    }

    fn look(settings: Tracking, window: &Window, cx: &mut Context<Self>) -> State {
        let work = move |_: &_| Ok(settings.tracker());
        let done = |this: &mut Self,
                    found: Result<Result<Tracker, String>, String>,
                    _: &mut Window,
                    _: &mut Context<Self>| {
            this.state = match found.and_then(|found| found) {
                Ok(tracker) => State::Found(tracker),
                Err(problem) => State::Missing(problem),
            };
        };
        State::Asking(away(work, done, window, cx))
    }

    fn typed(&self, cx: &Context<Self>) -> Tracking {
        let text = |input: &Entity<InputState>| input.read(cx).value().trim().to_string();
        Tracking {
            python: text(&self.python),
            model: text(&self.model),
        }
    }

    fn check(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.state = Self::look(self.typed(cx), window, cx);
        cx.notify();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let settings = self.typed(cx);
        self.session
            .update(cx, |s, _| s.set_setting(TRACKING, &settings));
        cx.emit(Closed);
    }
}

impl Render for TrackingForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let input = |input: &Entity<InputState>, id: &'static str, label: &'static str| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(div().flex_1().child(input)))
        };
        let state = div().flex().flex_col().gap_2();
        let state = match &self.state {
            State::Asking(_) => state.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(Spinner::new().xsmall())
                    .child(note(theme::MUTED, "Looking for Python...")),
            ),
            State::Found(tracker) => {
                let words = format!("{} has everything it needs.", tracker.python.display());
                state.child(note(theme::GO_HOVER, words))
            }
            State::Missing(problem) => state.child(note(theme::WARNING, problem.clone())).child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .p_2()
                            .rounded(px(4.0))
                            .bg(rgb(theme::CANVAS))
                            .font_family("Menlo")
                            .text_xs()
                            .child(TRACKING_SETUP),
                    )
                    .child(
                        Button::new("copy-tracking")
                            .outline()
                            .xsmall()
                            .label("Copy")
                            .accessibility_label("Copy the command")
                            .on_click(|_, _, cx| {
                                let command = ClipboardItem::new_string(TRACKING_SETUP.into());
                                cx.write_to_clipboard(command);
                            }),
                    ),
            ),
        };
        let is_asking = matches!(self.state, State::Asking(_));
        let buttons = div()
            .pt_2()
            .flex()
            .justify_end()
            .gap_2()
            .child(
                Button::new("check-tracking")
                    .outline()
                    .small()
                    .label("Check again")
                    .disabled(is_asking)
                    .on_click(cx.listener(|this, _, window, cx| this.check(window, cx))),
            )
            .child(div().flex_1())
            .child(
                Button::new("cancel-tracking")
                    .ghost()
                    .small()
                    .label("Cancel")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
            )
            .child(
                Button::new("save-tracking")
                    .primary()
                    .small()
                    .label("Save")
                    .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
            );
        dialog("Following objects", px(480.0), |panel| {
            panel
                .child(note(
                    theme::MUTED,
                    "Zooms can stay on something that moves, such as a person or a ball. SAM 2 finds it in every picture, a free model that runs on this computer with Python.",
                ))
                .child(state)
                .child(input(&self.python, "tracking-python", "Python"))
                .child(input(&self.model, "tracking-model", "Model"))
                .child(note(
                    theme::MUTED,
                    "The model is downloaded from Hugging Face when it is first used, about 900 MB. Smaller ones are faster but lose things more easily, such as facebook/sam2.1-hiera-small.",
                ))
                .child(buttons)
        })
    }
}

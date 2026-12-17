//! Shows whether the services that people chose work.

use ave_tools::{Finding, Health, Service, Setup};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Entity, EventEmitter, FontWeight, SharedString, Window, div, px, rgb};

use crate::ai::Ai;
use crate::away::{Look, away};
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, dialog, note};

pub enum Event {
    Closed,
    /// People want to change this.
    Settings(Service),
}

enum State {
    Asking(#[expect(dead_code, reason = "it is only kept")] Look),
    Known(Finding),
}

pub struct SetupForm {
    session: Entity<Session>,
    ai: Entity<Ai>,
    found: Vec<(Service, State)>,
}

impl EventEmitter<Event> for SetupForm {}

impl SetupForm {
    pub fn new(
        session: Entity<Session>,
        ai: Entity<Ai>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut this = Self {
            session,
            ai,
            found: vec![],
        };
        this.check(window, cx);
        this
    }

    /// How everything is, once that is known.
    #[cfg(test)]
    pub fn found(&self) -> Option<Vec<Health>> {
        let health = |(_, state): &(Service, State)| match state {
            State::Asking(_) => None,
            State::Known(found) => Some(found.health),
        };
        self.found.iter().map(health).collect()
    }

    fn check(&mut self, window: &Window, cx: &mut Context<Self>) {
        cx.notify();
        let setup = self.session.update(cx, |s, _| Setup::read(s.library()));
        let setup = match setup {
            Ok(setup) => setup,
            Err(e) => {
                self.session
                    .update(cx, |s, _| s.problem = Some(e.to_string()));
                return;
            }
        };
        let ask = |service: Service| {
            let (setup, keys) = (setup.clone(), self.ai.read(cx).keys.clone());
            let work = move |cancel: &_| Ok(setup.check(service, &*keys, cancel));
            let done = move |this: &mut Self,
                             found: Result<Finding, String>,
                             _: &mut Window,
                             _: &mut Context<Self>| {
                let found = found.unwrap_or_else(|words| Finding {
                    health: Health::Broken,
                    words,
                });
                let place = this.found.iter_mut().find(|(s, _)| *s == service);
                if let Some((_, state)) = place {
                    *state = State::Known(found);
                }
            };
            (service, State::Asking(away(work, done, window, cx)))
        };
        self.found = Service::ALL.map(ask).into();
    }
}

impl Render for SetupForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let rows = self.found.iter().enumerate().map(|(i, (service, state))| {
            let service = *service;
            let (color, words) = match state {
                State::Asking(_) => (theme::FAINT, "Asking...".into()),
                State::Known(found) => {
                    let color = match found.health {
                        Health::Ready => theme::GO_HOVER,
                        Health::Missing => theme::FAINT,
                        Health::Broken => theme::WARNING,
                    };
                    (color, SharedString::from(found.words.clone()))
                }
            };
            let mark = match state {
                State::Asking(_) => Spinner::new().xsmall().into_any_element(),
                State::Known(_) => div()
                    .size(px(8.0))
                    .rounded_full()
                    .bg(rgb(color))
                    .into_any_element(),
            };
            let is_broken = matches!(state, State::Known(found) if found.health == Health::Broken);
            let words_color = if is_broken { color } else { theme::TEXT };
            div()
                .flex()
                .items_start()
                .gap_3()
                .child(
                    div()
                        .flex_none()
                        .w(px(14.0))
                        .h(px(20.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(mark),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .gap_0p5()
                        .child(div().font_weight(FontWeight::MEDIUM).child(service.name()))
                        .child(caption(service.purpose()))
                        .child(note(words_color, words)),
                )
                .child(
                    Button::new(("set-up", i))
                        .outline()
                        .xsmall()
                        .label("Set up...")
                        .accessibility_label(format!("Set up {}", service.name()))
                        .on_click(cx.listener(move |_, _, _, cx| {
                            cx.emit(Event::Settings(service));
                        })),
                )
        });
        let rows: Vec<_> = rows.collect();
        let is_asking = |(_, state): &(Service, State)| matches!(state, State::Asking(_));
        let is_asking = self.found.iter().any(is_asking);
        dialog("Check the setup", px(520.0), |panel| {
            panel
                .child(div().flex().flex_col().gap_4().py_1().children(rows))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            Button::new("check-again")
                                .ghost()
                                .small()
                                .label("Check again")
                                .disabled(is_asking)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.check(window, cx);
                                })),
                        )
                        .child(div().flex_1())
                        .child(
                            Button::new("close-setup")
                                .primary()
                                .small()
                                .label("Done")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
                        ),
                )
        })
    }
}

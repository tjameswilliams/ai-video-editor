//! The form to take silence out of a clip or a track. It tells what would
//! happen before it does.

use std::time::Duration;

use ave_core::model::Timeline;
use ave_core::silence::{SilenceAction, Tighten, Tightened};
use ave_media::Quiet;
use ave_tools::{Silences, Where, silences_in};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Div, Entity, EventEmitter, Subscription, Task, Window, div, px, rgb};

use crate::away::{Look, away};
use crate::inspector::from_slider;
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, choice, dialog, note, row};

/// How long a slider has to rest before listening starts again.
const REST: Duration = Duration::from_millis(250);
/// How much faster silence plays if it is not removed.
const SPEEDS: [f64; 4] = [2.0, 4.0, 8.0, 16.0];

pub struct Closed;

pub struct SilenceForm {
    session: Entity<Session>,
    place: Where,
    below: Entity<SliderState>,
    least: Entity<SliderState>,
    padding: Entity<SliderState>,
    /// Nothing to remove it.
    speed: Option<f64>,
    heard: Heard,
    /// What would happen now, if it could be done.
    result: Option<Result<Tightened, String>>,
    _rest: Task<()>,
    _subscriptions: Vec<Subscription>,
}

enum Heard {
    Listening { _look: Option<Look> },
    Failed(String),
    Found(Silences),
}

impl EventEmitter<Closed> for SilenceForm {}

impl SilenceForm {
    pub fn new(
        session: Entity<Session>,
        place: Where,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let usual = Quiet::default();
        let slider = |from: f32, to: f32, step: f32, now: f64| {
            SliderState::new()
                .min(from)
                .max(to)
                .step(step)
                .default_value(now as f32)
        };
        let below = cx.new(|_| slider(-60.0, -10.0, 1.0, usual.below));
        let least = cx.new(|_| slider(0.2, 3.0, 0.1, usual.least));
        let padding = cx.new(|_| slider(0.0, 0.5, 0.05, Tighten::default().padding));
        let listens =
            |slider: &Entity<SliderState>, window: &mut Window, cx: &mut Context<Self>| {
                cx.subscribe_in(slider, window, |this, _, event, window, cx| {
                    if let SliderEvent::Change(_) = event {
                        this.listen_soon(window, cx);
                    }
                })
            };
        let mut this = Self {
            _subscriptions: vec![
                listens(&below, window, cx),
                listens(&least, window, cx),
                cx.subscribe(&padding, |this, _, _: &SliderEvent, cx| this.count(cx)),
            ],
            session,
            place,
            below,
            least,
            padding,
            speed: None,
            heard: Heard::Listening { _look: None },
            result: None,
            _rest: Task::ready(()),
        };
        this.listen(window, cx);
        this
    }

    fn value(&self, slider: &Entity<SliderState>, cx: &Context<Self>) -> f64 {
        from_slider(slider.read(cx).value().start())
    }

    fn how(&self, cx: &Context<Self>) -> Tighten {
        Tighten {
            padding: self.value(&self.padding, cx),
            action: match self.speed {
                Some(speed) => SilenceAction::SpeedUp {
                    speed,
                    preserve_pitch: true,
                },
                None => SilenceAction::Remove,
            },
        }
    }

    #[cfg(test)]
    pub fn is_ready(&self) -> bool {
        self.result.is_some()
    }

    fn listen_soon(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.heard = Heard::Listening { _look: None };
        self.result = None;
        self._rest = cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(REST).await;
            _ = this.update_in(cx, |this, window, cx| this.listen(window, cx));
        });
        cx.notify();
    }

    /// Listens to everything again, as what counts as silence has changed.
    fn listen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let session = self.session.read(cx);
        let Some(open) = &session.open else { return };
        let (timeline, folder) = (open.timeline.clone(), session.media_folder());
        let quiet = Quiet {
            below: self.value(&self.below, cx),
            least: self.value(&self.least, cx),
        };
        let place = self.place.clone();
        let look = away(
            move |cancel| silences_in(&timeline, &place, &folder, quiet, cancel),
            |this: &mut Self, found, _, cx| {
                this.heard = match found {
                    Ok(found) => Heard::Found(found),
                    Err(problem) => Heard::Failed(problem),
                };
                this.count(cx);
            },
            window,
            cx,
        );
        self.heard = Heard::Listening { _look: Some(look) };
        self.result = None;
        cx.notify();
    }

    /// Tries it on a copy of the timeline.
    fn count(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let Heard::Found(silences) = &self.heard else {
            return;
        };
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let mut copy: Timeline = (*open.timeline).clone();
        let tried = self.place.tighten(&mut copy, silences, self.how(cx));
        self.result = Some(tried.map_err(|e| e.to_string()));
    }

    fn apply(&mut self, cx: &mut Context<Self>) {
        let (Heard::Found(silences), how) = (&self.heard, self.how(cx)) else {
            return;
        };
        let label = match self.speed {
            Some(_) => "Speed up silence",
            None => "Remove silence",
        };
        let place = &self.place;
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| place.tighten(t, silences, how), cx);
        });
        cx.emit(Closed);
    }

    /// What would happen, and whether anything would.
    fn outlook(&self) -> (Div, bool) {
        let wait = || {
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(Spinner::new().xsmall())
                .child(caption("Listening"))
        };
        match (&self.heard, &self.result) {
            (Heard::Failed(problem), _) | (_, Some(Err(problem))) => {
                (note(theme::PLAYHEAD, problem.clone()), false)
            }
            (_, Some(Ok(done))) if done.cuts > 0 => {
                let count = match done.cuts {
                    1 => "1 silence".to_string(),
                    n => format!("{n} silences"),
                };
                let words = format!("{count}, {:.1} seconds shorter", done.seconds_saved);
                (note(theme::TEXT, words), true)
            }
            (_, Some(Ok(_))) => (note(theme::WARNING, "There is no silence that long"), false),
            _ => (wait(), false),
        }
    }
}

impl Render for SilenceForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let (outlook, can) = self.outlook();
        let slider = |name: &'static str, slider: &Entity<SliderState>, text: String| {
            row(
                name,
                div()
                    .child(
                        div()
                            .flex_1()
                            .px_1()
                            .child(Slider::new(slider).accessibility_label(name)),
                    )
                    .child(div().w(px(56.0)).text_xs().text_right().child(text)),
            )
        };
        let below = self.value(&self.below, cx);
        let least = self.value(&self.least, cx);
        let padding = self.value(&self.padding, cx);
        let remove = choice(Button::new("silence-remove"), self.speed.is_none())
            .xsmall()
            .label("Remove it")
            .on_click(cx.listener(|this, _, _, cx| {
                this.speed = None;
                this.count(cx);
            }));
        let speeds: Vec<_> = SPEEDS
            .iter()
            .enumerate()
            .map(|(i, &speed)| {
                choice(Button::new(("silence-speed", i)), self.speed == Some(speed))
                    .xsmall()
                    .label(format!("{speed}x"))
                    .tooltip(format!("Play it {speed} times as fast"))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.speed = Some(speed);
                        this.count(cx);
                    }))
            })
            .collect();
        let about = match &self.place {
            Where::Clip(_) => {
                "Takes pauses out of the clip. The rest of its track moves up to close the gaps."
            }
            Where::Track(_) => {
                "Takes pauses out of every clip on the track. All tracks move up together, so \
                 that everything stays in step."
            }
        };
        dialog("Remove silence", px(440.0), |panel| {
            panel
                .child(caption(about))
                .child(slider(
                    "Quieter than",
                    &self.below,
                    format!("{below:.0} dB"),
                ))
                .child(slider("Longer than", &self.least, format!("{least:.1} s")))
                .child(slider(
                    "Keep around words",
                    &self.padding,
                    format!("{padding:.2} s"),
                ))
                .child(row("What to do", div().child(remove).children(speeds)))
                .child(div().min_h(px(20.0)).child(outlook))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-silence")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("apply-silence")
                                .primary()
                                .small()
                                .label(match self.speed {
                                    Some(_) => "Speed up",
                                    None => "Remove",
                                })
                                .disabled(!can)
                                .on_click(cx.listener(|this, _, _, cx| this.apply(cx))),
                        ),
                )
                .text_color(rgb(theme::TEXT))
        })
    }
}

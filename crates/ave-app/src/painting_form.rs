//! The form about pictures that Google's models make.

use std::sync::Arc;

use ave_ai::Keys;
use ave_connect::PAINTING_MODEL;
use ave_tools::{PAINTING, Painting};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Entity, EventEmitter, Window, div, px};

use crate::session::Session;
use crate::theme;
use crate::widgets::{dialog, note, row};

const KEYS: &str = "https://aistudio.google.com/apikey";
const NO_KEY: &str = "None";

pub struct Closed;

pub struct PaintingForm {
    session: Entity<Session>,
    keys: Arc<dyn Keys>,
    painting: Painting,
    key: Entity<InputState>,
    model: Entity<InputState>,
    has_key: bool,
    /// The saved key is not wanted any more.
    drops_key: bool,
    problem: Option<String>,
}

impl EventEmitter<Closed> for PaintingForm {}

impl PaintingForm {
    pub fn new(
        session: Entity<Session>,
        keys: Arc<dyn Keys>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let painting: Painting = session
            .update(cx, |s, _| s.setting(PAINTING))
            .unwrap_or_default();
        let words = match painting.has_key {
            true => "Saved. Type to replace it",
            false => NO_KEY,
        };
        let key = cx.new(|cx| InputState::new(window, cx).placeholder(words).masked(true));
        let model = cx.new(|cx| {
            let input = InputState::new(window, cx).placeholder(PAINTING_MODEL);
            input.default_value(painting.model.clone())
        });
        Self {
            session,
            keys,
            has_key: painting.has_key,
            painting,
            key,
            model,
            drops_key: false,
            problem: None,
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
        let key = self.key.read(cx).value().trim().to_string();
        if (!key.is_empty() || self.drops_key)
            && let Err(e) = self.keys.set(PAINTING, &key)
        {
            self.problem = Some(e);
            cx.notify();
            return;
        }
        self.painting.has_key = self.has_key || !key.is_empty();
        self.painting.model = self.model.read(cx).value().trim().to_string();
        self.session
            .update(cx, |s, _| s.set_setting(PAINTING, &self.painting));
        cx.emit(Closed);
    }
}

impl Render for PaintingForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let input = Input::new(&self.key)
            .id("painting-key")
            .aria_label("API key");
        let key = div()
            .child(div().flex_1().child(input.small()))
            .when(self.has_key, |row| {
                let remove = cx.listener(|this, _, window, cx| this.drop_key(window, cx));
                row.child(
                    Button::new("remove-painting-key")
                        .ghost()
                        .xsmall()
                        .label("Remove")
                        .accessibility_label("Remove the saved key")
                        .on_click(remove),
                )
            })
            .child(
                Button::new("get-painting-key")
                    .ghost()
                    .xsmall()
                    .label("Get a key...")
                    .on_click(|_, _, cx| cx.open_url(KEYS)),
            );
        let model = Input::new(&self.model)
            .id("painting-model")
            .aria_label("Model");
        let model = div().child(div().flex_1().child(model.small()));
        dialog("Pictures by Google", px(480.0), |panel| {
            panel
                .child(note(
                    theme::MUTED,
                    "With a key of Google, the AI in the chat can make and change pictures with Nano Banana. Ask it for a picture, or select a clip and say what should be different.",
                ))
                .child(row("Key of Google", key))
                .child(row("Model", model))
                .child(note(
                    theme::MUTED,
                    "Every picture costs a little, which Google bills to you. The words and pictures it needs for that are sent to Google. The key stays in the keychain of this computer.",
                ))
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .pt_2()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-painting")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-painting")
                                .primary()
                                .small()
                                .label("Save")
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

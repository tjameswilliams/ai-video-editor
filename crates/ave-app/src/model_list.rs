//! The models that a service has, below the field for the name of one.

use std::sync::Arc;

use ave_ai::{Access, Keys, Model, advice, is_address, models};
use gpui_kit::component::input::InputState;
use gpui_kit::prelude::*;
use gpui_kit::{Context, Entity, SharedString, TestSupportExt, Window, div, px, rgb};

use crate::ai::access;
use crate::away::{Look, away};
use crate::theme;
use crate::widgets::note;

/// More than people would scroll through.
const MOST: usize = 200;

pub struct ModelList {
    /// The field, which also narrows the list.
    field: Entity<InputState>,
    state: State,
}

enum State {
    Closed,
    Looking(#[expect(dead_code, reason = "it is only kept")] Look),
    Found(Vec<SharedString>),
    Failed(String),
}

impl ModelList {
    pub fn new(field: Entity<InputState>, cx: &mut Context<Self>) -> Self {
        cx.observe(&field, |_, _, cx| cx.notify()).detach();
        Self {
            field,
            state: State::Closed,
        }
    }

    pub fn is_open(&self) -> bool {
        !matches!(self.state, State::Closed)
    }

    pub fn close(&mut self, cx: &mut Context<Self>) {
        self.state = State::Closed;
        cx.notify();
    }

    /// Asks the service at the address of this model what it has. `key` is one
    /// that was typed, or nothing for the one that was saved.
    pub fn look(
        &mut self,
        model: Model,
        key: Option<String>,
        keys: Arc<dyn Keys>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let work = move |cancel: &_| {
            let Access { model, key } = with_key(model, key, &*keys)?;
            let offers = models(&model, &key, cancel).map_err(|e| advice(&e, &model))?;
            // Servers with only one model may call it anything.
            let is_small = offers.len() == 1;
            let can_chat = offers.into_iter().filter(|o| o.can_chat || is_small);
            Ok(can_chat.map(|o| o.name.into()).collect::<Vec<_>>())
        };
        let done = |this: &mut Self,
                    found: Result<Vec<SharedString>, String>,
                    window: &mut Window,
                    cx: &mut Context<Self>| {
            this.state = match found {
                Ok(names) => State::Found(names),
                Err(e) => State::Failed(e),
            };
            let State::Found(names) = &this.state else {
                return;
            };
            if let Some(first) = names.first().cloned()
                && this.field.read(cx).value().trim().is_empty()
            {
                this.choose(first, window, cx);
            }
        };
        self.state = State::Looking(away(work, done, window, cx));
        cx.notify();
    }

    fn choose(&mut self, name: SharedString, window: &mut Window, cx: &mut Context<Self>) {
        self.field.update(cx, |f, cx| f.set_value(name, window, cx));
        cx.notify();
    }
}

/// Swaps what is in the fields for the address and the model if each is in the
/// place of the other.
pub fn put_in_order<T>(
    address: &Entity<InputState>,
    model: &Entity<InputState>,
    window: &mut Window,
    cx: &mut Context<T>,
) {
    let (first, second) = (address.read(cx).value(), model.read(cx).value());
    if !is_address(&first) && is_address(&second) {
        address.update(cx, |f, cx| f.set_value(second, window, cx));
        model.update(cx, |f, cx| f.set_value(first, window, cx));
    }
}

/// A model with a key that was typed, or else the one that was saved.
pub fn with_key(model: Model, key: Option<String>, keys: &dyn Keys) -> Result<Access, String> {
    match key {
        Some(key) => Ok(Access { model, key }),
        None => access(model, keys),
    }
}

/// The names that have all the words, or all names if one was chosen.
fn fitting<'a>(names: &'a [SharedString], typed: &str) -> Vec<&'a SharedString> {
    let typed = typed.trim().to_lowercase();
    let is_chosen = names.iter().any(|n| n.to_lowercase() == typed);
    let words: Vec<&str> = match is_chosen {
        true => vec![],
        false => typed.split_whitespace().collect(),
    };
    let fits = |name: &&SharedString| {
        let name = name.to_lowercase();
        words.iter().all(|word| name.contains(word))
    };
    names.iter().filter(fits).take(MOST).collect()
}

impl Render for ModelList {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let typed = self.field.read(cx).value();
        let names = match &self.state {
            State::Closed => return div(),
            State::Looking(_) => return note(theme::MUTED, "Asking which models there are..."),
            State::Failed(problem) => return note(theme::PLAYHEAD, problem.clone()),
            State::Found(names) if names.is_empty() => {
                return note(theme::MUTED, "It has no models for this");
            }
            State::Found(names) => names,
        };
        let shown = fitting(names, &typed);
        if shown.is_empty() {
            return note(theme::MUTED, "None of its models is called that");
        }
        let rows = shown.into_iter().enumerate().map(|(i, name)| {
            let is_chosen = typed.trim() == name.as_ref();
            let choice = name.clone();
            div()
                .id(("offered-model", i))
                .role(gpui_kit::accesskit::Role::Button)
                .aria_label(name.clone())
                .flex_none()
                .px_2()
                .py_0p5()
                .text_xs()
                .truncate()
                .cursor_pointer()
                .rounded(px(3.0))
                .hover(|row| row.bg(rgb(theme::RAISED)))
                .when(is_chosen, |row| row.text_color(rgb(theme::ACCENT_HOVER)))
                .child(name.clone())
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.choose(choice.clone(), window, cx);
                }))
                .test_support()
        });
        let rows: Vec<_> = rows.collect();
        let list = div()
            .id("offered-models")
            .max_h(px(140.0))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .p_1()
            .border_1()
            .border_color(rgb(theme::LINE))
            .rounded(px(4.0))
            .children(rows);
        div().child(list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_narrows_the_list_until_one_is_chosen() {
        let names = ["a/claude-big", "a/claude-small", "b/gpt"].map(SharedString::from);
        let found = |typed: &str| fitting(&names, typed).len();
        assert_eq!(found(""), 3);
        assert_eq!(found("Claude"), 2);
        assert_eq!(found("small claude"), 1);
        assert_eq!(found("a/claude-big"), 3);
        assert_eq!(found("other"), 0);
    }
}

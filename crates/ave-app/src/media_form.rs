//! The form with what is known about a file: its name, what it shows, its tags,
//! and where it came from.

use ave_core::model::Id;
use ave_store::{MediaDetails, MediaItem, MediaKind};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Entity, EventEmitter, PromptButton, PromptLevel, Subscription, Window, div, px,
};

use crate::layout::clock;
use crate::session::Session;
use crate::widgets::{caption, dialog, row};

pub struct Closed;

pub struct MediaForm {
    session: Entity<Session>,
    id: Id,
    name: Entity<InputState>,
    about: Entity<TextareaState>,
    tags: Entity<InputState>,
    favorite: bool,
    _subscriptions: [Subscription; 3],
}

impl EventEmitter<Closed> for MediaForm {}

/// Reads tags that are written with commas between them.
fn split_tags(text: &str) -> Vec<String> {
    let mut tags: Vec<String> = vec![];
    for tag in text.split(',').map(str::trim).filter(|t| !t.is_empty()) {
        if !tags.iter().any(|t| t.eq_ignore_ascii_case(tag)) {
            tags.push(tag.into());
        }
    }
    tags
}

/// What kind of file it is, and how it came here.
fn facts(item: &MediaItem) -> Vec<String> {
    let kind = match item.kind {
        MediaKind::Video => "Video",
        MediaKind::Audio => "Sound",
        MediaKind::Image => "Picture",
    };
    let mut first = vec![kind.to_string()];
    first.extend(item.size.duration.map(clock));
    let size = item.size.width.zip(item.size.height);
    first.extend(size.map(|(w, h)| format!("{w} x {h}")));
    let mut facts = vec![first.join(", ")];
    if let Some(workflow) = &item.origin.workflow_name {
        facts.push(format!("Made with {workflow}"));
    }
    if let Some(prompt) = &item.origin.prompt {
        facts.push(prompt.clone());
    }
    facts
}

impl MediaForm {
    pub fn new(
        session: Entity<Session>,
        item: &MediaItem,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let MediaDetails {
            name,
            description,
            tags,
            favorite,
        } = item.details.clone();
        let name = cx.new(|cx| InputState::new(window, cx).default_value(name));
        let about = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 6)
                .default_value(description)
                .placeholder("What is in it. The AI reads this too")
        });
        let tags = cx.new(|cx| {
            InputState::new(window, cx)
                .default_value(tags.join(", "))
                .placeholder("Such as beach, drone")
        });
        let entered = |input: &Entity<InputState>, cx: &mut Context<Self>| {
            cx.subscribe(input, |this: &mut Self, _, event, cx| {
                if let InputEvent::PressEnter { .. } = event {
                    this.save(cx);
                }
            })
        };
        name.update(cx, |name, cx| {
            name.focus(window, cx);
            name.select_all(window, cx);
        });
        Self {
            _subscriptions: [
                entered(&name, cx),
                entered(&tags, cx),
                cx.observe(&name, |_, _, cx| cx.notify()),
            ],
            session,
            id: item.id.clone(),
            name,
            about,
            tags,
            favorite,
        }
    }

    fn name(&self, cx: &Context<Self>) -> String {
        self.name.read(cx).value().trim().to_string()
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        let details = MediaDetails {
            name: self.name(cx),
            description: self.about.read(cx).value().trim().to_string(),
            tags: split_tags(&self.tags.read(cx).value()),
            favorite: self.favorite,
        };
        if details.name.is_empty() {
            return;
        }
        self.session
            .update(cx, |s, cx| s.describe_media(&self.id, &details, cx));
        cx.emit(Closed);
    }

    /// Asks first, as undo does not bring it back.
    fn remove(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = window.prompt(
            PromptLevel::Warning,
            &format!("Remove \"{}\" from the project?", self.name(cx)),
            Some("This cannot be undone. The file it was imported from stays where it is."),
            &[PromptButton::ok("Remove"), PromptButton::cancel("Cancel")],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                _ = this.update(cx, |this, cx| {
                    this.session
                        .update(cx, |s, cx| s.remove_media(&this.id, cx));
                    cx.emit(Closed);
                });
            }
        })
        .detach();
    }
}

impl Render for MediaForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let open = self.session.read(cx).open.as_ref();
        let item = open.and_then(|o| o.media.iter().find(|m| m.id == self.id));
        let facts = item.map(facts).unwrap_or_default();
        let is_used = item.is_some_and(|m| m.on_timeline);
        let can_save = !self.name(cx).is_empty();
        let input = |state: &Entity<InputState>, id: &'static str, label: &'static str| {
            let input = Input::new(state).id(id).aria_label(label).small();
            div().child(div().flex_1().min_w_0().child(input))
        };
        dialog("About this file", px(460.0), |panel| {
            panel
                .child(row("Name", input(&self.name, "media-name", "Name")))
                .child(row(
                    "Description",
                    div().child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(Textarea::new(&self.about).aria_label("Description").small()),
                    ),
                ))
                .child(row("Tags", input(&self.tags, "media-tags", "Tags")))
                .child(row(
                    "",
                    div().child(
                        Checkbox::new("media-favorite")
                            .label("Favorite")
                            .small()
                            .checked(self.favorite)
                            .on_click(cx.listener(|this, on: &bool, _, cx| {
                                this.favorite = *on;
                                cx.notify();
                            })),
                    ),
                ))
                .children(facts.into_iter().map(|fact| caption(fact).line_clamp(4)))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            Button::new("remove-media")
                                .ghost()
                                .small()
                                .label("Remove...")
                                .tooltip(match is_used {
                                    true => "It is on the timeline, so it cannot be removed",
                                    false => "Take it out of the project",
                                })
                                .disabled(is_used)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.remove(window, cx);
                                })),
                        )
                        .child(div().flex_1())
                        .child(
                            Button::new("cancel-media")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-media")
                                .primary()
                                .small()
                                .label("Save")
                                .disabled(!can_save)
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_are_read_once_each() {
        assert_eq!(
            split_tags(" beach, Drone ,, beach,drone"),
            ["beach", "Drone"]
        );
        assert!(split_tags(" , ").is_empty());
    }
}

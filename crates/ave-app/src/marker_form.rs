//! The small form to rename a marker, give it another color or delete it.

use ave_core::effects::Rgb;
use ave_core::markers::USUAL_COLOR;
use ave_core::model::{Id, Marker};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Entity, EventEmitter, SharedString, Subscription, TestSupportExt, Window, div, px, rgb,
};

use crate::Cancel;
use crate::layout::clock;
use crate::session::Session;
use crate::theme;
use crate::widgets::caption;

/// What people can choose from, with what to call it.
const COLORS: [(&str, Rgb); 6] = [
    ("Yellow", USUAL_COLOR),
    ("Red", Rgb(0xef, 0x44, 0x44)),
    ("Green", Rgb(0x22, 0xc5, 0x5e)),
    ("Blue", Rgb(0x3b, 0x82, 0xf6)),
    ("Purple", Rgb(0xa8, 0x55, 0xf7)),
    ("White", Rgb(0xe4, 0xe4, 0xe7)),
];

/// The color as the window wants it.
pub fn on_screen(Rgb(r, g, b): Rgb) -> u32 {
    u32::from_be_bytes([0, r, g, b])
}

pub struct MarkerForm {
    session: Entity<Session>,
    pub marker: Id,
    name: Entity<InputState>,
    _subscription: Subscription,
}

pub struct Closed;

impl EventEmitter<Closed> for MarkerForm {}

impl MarkerForm {
    pub fn new(
        session: Entity<Session>,
        marker: &Marker,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let name = marker.name.clone();
        let name = cx.new(|cx| InputState::new(window, cx).default_value(name));
        let typed = cx.subscribe(&name, |this, _, event, cx| match event {
            InputEvent::PressEnter { .. } => this.close(cx),
            // A click on a color must find the form still there.
            InputEvent::Blur => this.save(cx),
            _ => {}
        });
        name.update(cx, |name, cx| {
            name.focus(window, cx);
            name.select_all(window, cx);
        });
        Self {
            session,
            marker: marker.id.clone(),
            name,
            _subscription: typed,
        }
    }

    fn now(&self, cx: &Context<Self>) -> Option<Marker> {
        let open = self.session.read(cx).open.as_ref()?;
        open.timeline.marker(&self.marker).cloned()
    }

    fn change(&self, label: &str, change: impl FnOnce(&mut Marker), cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| t.change_marker(&self.marker, change), cx);
        });
    }

    fn save(&self, cx: &mut Context<Self>) {
        let name = self.name.read(cx).value().trim().to_string();
        let is_new = self.now(cx).is_some_and(|m| m.name != name);
        if is_new && !name.is_empty() {
            self.change("Rename marker", |m| m.name = name, cx);
        }
    }

    fn close(&self, cx: &mut Context<Self>) {
        self.save(cx);
        cx.emit(Closed);
    }
}

impl Render for MarkerForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let now = self.now(cx);
        let chosen = now.as_ref().map(|m| m.color);
        let colors = COLORS.iter().map(|&(name, color)| {
            let edge = match chosen == Some(color) {
                true => theme::TEXT,
                false => theme::PANEL,
            };
            div()
                .id(SharedString::from(format!("marker-{name}")))
                .role(gpui_kit::accesskit::Role::Button)
                .aria_label(name)
                .size(px(18.0))
                .rounded_full()
                .border_2()
                .border_color(rgb(edge))
                .bg(rgb(on_screen(color)))
                .cursor_pointer()
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.now(cx).is_some_and(|m| m.color != color) {
                        this.change("Color marker", |m| m.color = color, cx);
                    }
                    cx.notify();
                }))
                .test_support()
        });
        let colors: Vec<_> = colors.collect();
        div()
            .id("marker-form")
            .occlude()
            .w(px(230.0))
            .p_2()
            .flex()
            .flex_col()
            .gap_2()
            .rounded(px(6.0))
            .bg(rgb(theme::PANEL))
            .border_1()
            .border_color(rgb(theme::LINE_STRONG))
            .on_mouse_down_out(cx.listener(|this, _, _, cx| this.close(cx)))
            .on_action(cx.listener(|_, _: &Cancel, _, cx| cx.emit(Closed)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(caption("Marker"))
                    .children(now.map(|m| caption(clock(m.time)))),
            )
            .child(
                Input::new(&self.name)
                    .id("marker-name")
                    .aria_label("Name of the marker")
                    .small(),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .children(colors)
                    .child(div().flex_1())
                    .child(
                        Button::new("delete-marker")
                            .ghost()
                            .xsmall()
                            .icon(IconName::Delete)
                            .tooltip("Delete this marker")
                            .accessibility_label("Delete this marker")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.session.update(cx, |s, cx| {
                                    s.edit("Delete marker", |t| t.delete_marker(&this.marker), cx);
                                });
                                cx.emit(Closed);
                            })),
                    ),
            )
    }
}

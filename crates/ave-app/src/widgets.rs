//! Small pieces of interface used in more than one place.

use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::{Icon, Selectable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, Div, ElementId, Entity, FontWeight, Pixels, SharedString, Stateful, Window,
    div, px, rgb,
};

use crate::theme::{self, faded};

/// One of several options, of which one is chosen.
pub fn choice(button: Button, chosen: bool) -> Button {
    if chosen {
        button.primary().selected(true)
    } else {
        button.outline()
    }
}

/// A short field for a number.
pub fn number_box(
    input: &Entity<InputState>,
    id: impl Into<SharedString>,
    label: impl Into<SharedString>,
) -> Div {
    let input = Input::new(input).id(id.into()).aria_label(label).xsmall();
    div().flex_none().w(px(64.0)).child(input)
}

/// The name of a group of options.
pub fn caption(text: impl Into<SharedString>) -> Div {
    div()
        .text_xs()
        .text_color(rgb(theme::MUTED))
        .child(text.into())
}

/// A box in the middle of the window that keeps clicks from what is behind it.
pub fn dialog(title: &'static str, width: Pixels, content: impl FnOnce(Div) -> Div) -> Div {
    let panel = div()
        .w(width)
        .p_5()
        .flex()
        .flex_col()
        .gap_3()
        .bg(rgb(theme::PANEL))
        .border_1()
        .border_color(rgb(theme::LINE_STRONG))
        .rounded(px(8.0))
        .child(div().font_weight(FontWeight::SEMIBOLD).child(title));
    div()
        .absolute()
        .inset_0()
        .occlude()
        .flex()
        .items_center()
        .justify_center()
        .bg(faded(0x000000, 0.6))
        .child(content(panel))
}

/// A large button with a name and a few words about it.
pub fn card(
    id: impl Into<ElementId>,
    icon: Option<gpui_kit::assets::IconName>,
    name: &'static str,
    about: &'static str,
) -> Stateful<Div> {
    let words = div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap_0p5()
        .child(div().font_weight(FontWeight::MEDIUM).child(name))
        .child(caption(about));
    div()
        .id(id)
        .role(gpui_kit::accesskit::Role::Button)
        .aria_label(name)
        .flex()
        .items_center()
        .gap_3()
        .p_3()
        .bg(rgb(theme::PANEL))
        .border_1()
        .border_color(rgb(theme::LINE))
        .rounded(px(6.0))
        .cursor_pointer()
        .hover(|card| card.border_color(rgb(theme::ACCENT)))
        .children(icon.map(|icon| Icon::new(icon).text_color(rgb(theme::ACCENT_HOVER))))
        .child(words)
}

/// A control with its name in front of it.
pub fn row(label: impl Into<SharedString>, control: Div) -> Div {
    div()
        .flex()
        .items_center()
        .gap_2()
        .child(caption(label).flex_none().w(px(104.0)))
        .child(control.flex_1().min_w_0().flex().items_center().gap_2())
}

/// A line about what went well or wrong.
pub fn note(color: u32, text: impl Into<SharedString>) -> Div {
    div().text_xs().text_color(rgb(color)).child(text.into())
}

/// A button that opens a list to choose one thing from.
pub fn picker<T: Clone + PartialEq + 'static>(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    options: Vec<(SharedString, T)>,
    now: Option<&T>,
    pick: impl Fn(T, &mut Window, &mut App) + Clone + 'static,
) -> AnyElement {
    let name = options.iter().find(|(_, option)| Some(option) == now);
    let name = name.map_or("Choose...".into(), |(name, _)| name.clone());
    let now = now.cloned();
    Button::new(id)
        .outline()
        .xsmall()
        .label(name)
        .accessibility_label(label)
        .dropdown_caret(true)
        .dropdown_menu(move |menu, _, _| {
            options.iter().fold(menu, |menu, (name, option)| {
                let (pick, option) = (pick.clone(), option.clone());
                let item = PopupMenuItem::new(name.clone()).checked(Some(&option) == now.as_ref());
                menu.item(item.on_click(move |_, window, cx| pick(option.clone(), window, cx)))
            })
        })
        .into_any_element()
}

/// The same for a list that never changes.
pub fn options<T: Copy>(all: &[(&'static str, T)]) -> Vec<(SharedString, T)> {
    all.iter().map(|&(name, t)| (name.into(), t)).collect()
}

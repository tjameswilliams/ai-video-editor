//! The list of all graphics to add one from, each with a picture of it.

use ave_graphics::{Category, Graphic, LIBRARY};
use ave_store::BrandGraphic;
use ave_tools::Style;
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Div, Entity, EventEmitter, FontWeight, SharedString, Stateful, TestSupportExt, Window,
    div, px, rgb,
};

use crate::session::Session;
use crate::theme;
use crate::thumbnails::{Drawing, Thumbnails, WIDTH};
use crate::widgets::dialog;

pub enum Event {
    Chosen(&'static Graphic),
    /// One from a style guide.
    Brand(Box<BrandGraphic>),
    Closed,
}

pub struct GraphicLibrary {
    /// The style guides of the project that have graphics.
    styles: Vec<Style>,
    thumbnails: Entity<Thumbnails>,
}

impl EventEmitter<Event> for GraphicLibrary {}

/// Pictures are added from the media list, where their files are.
fn listed() -> impl Iterator<Item = &'static Graphic> {
    LIBRARY.iter().filter(|g| g.id != "image.basic")
}

impl GraphicLibrary {
    pub fn new(session: &Entity<Session>, cx: &mut Context<Self>) -> Self {
        let session = session.read(cx);
        let open = session.open.as_ref();
        let mut styles = open.map_or(vec![], |open| session.styles(&open.id));
        styles.retain(|s| !s.graphics.is_empty());
        let folder = session.media_folder();
        let saved = styles.iter().flat_map(|s| &s.graphics);
        let saved: Vec<Drawing> = saved.map(Drawing::of_graphic).collect();
        let thumbnails = cx.new(|cx| {
            let mut thumbnails = Thumbnails::new(folder, cx);
            for drawing in saved.into_iter().chain(listed().map(of_library)) {
                thumbnails.ask(drawing);
            }
            thumbnails
        });
        cx.observe(&thumbnails, |_, _, cx| cx.notify()).detach();
        Self { styles, thumbnails }
    }

    fn card(&self, key: &str, name: &str, about: &str, cx: &Context<Self>) -> Stateful<Div> {
        let name = SharedString::from(name.to_string());
        div()
            .id(SharedString::from(format!("graphic-{key}")))
            .role(gpui_kit::accesskit::Role::Button)
            .aria_label(name.clone())
            .w(px(WIDTH + 2.0))
            .rounded(px(6.0))
            .border_1()
            .border_color(rgb(theme::LINE))
            .overflow_hidden()
            .cursor_pointer()
            .hover(|card| card.border_color(rgb(theme::ACCENT)))
            .child(self.thumbnails.read(cx).show(key))
            .child(
                div()
                    .p_2()
                    .flex()
                    .flex_col()
                    .gap_0p5()
                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).child(name))
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(theme::FAINT))
                            .child(SharedString::from(about.to_string())),
                    ),
            )
    }
}

/// One from the library once everything in it has appeared.
fn of_library(graphic: &'static Graphic) -> Drawing {
    let [_, _, width, height] = graphic.place;
    Drawing {
        key: graphic.id.into(),
        component: graphic.id.into(),
        properties: graphic.start(),
        page: (
            1920.0 * width as f32 / 100.0,
            1080.0 * height as f32 / 100.0,
        ),
        time: 3.0,
        seconds: graphic.seconds,
        backdrop: theme::CANVAS,
    }
}

fn group(name: impl Into<SharedString>, cards: Vec<Stateful<Div>>) -> Div {
    let cards = cards.into_iter().map(TestSupportExt::test_support);
    div()
        .flex()
        .flex_col()
        .gap_2()
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(theme::MUTED))
                .child(name.into()),
        )
        .child(div().flex().flex_wrap().gap_2().children(cards))
}

impl Render for GraphicLibrary {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let styles = self.styles.iter().map(|style| {
            let cards = style.graphics.iter().map(|saved| {
                let card = self.card(&saved.id, &saved.name, &saved.description, cx);
                let saved = saved.clone();
                card.on_click(cx.listener(move |_, _, _, cx| {
                    cx.emit(Event::Brand(Box::new(saved.clone())));
                }))
            });
            group(style.guide.name.clone(), cards.collect())
        });
        let groups = Category::ALL.map(|category| {
            let cards = listed().filter(|g| g.category == category);
            let cards = cards.map(|graphic| {
                let card = self.card(graphic.id, graphic.name, graphic.about, cx);
                card.on_click(cx.listener(move |_, _, _, cx| cx.emit(Event::Chosen(graphic))))
            });
            group(category.name(), cards.collect())
        });
        let groups: Vec<Div> = styles.chain(groups).collect();
        dialog("Add a graphic", px(780.0), |panel| {
            panel
                .child(
                    div()
                        .id("graphics")
                        .test_support()
                        .max_h(px(520.0))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap_4()
                        .children(groups),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(theme::FAINT))
                                .child("To add a picture, import it or drop it on the window"),
                        )
                        .child(
                            Button::new("close-graphics")
                                .ghost()
                                .small()
                                .label("Close")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
                        ),
                )
        })
    }
}

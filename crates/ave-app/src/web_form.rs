//! The form about the web: who searches, and what downloads videos.

use std::path::PathBuf;
use std::sync::Arc;

use ave_ai::Keys;
use ave_connect::{Downloader, runs_scripts};
use ave_tools::{WEB, Web, programs_folder};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Entity, EventEmitter, FontWeight, Window, div, px};

use crate::away::{Look, away};
use crate::session::Session;
use crate::theme;
use crate::widgets::{dialog, note, row};

const BRAVE: &str = "https://brave.com/search/api/";
const DENO: &str = "https://deno.com/";
const NO_KEY: &str = "None";

pub struct Closed;

/// What downloads videos.
enum Program {
    Asking(#[expect(dead_code, reason = "it is only kept")] Look),
    Getting(#[expect(dead_code, reason = "it is only kept")] Look),
    Missing,
    Found(Downloader),
}

pub struct WebForm {
    session: Entity<Session>,
    keys: Arc<dyn Keys>,
    web: Web,
    /// Where the app keeps its own program.
    folder: PathBuf,
    key: Entity<InputState>,
    has_key: bool,
    /// The saved key is not wanted any more.
    drops_key: bool,
    program: Program,
    /// Whether YouTube works.
    runs_scripts: bool,
    problem: Option<String>,
}

impl EventEmitter<Closed> for WebForm {}

impl WebForm {
    pub fn new(
        session: Entity<Session>,
        keys: Arc<dyn Keys>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let (web, folder) = session.update(cx, |s, _| {
            let web: Option<Web> = s.setting(WEB);
            (web.unwrap_or_default(), programs_folder(s.library()))
        });
        let words = match web.has_key {
            true => "Saved. Type to replace it",
            false => NO_KEY,
        };
        let key = cx.new(|cx| InputState::new(window, cx).placeholder(words).masked(true));
        let look = {
            let (web, folder) = (web.clone(), folder.clone());
            let work = move |cancel: &_| Ok((web.downloader(&folder, cancel), runs_scripts()));
            let done = |this: &mut Self,
                        found: Result<(Option<Downloader>, bool), String>,
                        _: &mut Window,
                        _: &mut Context<Self>| {
                let (found, scripts) = found.unwrap_or_default();
                this.program = found.map_or(Program::Missing, Program::Found);
                this.runs_scripts = scripts;
            };
            away(work, done, window, cx)
        };
        Self {
            session,
            keys,
            has_key: web.has_key,
            web,
            folder,
            key,
            drops_key: false,
            program: Program::Asking(look),
            runs_scripts: true,
            problem: None,
        }
    }

    #[cfg(test)]
    pub fn version(&self) -> Option<&str> {
        match &self.program {
            Program::Found(found) => Some(&found.version),
            _ => None,
        }
    }

    fn get_program(&mut self, window: &Window, cx: &mut Context<Self>) {
        self.problem = None;
        let (web, folder) = (self.web.clone(), self.folder.clone());
        let work = move |cancel: &_| web.get_downloader(&folder, cancel);
        let done = |this: &mut Self,
                    got: Result<Downloader, String>,
                    _: &mut Window,
                    _: &mut Context<Self>| match got {
            Ok(got) => this.program = Program::Found(got),
            Err(e) => {
                this.program = Program::Missing;
                this.problem = Some(e);
            }
        };
        self.program = Program::Getting(away(work, done, window, cx));
        cx.notify();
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
            && let Err(e) = self.keys.set(WEB, &key)
        {
            self.problem = Some(e);
            cx.notify();
            return;
        }
        self.web.has_key = self.has_key || !key.is_empty();
        self.session
            .update(cx, |s, _| s.set_setting(WEB, &self.web));
        cx.emit(Closed);
    }

    /// How downloading is, and what people can do about it.
    fn downloading(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let busy = |words: &'static str| {
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(Spinner::new().xsmall())
                .child(note(theme::MUTED, words))
        };
        let get = |label: &'static str, cx: &mut Context<Self>| {
            let get = cx.listener(|this, _, window, cx| this.get_program(window, cx));
            let button = Button::new("get-downloader").outline().small();
            div().flex().child(button.label(label).on_click(get))
        };
        let part = div().flex().flex_col().gap_2();
        match &self.program {
            Program::Asking(_) => part.child(busy("Looking for yt-dlp...")),
            Program::Getting(_) => part.child(busy("Getting yt-dlp...")),
            Program::Missing => part
                .child(note(
                    theme::TEXT,
                    "yt-dlp does this, a free program that knows YouTube, Vimeo and many other sites. It is not on this computer yet. The app can get it from github.com/yt-dlp (about 40 MB), and gets a newer one when it is old.",
                ))
                .child(get("Get yt-dlp", cx)),
            Program::Found(found) => {
                let from = match found.is_own {
                    true => "The app got it and keeps it fresh.",
                    false => "It was on this computer already.",
                };
                let words = format!("yt-dlp {} is ready. {from}", found.version);
                let is_old = !found.is_fresh();
                part.child(note(theme::GO_HOVER, words))
                    .when(is_old, |part| {
                        let words = "It is old, so some sites may not work with it.";
                        part.child(note(theme::WARNING, words))
                            .child(get("Get a newer one", cx))
                    })
                    .when(!self.runs_scripts, |part| {
                        let words = "Videos from YouTube also need Deno, a free program that you install yourself.";
                        let button = Button::new("get-deno").outline().small();
                        part.child(note(theme::WARNING, words)).child(
                            div().flex().child(
                                button
                                    .label("Open the page of Deno")
                                    .on_click(|_, _, cx| cx.open_url(DENO)),
                            ),
                        )
                    })
            }
        }
    }
}

impl Render for WebForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let heading = |text: &'static str| {
            let heading = div().pt_2().font_weight(FontWeight::MEDIUM);
            heading.child(text)
        };
        let input = Input::new(&self.key).id("web-key").aria_label("API key");
        let key = div()
            .child(div().flex_1().child(input.small()))
            .when(self.has_key, |row| {
                let remove = cx.listener(|this, _, window, cx| this.drop_key(window, cx));
                row.child(
                    Button::new("remove-web-key")
                        .ghost()
                        .xsmall()
                        .label("Remove")
                        .accessibility_label("Remove the saved key")
                        .on_click(remove),
                )
            })
            .child(
                Button::new("get-web-key")
                    .ghost()
                    .xsmall()
                    .label("Get a key...")
                    .on_click(|_, _, cx| cx.open_url(BRAVE)),
            );
        let is_getting = matches!(self.program, Program::Getting(_));
        let downloading = self.downloading(cx);
        dialog("Web", px(480.0), |panel| {
            panel
                .child(note(
                    theme::MUTED,
                    "The AI in the chat can search the web, read pages, and bring pictures and videos from there into your media.",
                ))
                .child(heading("Searching"))
                .child(note(
                    theme::TEXT,
                    "Without a key, DuckDuckGo searches. It often refuses programs after a few searches. With an API key of Brave, searching works well, and may cost a little.",
                ))
                .child(row("Key of Brave", key))
                .child(heading("Downloading videos"))
                .child(downloading)
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .pt_2()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-web")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-web")
                                .primary()
                                .small()
                                .label("Save")
                                .disabled(is_getting)
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

//! The project's files: finding them, adding them, and what is being made.

use ave_core::model::Id;
use ave_store::{MediaDetails, MediaItem, MediaKind};
use ave_tools::files_about;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{ContextMenuExt, PopupMenuItem};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, Icon, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Div, Entity, EventEmitter, FocusHandle, FontWeight, SharedString,
    Subscription, TestSupportExt, Window, div, px, rgb,
};

use crate::Cancel;
use crate::finder::{Answer, Finder, look};
use crate::layout::clock;
use crate::maker::{self, Job, Maker};
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, choice, note, options, picker};

/// Files that are shown as close in meaning. Those further down rarely fit.
const MOST_CLOSE: usize = 12;
const KINDS: [(&str, Option<MediaKind>); 4] = [
    ("All files", None),
    ("Videos", Some(MediaKind::Video)),
    ("Sounds", Some(MediaKind::Audio)),
    ("Pictures", Some(MediaKind::Image)),
];

pub enum Event {
    /// People want to make something, or an item again.
    Make(Option<Box<MediaItem>>),
    Import,
    /// They want to see what is said in a file.
    Transcript(Box<MediaItem>),
    Scenes(Box<MediaItem>),
    /// They want to see or change what is known about a file.
    About(Box<MediaItem>),
    /// They want to set up searching by meaning.
    Settings,
}

pub struct MediaPanel {
    session: Entity<Session>,
    maker: Entity<Maker>,
    finder: Entity<Finder>,
    window_focus: FocusHandle,
    search: Entity<InputState>,
    kind: Option<MediaKind>,
    by_meaning: bool,
    only_favorites: bool,
    asked: Option<Asked>,
    _subscriptions: Vec<Subscription>,
}

/// A search by meaning.
struct Asked {
    project: Id,
    question: String,
    /// What was searched.
    files: Vec<MediaItem>,
    answer: Answer<Vec<Id>>,
}

impl EventEmitter<Event> for MediaPanel {}

impl MediaPanel {
    pub fn new(
        session: Entity<Session>,
        maker: Entity<Maker>,
        finder: Entity<Finder>,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search files"));
        let searched = cx.subscribe(&search, |this, _, event, cx| match event {
            InputEvent::PressEnter { .. } if this.by_meaning => this.ask(cx),
            InputEvent::Change => {
                // Enter counts as a change too.
                let wanted = this.search.read(cx).value();
                this.asked.take_if(|a| a.question != wanted.trim());
                cx.notify();
            }
            _ => {}
        });
        Self {
            _subscriptions: vec![
                searched,
                cx.observe(&session, |this, _, cx| this.refresh(cx)),
                cx.observe(&maker, |_, _, cx| cx.notify()),
                // It may work now.
                cx.observe(&finder, |this, _, cx| {
                    if this.asked.is_some() {
                        this.ask(cx);
                    }
                }),
            ],
            session,
            maker,
            finder,
            window_focus,
            search,
            kind: None,
            by_meaning: false,
            only_favorites: false,
            asked: None,
        }
    }

    /// Searches again if there are other files now.
    fn refresh(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let Some(asked) = &self.asked else { return };
        let open = self.session.read(cx).open.as_ref();
        if open.is_none_or(|o| o.id != asked.project) {
            self.asked = None;
        } else if self.of_kind(cx) != asked.files {
            self.ask(cx);
        }
    }

    /// The files of the kind that is chosen, or the favorites of them.
    fn of_kind(&self, cx: &Context<Self>) -> Vec<MediaItem> {
        let open = self.session.read(cx).open.iter();
        let files = open.flat_map(|o| &o.media);
        let files = files.filter(|m| self.kind.is_none_or(|k| m.kind == k));
        let files = files.filter(|m| m.details.favorite || !self.only_favorites);
        files.cloned().collect()
    }

    fn ask(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        self.asked = None;
        let question = self.search.read(cx).value().trim().to_string();
        let open = self.session.read(cx).open.as_ref();
        let Some(project) = open.map(|o| o.id.clone()).filter(|_| !question.is_empty()) else {
            return;
        };
        let files = self.of_kind(cx);
        let (about, all) = (question.clone(), files.clone());
        let search = look(
            &self.finder,
            move |host, keys, cancel| {
                let best = files_about(host, keys, &about, &all, cancel)?;
                let best = best.into_iter().take(MOST_CLOSE);
                Ok(best.map(|i| all[i].id.clone()).collect())
            },
            |this: &mut Self, found, cx| {
                if let Some(asked) = &mut this.asked {
                    asked.answer = match found {
                        Ok(found) => Answer::Found(found),
                        Err(problem) => Answer::Failed(problem),
                    };
                }
                cx.notify();
            },
            cx,
        );
        self.asked = Some(Asked {
            project,
            question,
            files,
            answer: Answer::Waiting(search),
        });
    }

    fn set_by_meaning(&mut self, by_meaning: bool, cx: &mut Context<Self>) {
        self.by_meaning = by_meaning;
        self.asked = None;
        if by_meaning {
            self.ask(cx);
        }
        cx.notify();
    }

    /// The files to show now.
    fn shown(&self, cx: &Context<Self>) -> Vec<MediaItem> {
        let mut files = self.of_kind(cx);
        let search = self.search.read(cx).value();
        if !self.by_meaning {
            files.retain(|m| m.matches(&search));
            return files;
        }
        match self.asked.as_ref().map(|a| &a.answer) {
            Some(Answer::Found(best)) => {
                let file = |id: &Id| files.iter().find(|m| m.id == *id).cloned();
                best.iter().filter_map(file).collect()
            }
            _ => files,
        }
    }

    /// The search field, and how to search.
    fn tools(&self, cx: &mut Context<Self>) -> Div {
        let this = cx.entity();
        let by_meaning = self.by_meaning;
        let kinds = picker(
            "media-kind",
            "Kind of files",
            options(&KINDS),
            Some(&self.kind),
            move |kind, _, cx| {
                this.update(cx, |this, cx| {
                    this.kind = kind;
                    if this.asked.is_some() {
                        this.ask(cx);
                    }
                    cx.notify();
                });
            },
        );
        let only = self.only_favorites;
        let favorites = choice(Button::new("media-favorites"), only)
            .xsmall()
            .icon(IconName::Star)
            .tooltip(if only {
                "Show all files"
            } else {
                "Show only favorites"
            })
            .accessibility_label("Only favorites")
            .on_click(cx.listener(move |this, _, _, cx| {
                this.only_favorites = !only;
                if this.asked.is_some() {
                    this.ask(cx);
                }
                cx.notify();
            }));
        let is_typed = !self.search.read(cx).value().trim().is_empty();
        let state = match self.asked.as_ref().map(|a| &a.answer) {
            None if by_meaning && is_typed => Some(caption("Press Enter to search")),
            Some(Answer::Waiting(_)) => Some(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(Spinner::new().xsmall())
                    .child(caption("Searching")),
            ),
            Some(Answer::Failed(problem)) => Some(
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap_2()
                    .child(note(theme::PLAYHEAD, problem.clone()))
                    .child(
                        Button::new("media-search-settings")
                            .ghost()
                            .xsmall()
                            .label("Settings...")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Settings))),
                    ),
            ),
            Some(Answer::Found(_)) => Some(caption("The closest first")),
            None => None,
        };
        div()
            .flex_none()
            .flex()
            .flex_col()
            .gap_2()
            .px_3()
            .pb_2()
            .child(
                Input::new(&self.search)
                    .id("media-search")
                    .aria_label("Search files")
                    .small()
                    .cleanable(true),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_1()
                            .child(kinds)
                            .child(favorites),
                    )
                    .child(
                        choice(Button::new("media-by-meaning"), by_meaning)
                            .xsmall()
                            .label("By meaning")
                            .tooltip("Describe what you look for, in your own words")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_by_meaning(!by_meaning, cx);
                            })),
                    ),
            )
            .children(state)
    }

    fn item(&self, item: MediaItem, cx: &mut Context<Self>) -> AnyElement {
        let id = item.id.clone();
        let can_repeat = item.origin.workflow_name.is_some();
        let color = match item.kind {
            MediaKind::Audio => theme::AUDIO,
            MediaKind::Video => theme::VIDEO,
            MediaKind::Image => theme::GRAPHICS,
        };
        let length = item.size.duration.map(clock).unwrap_or_default();
        let name = item.details.name.clone();
        let is_picture = item.kind == MediaKind::Image;
        let place = match is_picture {
            true => "Add at the playhead",
            false => "Add to the end of the timeline",
        };
        let this = cx.entity();
        let of_menu = item.clone();
        let content = div()
            .id(SharedString::from(format!("media-{id}")))
            .mx_1p5()
            .px_1p5()
            .py_1()
            .rounded(px(4.0))
            .flex()
            .items_center()
            .gap_2()
            .hover(|r| r.bg(rgb(theme::RAISED)))
            .child(div().flex_none().size_2().rounded_full().bg(rgb(color)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(name.clone())),
            )
            .child(div().text_xs().text_color(rgb(theme::FAINT)).child(length))
            .when(item.details.favorite, |row| {
                row.child(
                    Icon::new(IconName::StarFill)
                        .xsmall()
                        .text_color(rgb(theme::WARNING)),
                )
            })
            .when(can_repeat, |row| {
                let item = item.clone();
                row.child(
                    Button::new(SharedString::from(format!("again-{id}")))
                        .ghost()
                        .xsmall()
                        .icon(IconName::Redo)
                        .tooltip("Make it again, with changes")
                        .accessibility_label(format!("Make {name} again"))
                        .on_click(cx.listener(move |_, _, _, cx| {
                            cx.emit(Event::Make(Some(Box::new(item.clone()))));
                        })),
                )
            })
            .child(
                Button::new(SharedString::from(format!("place-{id}")))
                    .ghost()
                    .xsmall()
                    .icon(IconName::Plus)
                    .tooltip(place)
                    .accessibility_label(format!("Add {name}"))
                    .on_click(cx.listener({
                        let id = id.clone();
                        move |this, _, _, cx| {
                            this.session.update(cx, |s, cx| s.place(&id, cx));
                        }
                    })),
            )
            .test_support();
        div()
            .id(SharedString::from(format!("media-row-{id}")))
            .child(content)
            .context_menu(move |menu, _, _| {
                let (adder, reader, maker) = (this.clone(), this.clone(), this.clone());
                let (id, file, again) = (of_menu.id.clone(), of_menu.clone(), of_menu.clone());
                let (viewer, film) = (this.clone(), of_menu.clone());
                let (shower, about) = (this.clone(), of_menu.clone());
                let (marker, marked) = (this.clone(), of_menu.clone());
                let is_favorite = of_menu.details.favorite;
                let favorite = match is_favorite {
                    true => "Not a favorite any more",
                    false => "Make it a favorite",
                };
                menu.item(PopupMenuItem::new(place).on_click(move |_, _, cx| {
                    adder.update(cx, |this, cx| {
                        this.session.update(cx, |s, cx| s.place(&id, cx));
                    });
                }))
                .when(!is_picture, |menu| {
                    menu.item(PopupMenuItem::new("Transcript").on_click(move |_, _, cx| {
                        let event = Event::Transcript(Box::new(file.clone()));
                        reader.update(cx, |_, cx| cx.emit(event));
                    }))
                })
                .when(of_menu.kind == MediaKind::Video, |menu| {
                    menu.item(PopupMenuItem::new("Scenes").on_click(move |_, _, cx| {
                        let event = Event::Scenes(Box::new(film.clone()));
                        viewer.update(cx, |_, cx| cx.emit(event));
                    }))
                })
                .when(can_repeat, |menu| {
                    let item = PopupMenuItem::new("Make again, with changes...");
                    menu.item(item.on_click(move |_, _, cx| {
                        let event = Event::Make(Some(Box::new(again.clone())));
                        maker.update(cx, |_, cx| cx.emit(event));
                    }))
                })
                .separator()
                .item(PopupMenuItem::new(favorite).on_click(move |_, _, cx| {
                    let details = MediaDetails {
                        favorite: !is_favorite,
                        ..marked.details.clone()
                    };
                    marker.update(cx, |this, cx| {
                        let id = &marked.id;
                        this.session
                            .update(cx, |s, cx| s.describe_media(id, &details, cx));
                    });
                }))
                .item(
                    PopupMenuItem::new("About this file...").on_click(move |_, _, cx| {
                        let event = Event::About(Box::new(about.clone()));
                        shower.update(cx, |_, cx| cx.emit(event));
                    }),
                )
            })
            .into_any_element()
    }

    /// Something that is being made, or why it was not.
    fn job_row(&self, job: &Job, cx: &Context<Self>) -> Div {
        let number = job.number;
        let is_working = job.is_working();
        let color = match &job.state {
            maker::State::Working(_) => theme::MUTED,
            maker::State::Failed(_) => theme::PLAYHEAD,
            maker::State::Noted(_) => theme::WARNING,
        };
        div()
            .mx_1p5()
            .px_1p5()
            .py_1()
            .flex()
            .gap_2()
            .when(is_working, |r| r.child(Spinner::new().xsmall()))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().child(SharedString::from(job.name.clone())))
                    .child(note(color, job.in_words())),
            )
            .child(
                Button::new(SharedString::from(format!("stop-job-{number}")))
                    .ghost()
                    .xsmall()
                    .icon(IconName::Close)
                    .tooltip(if is_working { "Stop" } else { "Dismiss" })
                    .accessibility_label(match is_working {
                        true => format!("Stop {}", job.name),
                        false => format!("Dismiss {}", job.name),
                    })
                    .disabled(job.is_stopping())
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.maker.update(cx, |m, cx| m.stop(number, cx));
                    })),
            )
    }
}

impl Render for MediaPanel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let session = self.session.read(cx);
        let has_files = session.open.as_ref().is_some_and(|o| !o.media.is_empty());
        let is_importing = session.importing > 0;
        let project = session.open.as_ref().map(|o| o.id.clone());
        let jobs = project
            .iter()
            .flat_map(|id| self.maker.read(cx).jobs_of(id));
        let jobs: Vec<_> = jobs.map(|job| self.job_row(job, cx)).collect();
        let shown = self.shown(cx);
        let nothing = match () {
            () if !has_files && !is_importing => Some("Files you import show up here"),
            () if has_files && shown.is_empty() => Some("No file fits"),
            () => None,
        };
        let items: Vec<_> = shown.into_iter().map(|m| self.item(m, cx)).collect();
        div()
            .size_full()
            .flex()
            .flex_col()
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                this.search.update(cx, |s, cx| s.set_value("", window, cx));
                this.asked = None;
                this.window_focus.focus(window, cx);
                cx.notify();
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_3()
                    .py_1p5()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(theme::MUTED))
                            .child("MEDIA"),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_1()
                            .child(
                                Button::new("generate")
                                    .ghost()
                                    .xsmall()
                                    .label("Generate")
                                    .tooltip("Make something with ComfyUI (Command G)")
                                    .on_click(
                                        cx.listener(|_, _, _, cx| cx.emit(Event::Make(None))),
                                    ),
                            )
                            .child(
                                Button::new("import")
                                    .ghost()
                                    .xsmall()
                                    .icon(IconName::Plus)
                                    .tooltip("Import video, sound or pictures")
                                    .accessibility_label("Import")
                                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Import))),
                            ),
                    ),
            )
            .when(has_files, |panel| panel.child(self.tools(cx)))
            .child(
                div()
                    .id("media")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .children(jobs)
                    .children(nothing.map(|text| caption(text).px_3()))
                    .children(items),
            )
    }
}

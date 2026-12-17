//! The chat with the AI about the open project.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use ave_ai::{Answer, Asked, Entry, Picture, ToolCall, ToolResult};
use ave_core::model::Id;
use ave_tools::{Group, State, label};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
use gpui_kit::component::progress::Progress;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::text::TextView;
use gpui_kit::component::{Disableable, Icon, IconName, Selectable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, ClipboardEntry, ClipboardItem, Context, Div, Entity, EventEmitter,
    ExternalPaths, Image, ImageFormat, PathPromptOptions, PromptButton, PromptLevel, SharedString,
    Stateful, StyleRefinement, Subscription, TestSupportExt, Window, div, img, px, rgb,
};

use crate::ai::Ai;
use crate::attachments::{self, Attachment};
use crate::chats::{Chat, Chats, Doing, HelpStep, Prompt, Run};
use crate::theme::{self, faded};
use crate::widgets::caption;

/// From here on the bar that shows how full the chat is stands out.
const FILLING: f64 = 0.6;
const ALMOST_FULL: f64 = 0.8;

pub enum Event {
    Closed,
    /// People want to set up models.
    Settings,
    /// People want to see the style guides.
    Guides,
}

pub struct ChatPanel {
    chats: Entity<Chats>,
    ai: Entity<Ai>,
    input: Entity<TextareaState>,
    scroller: Entity<MessageScrollerState>,
    attachments: Vec<Attachment>,
    /// Files that are still being read.
    reading: usize,
    /// Why a file cannot go with the message.
    problem: Option<String>,
    /// Thoughts and tools that show everything, by their names.
    unfolded: HashSet<String>,
    /// What the list shows now: whose chat, its edition, and its rows.
    shown: Option<(Id, usize)>,
    rows: Vec<Row>,
    /// Pictures by their place in the log, as decoding them takes time.
    pictures: HashMap<String, Arc<Image>>,
    _subscriptions: Vec<Subscription>,
}

/// One thing in the list. Numbers are places in the log.
#[derive(Clone, Debug, PartialEq)]
enum Row {
    Asked(usize),
    Answered(usize),
    Reminded(usize),
    Summary(usize),
    /// What the AI is doing now.
    Now,
    /// Why it stopped, or that it can go on.
    Stopped,
}

impl EventEmitter<Event> for ChatPanel {}

impl ChatPanel {
    pub fn new(
        chats: Entity<Chats>,
        ai: Entity<Ai>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .submit_on_enter(true)
                .placeholder("Ask for an edit, such as: cut the silence and add a title")
        });
        let typed = cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter { shift: false, .. } => this.send(window, cx),
            _ => cx.notify(),
        });
        let changed = cx.observe(&chats, |this, _, cx| {
            this.update_rows(cx);
            cx.notify();
        });
        let scroller = cx.new(|cx| MessageScrollerState::new(0, cx));
        let mut this = Self {
            chats,
            ai,
            input,
            scroller,
            attachments: Vec::new(),
            reading: 0,
            problem: None,
            unfolded: HashSet::new(),
            shown: None,
            rows: Vec::new(),
            pictures: HashMap::new(),
            _subscriptions: vec![typed, changed],
        };
        this.update_rows(cx);
        this
    }

    pub fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.input.update(cx, |i, cx| i.focus(window, cx));
    }

    /// Brings the list up to date with the chat.
    fn update_rows(&mut self, cx: &mut Context<Self>) {
        let chats = self.chats.read(cx);
        let Some(chat) = chats.current(cx) else {
            return;
        };
        let rows = rows_of(chat);
        let is_working = chat.run.is_some();
        let shown = (chats.open_id(cx), chat.edition);
        let shown = shown.0.map(|id| (id, shown.1));
        let is_other = self.shown.as_ref().map(|s| &s.0) != shown.as_ref().map(|s| &s.0);
        if self.shown != shown {
            self.shown = shown;
            self.pictures.clear();
            if is_other {
                self.unfolded.clear();
            }
            let count = rows.len();
            self.scroller.update(cx, |s, cx| s.reset(count, cx));
            self.rows = rows;
            return;
        }
        // Everything before the first difference stays as it is. The last
        // rows can change without becoming another kind of row.
        let same = self.rows.iter().zip(&rows).take_while(|(a, b)| a == b);
        let mut same = same.count();
        if is_working || rows != self.rows {
            same = same.min(rows.len().saturating_sub(2));
        }
        let (old, new) = (self.rows.len(), rows.len());
        self.rows = rows;
        if same < old || same < new {
            self.scroller.update(cx, |s, cx| {
                if old == new {
                    s.remeasure_items(same..new, cx);
                } else {
                    s.splice(same..old, new - same, cx);
                }
            });
        }
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.reading > 0 {
            return;
        }
        let text = self.input.read(cx).value().trim().to_string();
        if text.is_empty() && self.attachments.is_empty() {
            return;
        }
        let prompt = Prompt {
            text,
            attachments: std::mem::take(&mut self.attachments),
            is_sent: false,
        };
        self.input.update(cx, |i, cx| i.set_value("", window, cx));
        self.problem = None;
        self.chats.update(cx, |c, cx| c.send(prompt, cx));
        self.scroller.update(cx, |s, cx| s.scroll_to_end(cx));
        cx.notify();
    }

    /// Sends something that people did not type here.
    pub fn say(&mut self, text: &str, cx: &mut Context<Self>) {
        let prompt = Prompt {
            text: text.into(),
            ..Prompt::default()
        };
        self.chats.update(cx, |c, cx| c.send(prompt, cx));
    }

    /// Reads files in the background, to send them along.
    pub fn attach(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.problem = None;
        self.reading += paths.len();
        cx.notify();
        cx.spawn(async move |this, cx| {
            for path in paths {
                let work = async move { attachments::read(&path) };
                let read = cx.background_executor().spawn(work).await;
                let updated = this.update(cx, |this, cx| {
                    this.reading -= 1;
                    match read {
                        Ok(attachment) => this.attachments.push(attachment),
                        Err(e) => this.problem = Some(e),
                    }
                    cx.notify();
                });
                if updated.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    /// Takes pictures and files from the clipboard. Returns whether there
    /// were any, as text is for the field itself.
    fn paste(&mut self, clipboard: &ClipboardItem, cx: &mut Context<Self>) -> bool {
        let mut is_taken = false;
        for entry in clipboard.entries() {
            match entry {
                ClipboardEntry::Image(image) => {
                    is_taken = true;
                    match attachments::picture(&image.bytes) {
                        Some(picture) => self.attachments.push(Attachment::Picture {
                            name: "Pasted picture".into(),
                            picture,
                        }),
                        None => self.problem = Some("This picture cannot be opened".into()),
                    }
                }
                ClipboardEntry::ExternalPaths(paths) => {
                    is_taken = true;
                    self.attach(paths.paths().to_vec(), cx);
                }
                ClipboardEntry::String(_) => {}
            }
        }
        cx.notify();
        is_taken
    }

    fn choose_files(&mut self, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Attach".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = chosen.await {
                let _ = this.update(cx, |this, cx| this.attach(paths, cx));
            }
        })
        .detach();
    }

    /// Asks first, as this cannot be undone.
    fn clear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = window.prompt(
            PromptLevel::Warning,
            "Clear this chat?",
            Some("Everything said in it is deleted for good. The video stays as it is."),
            &[PromptButton::ok("Clear"), PromptButton::cancel("Cancel")],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update(cx, |this, cx| this.chats.update(cx, Chats::clear));
            }
        })
        .detach();
    }

    fn fold(&mut self, name: &str, row: usize, cx: &mut Context<Self>) {
        if !self.unfolded.remove(name) {
            self.unfolded.insert(name.into());
        }
        self.scroller
            .update(cx, |s, cx| s.remeasure_items(row..row + 1, cx));
        cx.notify();
    }

    /// A button that changes the chats.
    fn button(
        &self,
        id: impl Into<SharedString>,
        act: impl Fn(&mut Chats, &mut Context<Chats>) + 'static,
    ) -> Button {
        let chats = self.chats.clone();
        Button::new(id.into())
            .xsmall()
            .on_click(move |_, _, cx| chats.update(cx, &act))
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let chats = self.chats.read(cx);
        let chat = chats.current(cx);
        let is_working = chat.is_some_and(|c| c.run.is_some());
        let can_summarize = chat.is_some_and(Chat::can_summarize);
        let can_clear = !is_working && chat.is_some_and(|c| !c.log.is_empty());
        let this = cx.entity();
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap_1()
            .h(px(36.0))
            .pl_3()
            .pr_1()
            .border_b_1()
            .border_color(rgb(theme::LINE))
            .child(div().flex_1().min_w_0().child(self.models(is_working, cx)))
            .child(
                Button::new("chat-menu")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Ellipsis)
                    .accessibility_label("More about this chat")
                    .dropdown_menu(move |menu, _, _| {
                        let (clearer, summer) = (this.clone(), this.clone());
                        menu.item(
                            PopupMenuItem::new("Summarize to make room")
                                .disabled(!can_summarize)
                                .on_click(move |_, _, cx| {
                                    summer.update(cx, |this, cx| {
                                        this.chats.update(cx, Chats::summarize);
                                    });
                                }),
                        )
                        .item(
                            PopupMenuItem::new("Clear chat...")
                                .disabled(!can_clear)
                                .on_click(move |_, window, cx| {
                                    clearer.update(cx, |this, cx| this.clear(window, cx));
                                }),
                        )
                    }),
            )
            .child(
                Button::new("close-chat")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Close)
                    .accessibility_label("Close the chat")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
            )
    }

    /// Chooses the model that answers.
    fn models(&self, is_working: bool, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let settings = &self.ai.read(cx).settings;
        let active = settings.active().id.clone();
        let name = settings.active().name.clone();
        let all: Vec<_> = settings
            .models()
            .iter()
            .map(|m| (m.id.clone(), m.name.clone()))
            .collect();
        let this = cx.entity();
        Button::new("chat-model")
            .ghost()
            .xsmall()
            .label(name)
            .tooltip("The model that answers")
            .dropdown_caret(true)
            .disabled(is_working)
            .dropdown_menu(move |menu, _, _| {
                let menu = all.iter().fold(menu, |menu, (id, name)| {
                    let (this, id) = (this.clone(), id.clone());
                    let item = PopupMenuItem::new(name.clone()).checked(id == active);
                    menu.item(item.on_click(move |_, _, cx| {
                        this.update(cx, |this, cx| {
                            this.ai.update(cx, |ai, cx| {
                                let mut settings = ai.settings.clone();
                                settings.set_active(&id);
                                ai.set_settings(settings, cx);
                            });
                        });
                    }))
                });
                let this = this.clone();
                let settings = PopupMenuItem::new("AI models...");
                menu.separator().item(settings.on_click(move |_, _, cx| {
                    this.update(cx, |_, cx| cx.emit(Event::Settings));
                }))
            })
    }

    /// How full the chat is, once that matters.
    fn room(&self, cx: &App) -> Option<Div> {
        let chats = self.chats.read(cx);
        let chat = chats.current(cx)?;
        if chat.log.is_empty() {
            return None;
        }
        let full = chats.fullness(cx);
        let color = match full {
            f if f >= ALMOST_FULL => theme::PLAYHEAD,
            f if f >= FILLING => theme::WARNING,
            _ => theme::FAINT,
        };
        let percent = (full * 100.0).round();
        let can_summarize = chat.can_summarize() && full >= FILLING;
        Some(
            div()
                .flex()
                .flex_none()
                .items_center()
                .gap_2()
                .px_3()
                .py_1()
                .text_xs()
                .text_color(rgb(color))
                .child(
                    Progress::new("chat-room")
                        .flex_1()
                        .h(px(3.0))
                        .color(rgb(color))
                        .value(percent as f32),
                )
                .child(format!("{percent}% of what the model can take"))
                .when(can_summarize, |bar| {
                    let button = self.button("summarize-chat", Chats::summarize);
                    bar.child(button.outline().label("Summarize"))
                }),
        )
    }

    fn row(&mut self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let row = div().w_full().px_3().py_1p5();
        let Some(kind) = self.rows.get(index).cloned() else {
            return row.into_any_element();
        };
        let chats = self.chats.clone();
        let chats = chats.read(cx);
        let Some(chat) = chats.current(cx) else {
            return row.into_any_element();
        };
        let entry = |i: usize| chat.log.get(i);
        match kind {
            Row::Asked(i) => {
                let Some(Entry::Asked(asked)) = entry(i).cloned() else {
                    return row.into_any_element();
                };
                row.child(self.asked(i, &asked))
            }
            Row::Answered(i) => {
                let Some(Entry::Answered(answer)) = entry(i).cloned() else {
                    return row.into_any_element();
                };
                let results = match entry(i + 1) {
                    Some(Entry::Results(results)) => results.clone(),
                    _ => chat
                        .run
                        .iter()
                        .flat_map(|r| r.results.values().cloned())
                        .collect(),
                };
                let is_last = i + 1 == chat.log.len();
                let at_work: HashSet<String> = match &chat.run {
                    Some(run) if is_last => run.tools.keys().cloned().collect(),
                    _ => HashSet::new(),
                };
                let is_waiting = is_last && chat.run.is_some();
                let steps = match &chat.run {
                    Some(run) if is_last => run.steps.clone(),
                    _ => vec![],
                };
                row.child(self.answer(
                    i,
                    index,
                    &answer,
                    &results,
                    (&at_work, &steps),
                    is_waiting,
                    cx,
                ))
            }
            Row::Reminded(_) => row
                .text_xs()
                .text_color(rgb(theme::FAINT))
                .child("The app told the AI to go on"),
            Row::Summary(i) => {
                let Some(Entry::Summary(summary)) = entry(i) else {
                    return row.into_any_element();
                };
                let text = summary.text.clone();
                let name = format!("summary-{i}");
                let words = "The chat so far was summarized to make room";
                row.child(self.folding(name, index, words.into(), text, cx))
            }
            Row::Now => {
                let Some(run) = &chat.run else {
                    return row.into_any_element();
                };
                row.child(now(run))
            }
            Row::Stopped => {
                let problem = chat.problem.clone();
                let can_go_on = chat.can_go_on();
                let label = if problem.is_some() {
                    "Try again"
                } else {
                    "Go on"
                };
                row.flex()
                    .flex_col()
                    .items_start()
                    .gap_1p5()
                    .text_xs()
                    .map(|row| match problem {
                        Some(problem) => row
                            .text_color(rgb(theme::PLAYHEAD))
                            .child(SharedString::from(problem)),
                        None => row.text_color(rgb(theme::MUTED)).child("Stopped"),
                    })
                    .when(can_go_on, |row| {
                        row.child(
                            self.button("chat-go-on", Chats::go_on)
                                .outline()
                                .label(label),
                        )
                    })
            }
        }
        .into_any_element()
    }

    /// The picture in the log with this name.
    fn picture(&mut self, name: String, picture: &Picture) -> Arc<Image> {
        let read = || Arc::new(Image::from_bytes(ImageFormat::Jpeg, picture.jpeg.clone()));
        self.pictures.entry(name).or_insert_with(read).clone()
    }

    fn asked(&mut self, number: usize, asked: &Asked) -> Div {
        let pictures = asked.pictures.iter().enumerate().map(|(i, picture)| {
            let picture = self.picture(format!("asked-{number}-{i}"), picture);
            thumbnail(picture, 72.0)
        });
        let pictures: Vec<_> = pictures.collect();
        let documents = asked.documents.iter().map(|document| {
            div()
                .flex()
                .items_center()
                .gap_1()
                .text_xs()
                .text_color(rgb(theme::MUTED))
                .child(Icon::new(IconName::File).xsmall())
                .child(SharedString::from(document.name.clone()))
        });
        let documents: Vec<_> = documents.collect();
        div()
            .ml_6()
            .px_2p5()
            .py_2()
            .rounded(px(8.0))
            .bg(faded(theme::ACCENT, 0.22))
            .flex()
            .flex_col()
            .gap_1p5()
            .when(!pictures.is_empty(), |b| {
                b.child(div().flex().flex_wrap().gap_1().children(pictures))
            })
            .children(documents)
            .when(!asked.text.is_empty(), |b| {
                let text = TextView::markdown(format!("asked-{number}"), as_written(&asked.text));
                b.child(text.selectable(true))
            })
    }

    #[expect(clippy::too_many_arguments, reason = "only called once")]
    fn answer(
        &mut self,
        number: usize,
        row: usize,
        answer: &Answer,
        results: &[ToolResult],
        (at_work, steps): (&HashSet<String>, &[HelpStep]),
        is_waiting: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let thoughts = answer.thoughts.trim();
        let thoughts = (!thoughts.is_empty()).then(|| {
            let name = format!("thoughts-{number}");
            self.folding(name, row, "Thoughts".into(), thoughts.into(), cx)
        });
        let calls = answer.calls.iter().enumerate().map(|(i, call)| {
            let result = results.iter().find(|r| r.call == call.id);
            let state = match result {
                Some(result) if result.failed => ToolState::Failed,
                Some(_) => ToolState::Done,
                None if at_work.contains(&call.id) => ToolState::Working,
                None if is_waiting => ToolState::Waiting,
                None => ToolState::Failed,
            };
            let steps = if state == ToolState::Working {
                steps
            } else {
                &[]
            };
            self.tool(format!("tool-{number}-{i}"), row, call, result, state, cx)
                .children(help_steps(steps))
        });
        let calls: Vec<_> = calls.collect();
        let was_stopped = answer.ending == ave_ai::Ending::Stopped;
        div()
            .flex()
            .flex_col()
            .gap_1p5()
            .children(thoughts)
            .when(!answer.text.trim().is_empty(), |b| {
                let text = answer.text.trim().to_string();
                b.child(TextView::markdown(format!("answer-{number}"), text).selectable(true))
            })
            .children(calls)
            .when(was_stopped, |b| b.child(caption("Stopped here")))
    }

    /// Something long that only shows its name at first.
    fn folding(
        &self,
        name: String,
        row: usize,
        words: SharedString,
        text: String,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_open = self.unfolded.contains(&name);
        let clicked = name.clone();
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                fold_button(&name, words.clone(), is_open)
                    .on_click(cx.listener(move |this, _, _, cx| this.fold(&clicked, row, cx)))
                    .child(words)
                    .test_support(),
            )
            .when(is_open, |b| {
                let text = TextView::markdown(format!("{name}-text"), text).selectable(true);
                b.child(
                    div()
                        .pl_2()
                        .border_l_2()
                        .border_color(rgb(theme::LINE_STRONG))
                        .text_xs()
                        .text_color(rgb(theme::MUTED))
                        .child(text),
                )
            })
    }

    fn tool(
        &mut self,
        name: String,
        row: usize,
        call: &ToolCall,
        result: Option<&ToolResult>,
        state: ToolState,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_open = self.unfolded.contains(&name);
        let pictures = result.iter().flat_map(|r| &r.pictures).enumerate();
        let pictures = pictures.map(|(i, picture)| {
            let picture = self.picture(format!("{name}-{i}"), picture);
            thumbnail(picture, 56.0)
        });
        let pictures: Vec<_> = pictures.collect();
        let icon = match state {
            ToolState::Working => Spinner::new().xsmall().into_any_element(),
            ToolState::Waiting => mark(IconName::Minus, theme::FAINT),
            ToolState::Done => mark(IconName::Check, theme::AUDIO),
            ToolState::Failed => mark(IconName::Close, theme::PLAYHEAD),
        };
        let words: SharedString = label(&call.name).into();
        let clicked = name.clone();
        let stop = (state == ToolState::Working).then(|| {
            let call = call.id.clone();
            self.button(format!("stop-{name}"), move |c, cx| c.stop_tool(&call, cx))
                .ghost()
                .label("Stop")
                .accessibility_label(format!("Stop: {words}"))
        });
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(
                        fold_button(&name, words.clone(), is_open)
                            .flex_1()
                            .min_w_0()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.fold(&clicked, row, cx);
                            }))
                            .child(icon)
                            .child(words)
                            .child(
                                div()
                                    .min_w_0()
                                    .truncate()
                                    .text_color(rgb(theme::FAINT))
                                    .child(SharedString::from(gist(call))),
                            )
                            .test_support(),
                    )
                    .children(stop),
            )
            .when(!pictures.is_empty(), |b| {
                b.child(div().pl_5().flex().flex_wrap().gap_1().children(pictures))
            })
            .when(is_open, |b| {
                let given = match &call.input {
                    Ok(input) => serde_json::to_string_pretty(input).unwrap_or_default(),
                    Err(text) => text.clone(),
                };
                let result = result.map(|r| r.text.clone()).unwrap_or_default();
                let text = format!("{}\n{given}\n\n{result}", call.name);
                b.child(
                    div()
                        .id(SharedString::from(format!("{name}-text")))
                        .ml_5()
                        .p_2()
                        .max_h(px(220.0))
                        .overflow_y_scroll()
                        .rounded(px(4.0))
                        .bg(rgb(theme::APP))
                        .font_family("Menlo")
                        .text_size(px(10.5))
                        .text_color(rgb(theme::MUTED))
                        .child(SharedString::from(text.trim().to_string())),
                )
            })
    }

    fn plan(&self, cx: &mut Context<Self>) -> Option<Div> {
        let chat = self.chats.read(cx).current(cx)?;
        let plan = chat.saved.plan.as_ref()?;
        let is_working = chat.run.is_some();
        let steps = plan.steps.iter().map(|step| {
            let icon = match step.state {
                State::Waiting => mark(IconName::Minus, theme::FAINT),
                State::Working if is_working => Spinner::new().xsmall().into_any_element(),
                State::Working => mark(IconName::Minus, theme::WARNING),
                State::Done => mark(IconName::Check, theme::AUDIO),
                State::Failed => mark(IconName::Close, theme::PLAYHEAD),
            };
            let is_done = step.state == State::Done;
            div()
                .flex()
                .items_start()
                .gap_1p5()
                .when(is_done, |s| s.text_color(rgb(theme::FAINT)))
                .child(div().flex_none().pt(px(2.0)).child(icon))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(SharedString::from(step.text.clone())),
                )
        });
        let steps: Vec<_> = steps.collect();
        Some(
            card()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .font_weight(gpui_kit::FontWeight::MEDIUM)
                                .child(SharedString::from(plan.title.clone())),
                        )
                        .when(!plan.is_agreed, |row| {
                            let agree = self.button("agree-plan", Chats::agree_with_plan);
                            row.child(agree.primary().label("Agree"))
                        })
                        .child(
                            self.button("drop-plan", Chats::drop_plan)
                                .ghost()
                                .label("Dismiss")
                                .accessibility_label("Dismiss the plan"),
                        ),
                )
                .child(
                    div()
                        .id("plan-steps")
                        .max_h(px(170.0))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap_1()
                        .children(steps),
                ),
        )
    }

    fn queue(&self, cx: &mut Context<Self>) -> Option<Div> {
        let chat = self.chats.read(cx).current(cx)?;
        let is_working = chat.run.is_some();
        let prompts = chat.queue.iter().enumerate().map(|(i, prompt)| {
            let text = match prompt.text.as_str() {
                "" => prompt
                    .attachments
                    .iter()
                    .map(Attachment::name)
                    .collect::<Vec<_>>()
                    .join(", "),
                text => text.to_string(),
            };
            let row = div().flex().items_center().gap_1().child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(text)),
            );
            if prompt.is_sent {
                return row.child(caption("after this step"));
            }
            row.child(
                self.button(format!("send-queued-{i}"), move |c, cx| c.send_now(i, cx))
                    .ghost()
                    .label("Send now")
                    .tooltip(if is_working {
                        "The AI reads this after its current step"
                    } else {
                        "Ask this now"
                    }),
            )
            .child(
                self.button(format!("unqueue-{i}"), move |c, cx| c.unqueue(i, cx))
                    .ghost()
                    .icon(IconName::Close)
                    .accessibility_label("Remove from the queue"),
            )
        });
        let prompts: Vec<_> = prompts.collect();
        (!prompts.is_empty()).then(|| card().child(caption("Next")).children(prompts))
    }

    fn attached(&self, cx: &mut Context<Self>) -> Option<Div> {
        let reading = self.reading;
        let problem = self.problem.clone();
        let files = self.attachments.iter().enumerate().map(|(i, file)| {
            let name = file.name().to_string();
            let icon = match file {
                Attachment::Picture { .. } => IconName::Eye,
                Attachment::Document(_) => IconName::File,
            };
            div()
                .max_w_full()
                .flex()
                .items_center()
                .gap_1()
                .pl_1p5()
                .rounded(px(4.0))
                .bg(rgb(theme::RAISED))
                .text_xs()
                .child(Icon::new(icon).xsmall())
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .child(SharedString::from(name.clone())),
                )
                .child(
                    Button::new(("detach", i))
                        .ghost()
                        .xsmall()
                        .icon(IconName::Close)
                        .accessibility_label(format!("Remove {name}"))
                        .on_click(cx.listener(move |this, _, _, cx| {
                            if i < this.attachments.len() {
                                this.attachments.remove(i);
                                cx.notify();
                            }
                        })),
                )
        });
        let files: Vec<_> = files.collect();
        let is_empty = files.is_empty() && reading == 0 && problem.is_none();
        (!is_empty).then(|| {
            div()
                .flex()
                .flex_wrap()
                .gap_1()
                .children(files)
                .when(reading > 0, |b| b.child(caption("Reading...")))
                .children(problem.map(|problem| caption(problem).text_color(rgb(theme::PLAYHEAD))))
        })
    }

    /// Chooses which tools the AI has in this project.
    fn tools(&self, off: HashSet<Group>) -> impl IntoElement + use<> {
        let chats = self.chats.clone();
        let label = match off.len() {
            0 => "Tools".to_string(),
            n => format!("Tools ({n} off)"),
        };
        Button::new("chat-tools")
            .ghost()
            .xsmall()
            .label(label)
            .tooltip("What the AI can do here. Fewer tools leave small models more room")
            .dropdown_menu(move |menu, _, _| {
                Group::OPTIONAL.iter().fold(menu, |menu, &group| {
                    let chats = chats.clone();
                    let item = PopupMenuItem::new(group.name()).checked(!off.contains(&group));
                    menu.item(item.on_click(move |_, _, cx| {
                        chats.update(cx, |chats, cx| {
                            chats.change_saved(
                                |saved| {
                                    if !saved.off.remove(&group) {
                                        saved.off.insert(group);
                                    }
                                },
                                cx,
                            );
                        });
                    }))
                })
            })
    }

    /// Chooses the style guides that the project follows.
    fn guides(&self, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        let session = self.chats.read(cx).session.clone();
        let (project, all) = {
            let session = session.read(cx);
            let open = session.open.as_ref()?;
            let guides = session.guides.iter();
            let follows = |id| open.follows.contains(id);
            let guides = guides.map(|g| (g.id.clone(), g.name.clone(), follows(&g.id)));
            (open.id.clone(), guides.collect::<Vec<_>>())
        };
        let followed: Vec<_> = all.iter().filter(|g| g.2).map(|g| g.1.as_str()).collect();
        let label = match followed.as_slice() {
            [] => "No style guide".to_string(),
            names => format!("Style: {}", names.join(", ")),
        };
        let this = cx.entity();
        let button = Button::new("chat-guides")
            .ghost()
            .xsmall()
            .max_w_full()
            .label(label)
            .tooltip("The style guides that the AI follows in this project")
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                let menu = menu.scrollable(true).max_h(px(320.0));
                let menu = all.iter().fold(menu, |menu, (id, name, follows)| {
                    let (session, project) = (session.clone(), project.clone());
                    let (id, follows) = (id.clone(), *follows);
                    let item = PopupMenuItem::new(name.clone()).checked(follows);
                    menu.item(item.on_click(move |_, _, cx| {
                        session.update(cx, |s, cx| {
                            s.organize(|l| l.follow_guide(&project, &id, !follows), cx);
                        });
                    }))
                });
                let menu = match all.is_empty() {
                    true => menu,
                    false => menu.separator(),
                };
                let this = this.clone();
                let edit = PopupMenuItem::new("Style guides...");
                menu.item(edit.on_click(move |_, _, cx| {
                    this.update(cx, |_, cx| cx.emit(Event::Guides));
                }))
            });
        Some(div().flex().min_w_0().overflow_hidden().child(button))
    }

    fn composer(&self, cx: &mut Context<Self>) -> Div {
        let chat = self.chats.read(cx).current(cx);
        let saved = chat.map(|c| c.saved.clone()).unwrap_or_default();
        let run = chat.and_then(|c| c.run.as_ref());
        let (is_working, is_stopping) = (run.is_some(), run.is_some_and(Run::is_stopping));
        let is_empty = self.input.read(cx).value().trim().is_empty() && self.attachments.is_empty();
        let this = cx.entity();
        let plan_first = saved.plan_first;
        let attached = self.attached(cx);
        let tools = self.tools(saved.off);
        let guides = self.guides(cx);
        div()
            .flex_none()
            .p_2()
            .flex()
            .flex_col()
            .gap_1p5()
            .border_t_1()
            .border_color(rgb(theme::LINE))
            .children(guides)
            .children(attached)
            .child(
                div().id("chat-input").test_support().child(
                    Textarea::new(&self.input)
                        .aria_label("Message to the AI")
                        .small()
                        .on_paste(move |clipboard, _, cx| {
                            this.update(cx, |this, cx| this.paste(clipboard, cx))
                        }),
                ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(
                        Button::new("attach")
                            .ghost()
                            .xsmall()
                            .icon(IconName::Plus)
                            .tooltip("Attach pictures, PDF files or text")
                            .accessibility_label("Attach files")
                            .on_click(cx.listener(|this, _, _, cx| this.choose_files(cx))),
                    )
                    .child(tools)
                    .child(
                        self.button("plan-first", move |c, cx| {
                            c.change_saved(|saved| saved.plan_first = !plan_first, cx);
                        })
                        .map(|b| match plan_first {
                            true => b.secondary().selected(true),
                            false => b.ghost(),
                        })
                        .label("Plan first")
                        .tooltip("The AI shows its steps and waits until you agree"),
                    )
                    .child(div().flex_1())
                    .when(is_working, |row| {
                        row.child(
                            self.button("stop-chat", Chats::stop)
                                .outline()
                                .label(if is_stopping { "Stopping" } else { "Stop" })
                                .accessibility_label("Stop the AI")
                                .disabled(is_stopping),
                        )
                    })
                    .child(
                        Button::new("send-chat")
                            .primary()
                            .xsmall()
                            .label(if is_working { "Queue" } else { "Send" })
                            .tooltip(if is_working {
                                "Ask this when the AI is done (Return)"
                            } else {
                                "Return. Shift Return starts a new line"
                            })
                            .disabled(is_empty || self.reading > 0)
                            .on_click(cx.listener(|this, _, window, cx| this.send(window, cx))),
                    ),
            )
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum ToolState {
    Waiting,
    Working,
    Done,
    Failed,
}

/// What there is to see of a chat. Results are shown with their answer.
fn rows_of(chat: &Chat) -> Vec<Row> {
    let mut rows = Vec::new();
    for (i, entry) in chat.log.iter().enumerate() {
        rows.push(match entry {
            Entry::Asked(_) => Row::Asked(i),
            Entry::Answered(_) => Row::Answered(i),
            Entry::Reminded(_) => Row::Reminded(i),
            Entry::Summary(_) => Row::Summary(i),
            Entry::Results(_) => continue,
        });
    }
    if chat.run.is_some() {
        rows.push(Row::Now);
    } else if chat.problem.is_some() || chat.can_go_on() {
        rows.push(Row::Stopped);
    }
    rows
}

/// The last things that a helper did, and what it does now.
fn help_steps(steps: &[HelpStep]) -> Option<Div> {
    const MOST: usize = 5;
    let earlier = steps.len().saturating_sub(MOST);
    let shown = steps[earlier..].iter().map(|step| {
        let icon = match step.failed {
            None => Spinner::new().xsmall().into_any_element(),
            Some(false) => mark(IconName::Check, theme::AUDIO),
            Some(true) => mark(IconName::Close, theme::PLAYHEAD),
        };
        let gist = div()
            .min_w_0()
            .truncate()
            .text_color(rgb(theme::FAINT))
            .child(SharedString::from(gist(&step.call)));
        div()
            .flex()
            .items_center()
            .gap_1p5()
            .child(icon)
            .child(SharedString::from(label(&step.call.name)))
            .child(gist)
    });
    (!steps.is_empty()).then(|| {
        div()
            .ml_2()
            .pl_3()
            .border_l_2()
            .border_color(rgb(theme::LINE_STRONG))
            .flex()
            .flex_col()
            .gap_1()
            .text_xs()
            .text_color(rgb(theme::MUTED))
            .when(earlier > 0, |b| {
                let words = match earlier {
                    1 => "1 step before".into(),
                    n => format!("{n} steps before"),
                };
                b.child(caption(words))
            })
            .children(shown)
    })
}

/// What the AI is doing at this moment.
fn now(run: &Run) -> Div {
    let busy = |words: String| {
        div()
            .flex()
            .items_center()
            .gap_1p5()
            .text_xs()
            .text_color(rgb(theme::MUTED))
            .child(Spinner::new().xsmall())
            .child(SharedString::from(words))
    };
    if run.is_stopping() {
        return busy("Stopping".into());
    }
    match &run.doing {
        Doing::Waiting => busy("Thinking".into()),
        Doing::Tools => busy("Working".into()),
        Doing::Summarizing => busy("Summarizing the chat to make room".into()),
        Doing::Writing {
            thoughts,
            text,
            tool,
            letters,
        } => {
            let words = match tool {
                Some(tool) => format!("{}, {letters} letters", label(tool)),
                None if text.is_empty() => "Thinking".into(),
                None => "Writing".into(),
            };
            // The last line of its thoughts shows that something happens.
            let thought = thoughts.trim().lines().last().unwrap_or_default();
            let thought = (text.is_empty() && !thought.is_empty()).then(|| thought.to_string());
            div()
                .flex()
                .flex_col()
                .gap_1p5()
                .when(!text.trim().is_empty(), |b| {
                    let text = TextView::markdown("answer-now", text.trim().to_string());
                    b.child(text.selectable(true))
                })
                .child(busy(words))
                .children(thought.map(|thought| caption(thought).truncate()))
        }
    }
}

/// The few words of a tool's input that tell what it is about.
fn gist(call: &ToolCall) -> String {
    const TELLING: [&str; 15] = [
        "task",
        "who",
        "what",
        "prompt",
        "description",
        "media",
        "graphic",
        "effect",
        "kind",
        "name",
        "title",
        "track",
        "speed",
        "words",
        "address",
    ];
    let Ok(input) = &call.input else {
        return String::new();
    };
    let told = TELLING.iter().find_map(|name| input.get(name));
    let told = told.map(|value| match value.as_str() {
        Some(text) => text.to_string(),
        None => value.to_string(),
    });
    let at = ["at", "start", "to"]
        .iter()
        .find_map(|name| input.get(name)?.as_f64());
    let at = at.map(|at| format!("at {at} s"));
    told.into_iter().chain(at).collect::<Vec<_>>().join(", ")
}

/// What people type is not Markdown, so lines stay lines and signs stay signs.
fn as_written(text: &str) -> String {
    let mut result = String::new();
    for c in text.chars() {
        match c {
            '\n' => result.push_str("  \n"),
            '\\' | '`' | '*' | '_' | '{' | '}' | '[' | ']' | '<' | '>' | '(' | ')' | '#' | '+'
            | '-' | '.' | '!' | '|' | '~' | '&' | '$' => {
                result.push('\\');
                result.push(c);
            }
            c => result.push(c),
        }
    }
    result
}

fn mark(icon: IconName, color: u32) -> AnyElement {
    Icon::new(icon)
        .xsmall()
        .text_color(rgb(color))
        .into_any_element()
}

fn thumbnail(picture: Arc<Image>, height: f32) -> impl IntoElement {
    img(picture).h(px(height)).rounded(px(3.0))
}

fn card() -> Div {
    div()
        .flex_none()
        .mx_2()
        .mb_2()
        .p_2()
        .flex()
        .flex_col()
        .gap_1()
        .rounded(px(6.0))
        .bg(rgb(theme::RAISED))
        .text_xs()
}

/// A line that shows more when clicked.
fn fold_button(name: &str, words: SharedString, is_open: bool) -> Stateful<Div> {
    div()
        .id(SharedString::from(name.to_string()))
        .role(gpui_kit::accesskit::Role::Button)
        .aria_label(words)
        .cursor_pointer()
        .flex()
        .items_center()
        .gap_1()
        .text_xs()
        .text_color(rgb(theme::MUTED))
        .hover(|b| b.text_color(rgb(theme::TEXT)))
        .child(
            Icon::new(if is_open {
                IconName::ChevronDown
            } else {
                IconName::ChevronRight
            })
            .xsmall(),
        )
}

impl Render for ChatPanel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let this = cx.entity();
        let is_empty = self.rows.is_empty();
        let list = MessageScroller::new("chat-log", self.scroller.clone(), move |index, _, cx| {
            this.update(cx, |this, cx| this.row(index, cx))
        })
        .with_row_style(StyleRefinement::default().p_0())
        .size_full();
        let (header, plan, queue) = (self.header(cx), self.plan(cx), self.queue(cx));
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(theme::PANEL))
            .on_drop(cx.listener(|this, dropped: &ExternalPaths, _, cx| {
                // Or the window would put it on the timeline.
                cx.stop_propagation();
                this.attach(dropped.paths().to_vec(), cx);
            }))
            .child(header)
            .children(self.room(cx))
            .child(div().flex_1().min_h_0().map(|area| {
                if is_empty {
                    area.flex().items_center().justify_center().px_6().child(
                        caption(
                            "Ask for anything you can do here yourself. The AI sees your project \
                             and edits it, and you can undo everything it did in one step.",
                        )
                        .w_full()
                        .text_center(),
                    )
                } else {
                    area.child(list)
                }
            }))
            .children(plan)
            .children(queue)
            .child(self.composer(cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tools_say_what_they_are_about() {
        let call = |input| ToolCall {
            id: "1".into(),
            name: "add_clip".into(),
            input,
        };
        let added = call(Ok(json!({"media": "talk.mp4", "at": 2.5})));
        assert_eq!(gist(&added), "talk.mp4, at 2.5 s");
        assert_eq!(gist(&call(Ok(json!({"times": [1]})))), "");
        assert_eq!(gist(&call(Err("{".into()))), "");
    }

    #[test]
    fn typed_text_is_not_markdown() {
        assert_eq!(as_written("# 1*2\nb"), "\\# 1\\*2  \nb");
    }
}

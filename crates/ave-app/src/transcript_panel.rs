//! What is said on a track, to find places, correct words and make captions.

use std::ops::Range;
use std::rc::Rc;
use std::sync::Arc;

use ave_core::model::{Id, Overlay, Timeline, Track};
use ave_core::transcript::{Line, Transcripts, search};
use ave_store::{MediaItem, MediaKind};
use ave_tools::{Captions, as_track, is_stale, renew, said_about, track_of};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, ClickEvent, Context, Div, Entity, EventEmitter, FocusHandle, ListAlignment,
    ListState, SharedString, Stateful, Subscription, TestSupportExt, Window, div, list, px, rgb,
};
use serde_json::json;

use crate::Cancel;
use crate::finder::{Answer, Finder, look};
use crate::layout::clock;
use crate::listener::Listener;
use crate::session::Session;
use crate::theme::{self, faded};
use crate::widgets::{caption, choice, note, picker};

/// Places that are shown as close in meaning. Those further down rarely fit.
const MOST_CLOSE: usize = 10;

/// The styles of captions: their names here and in the graphic.
const STYLES: [(&str, &str); 3] = [
    ("Words pop in", "tiktok"),
    ("Highlight along the line", "karaoke"),
    ("Plain subtitles", "subtitle"),
];

pub enum Event {
    Closed,
    /// People want to set up the service that transcribes.
    Settings,
    /// They want to set up searching by meaning.
    SearchSettings,
}

pub struct TranscriptPanel {
    session: Entity<Session>,
    listener: Entity<Listener>,
    finder: Entity<Finder>,
    /// Where the keys go when a field is done.
    window_focus: FocusHandle,
    search: Entity<InputState>,
    by_meaning: bool,
    /// What was asked by meaning, and what came of it.
    asked: Option<(String, Answer<()>)>,
    /// The track or file that people chose, in which project.
    chosen: Option<(Id, Id)>,
    shown: Shown,
    /// Where the shown lines start, or what was searched for.
    rows: Vec<Row>,
    scroll: ListState,
    edit: Option<Editing>,
    /// The row at the playhead when it was drawn last.
    now: Option<usize>,
    _subscriptions: Vec<Subscription>,
}

/// What there is to show, worked out when something changed.
#[derive(Default)]
struct Shown {
    /// What it was worked out from.
    seen: Option<(Arc<Timeline>, Arc<Transcripts>, Option<Id>)>,
    track: Option<Id>,
    /// It is a file that is not on a track, or not looked at as part of one.
    /// Times are seconds in the file, and the track has the id of the file.
    is_file: bool,
    /// Tracks on which something can be said, with their names.
    tracks: Vec<(SharedString, Id)>,
    lines: Rc<Vec<Line>>,
    /// Files that were not transcribed yet, and all files.
    missing: Vec<String>,
    files: Vec<String>,
    /// Captions of this track that show something else than what is said.
    stale: Vec<Id>,
}

#[derive(Debug, Clone, PartialEq)]
struct Row {
    /// More than one if they were found together.
    lines: Range<usize>,
    /// Where to go when it is clicked.
    time: f64,
}

/// A line or a name that is being typed.
struct Editing {
    row: usize,
    field: Field,
    _subscription: Subscription,
}

enum Field {
    Text(Entity<TextareaState>),
    Speaker(Entity<InputState>),
}

impl EventEmitter<Event> for TranscriptPanel {}

impl TranscriptPanel {
    pub fn new(
        session: Entity<Session>,
        listener: Entity<Listener>,
        finder: Entity<Finder>,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search what is said"));
        let searched = cx.subscribe_in(&search, window, |this, _, event, _, cx| match event {
            InputEvent::PressEnter { .. } => this.press_enter(cx),
            InputEvent::Change => {
                this.stop_editing(cx);
                // Enter counts as a change too.
                let wanted = this.search.read(cx).value();
                if this.asked.as_ref().is_none_or(|(q, _)| q != wanted.trim()) {
                    this.asked = None;
                    this.find(cx);
                }
            }
            _ => {}
        });
        Self {
            _subscriptions: vec![
                searched,
                cx.observe(&session, |this, _, cx| this.update(cx)),
                cx.observe(&listener, |this, _, cx| this.update(cx)),
                // It may work now.
                cx.observe(&finder, |this, _, cx| this.find(cx)),
            ],
            session,
            listener,
            finder,
            window_focus,
            search,
            by_meaning: false,
            asked: None,
            chosen: None,
            shown: Shown::default(),
            rows: vec![],
            scroll: ListState::new(0, ListAlignment::Top, px(400.0)),
            edit: None,
            now: None,
        }
    }

    /// Works out what to show, if something is different now.
    fn update(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let said = self.listener.read(cx).said.clone();
        let Some(open) = &self.session.read(cx).open else {
            self.shown = Shown::default();
            self.rows.clear();
            self.scroll.reset(0);
            self.edit = None;
            self.asked = None;
            return;
        };
        let timeline = open.timeline.clone();
        let chosen = self.chosen.as_ref().filter(|(p, _)| *p == open.id);
        let selected = open.selected.last();
        let tracks = timeline.tracks.iter();
        let file = open
            .media
            .iter()
            .find(|m| m.kind != MediaKind::Image && chosen.is_some_and(|(_, id)| *id == m.id));
        let file = file.map(as_track);
        let tracks = tracks.filter(|t| !t.spoken_files().is_empty());
        let tracks: Vec<&Track> = tracks.chain(&file).collect();
        let is_known = |files: Vec<&str>| files.iter().any(|f| said.contains_key(*f));
        let track = tracks
            .iter()
            .find(|t| chosen.is_some_and(|(_, id)| *id == t.id))
            .or_else(|| {
                let holds = |id: &Id| tracks.iter().find(|t| t.clips.iter().any(|c| c.id == *id));
                selected.and_then(holds)
            })
            .or_else(|| tracks.iter().find(|t| is_known(t.spoken_files())))
            .or(tracks.first())
            .copied();
        let id = track.map(|t| t.id.clone());
        if let Some((old, then, shown)) = &self.shown.seen
            && Arc::ptr_eq(old, &timeline)
            && Arc::ptr_eq(then, &said)
            && *shown == id
        {
            return;
        }
        let files = track.map_or(vec![], |t| t.spoken_files());
        let files: Vec<String> = files.into_iter().map(Into::into).collect();
        let missing = files.iter().filter(|f| !said.contains_key(*f));
        let of_track = |o: &&Overlay| id.is_some() && track_of(o) == id.as_deref();
        let captions = timeline.tracks.iter().flat_map(|t| &t.overlays);
        let stale = captions
            .filter(of_track)
            .filter(|o| is_stale(&timeline, o, &said));
        let same_track = self.shown.track == id;
        let lines = Rc::new(track.map_or(vec![], |t| t.lines(&said)));
        if !same_track || lines != self.shown.lines {
            // What is typed is about a line that may be gone.
            self.edit = None;
        }
        self.shown = Shown {
            tracks: tracks
                .iter()
                .map(|t| (t.name.clone().into(), t.id.clone()))
                .collect(),
            lines,
            missing: missing.cloned().collect(),
            stale: stale.map(|o| o.id.clone()).collect(),
            files,
            is_file: file.is_some(),
            track: id.clone(),
            seen: Some((timeline, said, id)),
        };
        if !same_track {
            self.scroll.reset(0);
            self.rows.clear();
        }
        self.find(cx);
    }

    /// Lists the lines with the words that are searched for, or all of them.
    fn find(&mut self, cx: &mut Context<Self>) {
        let wanted = self.search.read(cx).value();
        let lines = &self.shown.lines;
        let rows: Vec<Row> = if wanted.trim().is_empty() {
            let rows = lines.iter().enumerate();
            let rows = rows.map(|(i, l)| Row {
                lines: i..i + 1,
                time: l.start,
            });
            rows.collect()
        } else if self.by_meaning {
            // Something else may be said now.
            match self.asked.take() {
                Some((asked, _)) if asked == wanted.trim() => self.ask(cx),
                _ => {}
            }
            vec![]
        } else {
            let found = search(lines, &wanted).into_iter().map(|f| Row {
                lines: f.line..f.line + 1,
                time: f.start,
            });
            found.collect()
        };
        self.show(rows, cx);
    }

    fn show(&mut self, rows: Vec<Row>, cx: &mut Context<Self>) {
        // It stays where it was scrolled to, as most edits change little.
        let top = self.scroll.logical_scroll_top();
        self.scroll.splice(0..self.rows.len(), rows.len());
        if top.item_ix < rows.len() {
            self.scroll.scroll_to(top);
        }
        self.rows = rows;
        self.now = None;
        cx.notify();
    }

    /// Looks for what is about the question in the search field.
    fn ask(&mut self, cx: &mut Context<Self>) {
        let question = self.search.read(cx).value().trim().to_string();
        let said = self.shown.seen.as_ref().map(|(_, said, _)| said.clone());
        let Some(said) = said.filter(|_| !question.is_empty()) else {
            return;
        };
        let (about, lines) = (question.clone(), [(*self.shown.lines).clone()]);
        let search = look(
            &self.finder,
            move |host, keys, cancel| said_about(host, keys, &about, &lines, &said, cancel),
            |this: &mut Self, found, cx| {
                let Some((_, answer)) = &mut this.asked else {
                    return;
                };
                match found {
                    Ok(found) => {
                        *answer = Answer::Found(());
                        let rows = found.into_iter().take(MOST_CLOSE).map(|fit| Row {
                            time: this.shown.lines[fit.lines.start].start,
                            lines: fit.lines,
                        });
                        let rows = rows.collect();
                        this.show(rows, cx);
                    }
                    Err(problem) => *answer = Answer::Failed(problem),
                }
                cx.notify();
            },
            cx,
        );
        self.asked = Some((question, Answer::Waiting(search)));
        cx.notify();
    }

    fn set_by_meaning(&mut self, by_meaning: bool, cx: &mut Context<Self>) {
        self.by_meaning = by_meaning;
        self.asked = None;
        self.stop_editing(cx);
        self.find(cx);
        if by_meaning {
            self.ask(cx);
        }
    }

    fn press_enter(&mut self, cx: &mut Context<Self>) {
        match &self.asked {
            Some((_, Answer::Waiting(_))) => {}
            Some((_, Answer::Found(()))) => self.go_to_next(cx),
            _ if self.by_meaning => self.ask(cx),
            _ => self.go_to_next(cx),
        }
    }

    fn is_searching(&self, cx: &App) -> bool {
        !self.search.read(cx).value().trim().is_empty()
    }

    /// Goes to the first place after the playhead with the words that are
    /// searched for, or to the first of all.
    fn go_to_next(&mut self, cx: &mut Context<Self>) {
        if !self.is_searching(cx) {
            return;
        }
        let position = self.position(cx);
        // By meaning, the best is first and not the earliest.
        let next = match self.by_meaning {
            true => self.row_at(position).map(|row| row + 1),
            false => self.rows.iter().position(|r| r.time > position + 0.05),
        };
        let next = next.filter(|n| *n < self.rows.len()).unwrap_or(0);
        if let Some(row) = self.rows.get(next) {
            let time = row.time;
            self.go_to(time, cx);
            self.scroll.scroll_to_reveal_item(next);
        }
    }

    fn position(&self, cx: &App) -> f64 {
        let open = self.session.read(cx).open.as_ref();
        open.map_or(0.0, |o| o.player.position())
    }

    fn line(&self, row: usize) -> Option<&Line> {
        self.shown.lines.get(self.rows.get(row)?.lines.start)
    }

    /// The row that is said at a time. A line stays the current one until the
    /// next begins.
    fn row_at(&self, position: f64) -> Option<usize> {
        if self.shown.is_file {
            return None;
        }
        let position = position + 0.001;
        if !(self.by_meaning && self.asked.is_some()) {
            return self.rows.iter().rposition(|r| r.time <= position);
        }
        let end = |row: &Row| {
            self.shown
                .lines
                .get(row.lines.end - 1)
                .map_or(0.0, |l| l.end)
        };
        let mut rows = self.rows.iter();
        rows.position(|r| r.time <= position && position < end(r))
    }

    fn choose(&mut self, track: Id, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        self.chosen = open.map(|o| (o.id.clone(), track));
        self.update(cx);
    }

    /// Shows what is said in a file: on the track that it is on, where people
    /// can jump to it, or else in all of it.
    pub fn show_file(&mut self, file: &MediaItem, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let mut tracks = open.timeline.tracks.iter();
        let track = tracks.find(|t| t.spoken_files().contains(&file.file.as_str()));
        if let Some(track) = track.map(|t| t.id.clone()) {
            self.choose(track, cx);
            return;
        }
        let name = Some(file.file.clone());
        self.listener.update(cx, |l, cx| l.watch(name, cx));
        self.choose(file.id.clone(), cx);
    }

    /// Puts a file on the timeline and shows what is said in it there.
    fn place(&mut self, file: &str, cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| s.place(file, cx));
        let open = self.session.read(cx).open.as_ref();
        let item = open.and_then(|o| o.media.iter().find(|m| m.id == file).cloned());
        if let Some(item) = item {
            self.show_file(&item, cx);
        }
    }

    fn click(
        &mut self,
        row: usize,
        event: &ClickEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(time) = self.rows.get(row).map(|r| r.time) else {
            return;
        };
        if event.click_count() > 1 {
            self.edit_text(row, window, cx);
            return;
        }
        self.window_focus.focus(window, cx);
        self.go_to(time, cx);
    }

    fn go_to(&self, time: f64, cx: &mut Context<Self>) {
        if self.shown.is_file {
            return;
        }
        self.session.update(cx, |s, cx| s.go_to(time, cx));
    }

    fn edit_text(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(text) = self.line(row).map(|l| l.text.clone()) else {
            return;
        };
        if self.rows[row].lines.len() > 1 {
            return;
        }
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 12)
                .submit_on_enter(true)
                .default_value(text)
        });
        let done = cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter { shift: false, .. } => {
                this.commit(cx);
                this.window_focus.focus(window, cx);
            }
            InputEvent::Blur => this.commit(cx),
            _ => cx.notify(),
        });
        input.update(cx, |i, cx| i.focus(window, cx));
        self.edit = Some(Editing {
            row,
            field: Field::Text(input),
            _subscription: done,
        });
        cx.notify();
    }

    fn edit_speaker(&mut self, row: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(name) = self.line(row).and_then(|l| l.speaker.clone()) else {
            return;
        };
        let input = cx.new(|cx| InputState::new(window, cx).default_value(name));
        let done = cx.subscribe_in(&input, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                this.commit(cx);
                this.window_focus.focus(window, cx);
            }
            InputEvent::Blur => this.commit(cx),
            _ => cx.notify(),
        });
        input.update(cx, |i, cx| {
            i.focus(window, cx);
            i.select_all(window, cx);
        });
        self.edit = Some(Editing {
            row,
            field: Field::Speaker(input),
            _subscription: done,
        });
        cx.notify();
    }

    fn stop_editing(&mut self, cx: &mut Context<Self>) {
        self.edit = None;
        cx.notify();
    }

    /// Saves what was typed.
    fn commit(&mut self, cx: &mut Context<Self>) {
        let Some(edit) = self.edit.take() else { return };
        cx.notify();
        let Some(line) = self.line(edit.row).cloned() else {
            return;
        };
        match edit.field {
            Field::Text(input) => {
                let text = input.read(cx).value().trim().to_string();
                if text != line.text {
                    self.listener.update(cx, |l, cx| {
                        let correct = |t: &mut ave_core::transcript::Transcript| {
                            t.correct(line.segment, &line.parts, &text);
                        };
                        l.change(&line.file, correct, cx);
                    });
                }
            }
            Field::Speaker(input) => {
                let name = input.read(cx).value().trim().to_string();
                let Some(old) = line.speaker.filter(|old| !name.is_empty() && *old != name) else {
                    return;
                };
                // In the whole track, as the AI does it too.
                for file in self.shown.files.clone() {
                    self.listener.update(cx, |l, cx| {
                        l.change(&file, |t| _ = t.rename_speaker(&old, &name), cx);
                    });
                }
            }
        }
    }

    fn add_captions(&mut self, style: &str, cx: &mut Context<Self>) {
        let Some(track) = self.shown.track.clone() else {
            return;
        };
        let settings = json!({ "style": style });
        let captions = Captions {
            track,
            part: None,
            settings: settings.as_object().cloned().unwrap_or_default(),
        };
        let said = self.listener.read(cx).said.clone();
        self.session.update(cx, |s, cx| {
            let Some(open) = &s.open else { return };
            let made = match captions.make(&open.timeline, &said) {
                Ok(overlay) => overlay,
                Err(e) => {
                    s.problem = Some(e.0);
                    cx.notify();
                    return;
                }
            };
            let added = s.edit("Add captions", |t| t.add_overlay(made), cx);
            if added.is_some() {
                s.select(added, false, cx);
            }
        });
    }

    fn update_captions(&mut self, cx: &mut Context<Self>) {
        let stale = self.shown.stale.clone();
        let said = self.listener.read(cx).said.clone();
        self.session.update(cx, |s, cx| {
            let Some(open) = &s.open else { return };
            let mut renewed = (*open.timeline).clone();
            let done = stale
                .iter()
                .try_for_each(|id| renew(&mut renewed, id, &said));
            if let Err(e) = done {
                s.problem = Some(e.0);
                cx.notify();
                return;
            }
            let put = |t: &mut Timeline| {
                *t = renewed;
                Ok(())
            };
            s.edit("Update captions", put, cx);
        });
    }

    fn transcribe(&mut self, again: bool, cx: &mut Context<Self>) {
        let files = match again {
            true => self.shown.files.clone(),
            false => self.shown.missing.clone(),
        };
        self.listener.update(cx, |l, cx| l.start(files, cx));
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        let menu_owner = this.clone();
        let can_repeat = !self.listener.read(cx).is_working()
            && !self.shown.files.is_empty()
            && self.shown.missing.len() < self.shown.files.len();
        let tracks = picker(
            "transcript-track",
            "Track",
            self.shown.tracks.clone(),
            self.shown.track.as_ref(),
            move |track, _, cx| this.update(cx, |this, cx| this.choose(track, cx)),
        );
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
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .map(|d| match self.shown.tracks.is_empty() {
                        true => d.child("Transcript"),
                        false => d.child(tracks),
                    }),
            )
            .child(
                Button::new("transcript-menu")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Ellipsis)
                    .accessibility_label("More about this transcript")
                    .dropdown_menu(move |menu, _, _| {
                        let (repeater, owner) = (menu_owner.clone(), menu_owner.clone());
                        menu.item(
                            PopupMenuItem::new("Transcribe again")
                                .disabled(!can_repeat)
                                .on_click(move |_, window, cx| {
                                    repeater.update(cx, |this, cx| this.ask_again(window, cx));
                                }),
                        )
                        .item(PopupMenuItem::new("Settings...").on_click(move |_, _, cx| {
                            owner.update(cx, |_, cx| cx.emit(Event::Settings))
                        }))
                    }),
            )
            .child(
                Button::new("close-transcript")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Close)
                    .accessibility_label("Close the transcript")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
            )
    }

    /// Corrections would be lost, so this asks first.
    fn ask_again(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        use gpui_kit::{PromptButton, PromptLevel};
        let answer = window.prompt(
            PromptLevel::Warning,
            "Transcribe this again?",
            Some("This replaces the transcript, also in other projects with the same files. What you corrected is lost."),
            &[
                PromptButton::ok("Transcribe again"),
                PromptButton::cancel("Cancel"),
            ],
            cx,
        );
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update(cx, |this, cx| this.transcribe(true, cx));
            }
        })
        .detach();
    }

    /// What is being done, what went wrong, and what can be done.
    fn state(&self, cx: &mut Context<Self>) -> Option<Div> {
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone())?;
        let listener = self.listener.read(cx);
        let area = || div().flex_none().flex().flex_col().gap_2().px_3().pt_3();
        if let Some(work) = &listener.work {
            let text = match work.project == project {
                true => work.in_words(),
                false => "Another project is being transcribed".into(),
            };
            return Some(
                area().child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(Spinner::new().xsmall())
                        .child(caption(text).flex_1())
                        .child(
                            Button::new("stop-transcribing")
                                .ghost()
                                .xsmall()
                                .label("Stop")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.listener.update(cx, Listener::stop);
                                })),
                        ),
                ),
            );
        }
        let failed = listener.failed.as_ref().filter(|(id, _)| *id == project);
        let failed = failed.map(|(_, problem)| problem.clone());
        let (missing, all) = (self.shown.missing.len(), self.shown.files.len());
        if missing == 0 && failed.is_none() {
            return None;
        }
        let has_failed = failed.is_some();
        let text = match () {
            () if missing == 0 => None,
            () if missing < all => Some(format!("{missing} of {all} files have no transcript yet")),
            () => Some(
                "A transcript lets you search what is said, jump to it and make captions".into(),
            ),
        };
        Some(
            area()
                .children(failed.map(|p| note(theme::PLAYHEAD, p)))
                .children(text.map(caption))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .when(missing > 0, |row| {
                            row.child(
                                Button::new("transcribe")
                                    .primary()
                                    .xsmall()
                                    .label("Transcribe")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.transcribe(false, cx);
                                    })),
                            )
                        })
                        .when(has_failed, |row| {
                            row.child(
                                Button::new("transcript-settings")
                                    .ghost()
                                    .xsmall()
                                    .label("Settings...")
                                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Settings))),
                            )
                        }),
                ),
        )
    }

    /// The search, and what can be made of the transcript.
    fn tools(&self, cx: &mut Context<Self>) -> Div {
        let this = cx.entity();
        let count = self.rows.len();
        let is_stale = !self.shown.stale.is_empty();
        let by_meaning = self.by_meaning;
        let asked = self.asked.as_ref().map(|(_, answer)| answer);
        let failed = match asked {
            Some(Answer::Failed(problem)) => Some(problem.clone()),
            _ => None,
        };
        let file = self.shown.track.clone().filter(|_| self.shown.is_file);
        div()
            .flex_none()
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        div().flex_1().min_w_0().child(
                            Input::new(&self.search)
                                .id("transcript-search")
                                .aria_label("Search what is said")
                                .small()
                                .cleanable(true),
                        ),
                    )
                    .child(
                        choice(Button::new("transcript-by-meaning"), by_meaning)
                            .xsmall()
                            .label("By meaning")
                            .tooltip("Find what people talk about, whatever the words are")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_by_meaning(!by_meaning, cx);
                            })),
                    ),
            )
            .children(failed.map(|problem| {
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap_2()
                    .child(note(theme::PLAYHEAD, problem))
                    .child(
                        Button::new("transcript-search-settings")
                            .ghost()
                            .xsmall()
                            .label("Settings...")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::SearchSettings))),
                    )
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .when_some(file, |row, file| {
                        row.child(
                            Button::new("place-file")
                                .outline()
                                .xsmall()
                                .label("Add to the timeline")
                                .on_click(cx.listener(move |this, _, _, cx| this.place(&file, cx))),
                        )
                    })
                    .when(!self.shown.is_file, |row| {
                        row.child(
                            Button::new("add-captions")
                                .outline()
                                .xsmall()
                                .label("Add captions")
                                .dropdown_caret(true)
                                .dropdown_menu(move |menu, _, _| {
                                    STYLES.iter().fold(menu, |menu, &(name, style)| {
                                        let this = this.clone();
                                        let item = PopupMenuItem::new(name);
                                        menu.item(item.on_click(move |_, _, cx| {
                                            this.update(cx, |this, cx| {
                                                this.add_captions(style, cx)
                                            });
                                        }))
                                    })
                                }),
                        )
                    })
                    .when(is_stale, |row| {
                        row.child(
                            Button::new("update-captions")
                                .primary()
                                .xsmall()
                                .label("Update captions")
                                .tooltip("They show something else than what is said now")
                                .on_click(cx.listener(|this, _, _, cx| this.update_captions(cx))),
                        )
                    })
                    .child(div().flex_1())
                    .when(self.is_searching(cx), |row| {
                        row.child(caption(match asked {
                            Some(Answer::Waiting(_)) => "Searching".into(),
                            Some(Answer::Failed(_)) => String::new(),
                            Some(Answer::Found(())) => "The closest first".into(),
                            None if by_meaning => "Press Enter".into(),
                            None if count == 0 => "Not found".into(),
                            None => format!("{count} found"),
                        }))
                    }),
            )
    }

    /// What a row says, with who says it if that changes in it.
    fn text(&self, row: usize) -> String {
        let lines = self.rows[row].lines.clone();
        let lines = self.shown.lines.get(lines).unwrap_or_default();
        let mut text = String::new();
        let mut speaker = lines.first().and_then(|l| l.speaker.as_ref());
        for (i, line) in lines.iter().enumerate() {
            if line.speaker.as_ref() != speaker {
                speaker = line.speaker.as_ref();
                text += &format!("\n{}: ", speaker.map_or("Someone", String::as_str));
            } else if i > 0 {
                text.push(' ');
            }
            text += &line.text;
        }
        text
    }

    fn row(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let Some(line) = self.line(index) else {
            return div().into_any_element();
        };
        let is_now = self.now == Some(index);
        let edit = self.edit.as_ref().filter(|e| e.row == index);
        let edit = edit.map(|e| &e.field);
        let id = |name: &str| SharedString::from(format!("{name}-{index}"));
        let before = index.checked_sub(1).and_then(|i| self.line(i));
        // Who speaks is only said when that changes.
        let changes =
            self.is_searching(cx) || before.is_none_or(|before| before.speaker != line.speaker);
        let speaker = match (&line.speaker, edit) {
            (_, Some(Field::Speaker(input))) => Some(
                Input::new(input)
                    .id(id("speaker-name"))
                    .aria_label("Name of the speaker")
                    .xsmall()
                    .into_any_element(),
            ),
            (Some(name), _) if changes => Some(
                Button::new(id("speaker"))
                    .ghost()
                    .xsmall()
                    .label(name.clone())
                    .tooltip("Rename everywhere on this track")
                    .accessibility_label(format!("Rename {name}"))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        // Clicking the line would end it again.
                        cx.stop_propagation();
                        this.edit_speaker(index, window, cx);
                    }))
                    .into_any_element(),
            ),
            _ => None,
        };
        let text: Stateful<Div> = match edit {
            Some(Field::Text(input)) => div()
                .id(id("line-text"))
                .child(Textarea::new(input).aria_label("What is said").small()),
            _ => div()
                .id(id("line-text"))
                .text_color(rgb(if is_now { theme::TEXT } else { theme::MUTED }))
                .child(SharedString::from(self.text(index))),
        };
        let can_edit = self.rows[index].lines.len() == 1;
        let is_typing = edit.is_some();
        div()
            .id(id("line"))
            .mx_1p5()
            .mb_1()
            .px_1p5()
            .py_1()
            .rounded(px(4.0))
            .when(is_now, |r| r.bg(faded(theme::ACCENT, 0.15)))
            .when(!is_typing, |r| {
                r.hover(|r| r.bg(rgb(theme::RAISED))).on_click(cx.listener(
                    move |this, event, window, cx| {
                        this.click(index, event, window, cx);
                    },
                ))
            })
            .children(speaker.map(|s| div().flex().mb_0p5().ml(px(-4.0)).child(s)))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .h(px(18.0))
                    .child(
                        div()
                            .flex_1()
                            .font_family("Menlo")
                            .text_xs()
                            .text_color(rgb(theme::FAINT))
                            .child(clock(line.start)),
                    )
                    .when(is_now && !is_typing && can_edit, |row| {
                        row.child(
                            Button::new(id("edit-line"))
                                .ghost()
                                .xsmall()
                                .label("Edit")
                                .tooltip("Correct the words. You can also double-click a line")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.edit_text(index, window, cx);
                                })),
                        )
                    }),
            )
            .child(text)
            .test_support()
            .into_any_element()
    }

    fn lines(&self, cx: &mut Context<Self>) -> Div {
        let this = cx.entity();
        div().flex_1().min_h_0().child(
            list(self.scroll.clone(), move |index, _, cx| {
                this.update(cx, |this, cx| this.row(index, cx))
            })
            .size_full(),
        )
    }
}

impl Render for TranscriptPanel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let open = self.session.read(cx).open.as_ref();
        let is_playing = open.is_some_and(|o| o.player.is_playing());
        let position = self.position(cx);
        let now = self.row_at(position);
        if now != self.now {
            self.now = now;
            if let Some(now) = now.filter(|_| is_playing && self.edit.is_none()) {
                self.scroll.scroll_to_reveal_item(now);
            }
        }
        let has_files = !self.shown.files.is_empty();
        let is_known = self.shown.missing.len() < self.shown.files.len();
        let nothing = if !has_files {
            Some("Add a clip with sound to the timeline to see what is said in it")
        } else if is_known && self.shown.lines.is_empty() {
            Some(match self.shown.is_file {
                true => "Nothing is said in this file",
                false => "Nothing is said on this track",
            })
        } else {
            None
        };
        div()
            .id("transcript")
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(theme::PANEL))
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                // Leaving a field keeps what was typed, this does not.
                if this.edit.is_some() {
                    this.stop_editing(cx);
                    this.window_focus.focus(window, cx);
                } else if this.is_searching(cx) {
                    this.search.update(cx, |s, cx| s.set_value("", window, cx));
                    this.find(cx);
                    this.window_focus.focus(window, cx);
                } else {
                    this.window_focus.focus(window, cx);
                    cx.propagate();
                }
            }))
            .child(self.header(cx))
            .children(self.state(cx))
            .children(nothing.map(|text| caption(text).p_3()))
            .when(!self.shown.lines.is_empty(), |panel| {
                panel.child(self.tools(cx)).child(self.lines(cx))
            })
    }
}

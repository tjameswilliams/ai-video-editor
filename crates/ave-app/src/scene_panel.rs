//! The scenes on a track with what can be seen in them, to find a moment.

use std::sync::Arc;

use ave_core::model::{Id, Timeline, Track, TrackKind};
use ave_core::scenes::{Scene, Scenes, Shot};
use ave_store::{MediaItem, MediaKind};
use ave_tools::{as_track, in_order};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, App, Context, Div, Entity, EventEmitter, FocusHandle, ListAlignment, ListState,
    ObjectFit, PromptButton, PromptLevel, SharedString, Subscription, TestSupportExt, Window, div,
    img, list, px, rgb,
};

use crate::Cancel;
use crate::finder::{Answer, Finder, look};
use crate::layout::clock;
use crate::previews::Previews;
use crate::session::Session;
use crate::theme::{self, faded};
use crate::viewer::{Task, Viewer};
use crate::widgets::{caption, choice, note, picker};

/// Scenes that are shown as close in meaning. Those further down rarely fit.
const MOST_CLOSE: usize = 10;

/// How easily a change in the picture counts as a cut.
const CUTS: [(&str, f64); 3] = [
    ("Find again with more cuts", 0.15),
    ("Find again", ave_media::USUAL_CUT),
    ("Find again with fewer cuts", 0.5),
];

pub enum Event {
    Closed,
    /// People want to choose the model that looks.
    Settings,
    /// They want to set up searching by meaning.
    SearchSettings,
}

pub struct ScenePanel {
    session: Entity<Session>,
    viewer: Entity<Viewer>,
    finder: Entity<Finder>,
    previews: Entity<Previews>,
    /// Where the keys go when a field is done.
    window_focus: FocusHandle,
    search: Entity<InputState>,
    by_meaning: bool,
    /// What was asked by meaning, and what came of it.
    asked: Option<(String, Answer<()>)>,
    /// The track or file that people chose, in which project.
    chosen: Option<(Id, Id)>,
    shown: Shown,
    /// Which of the scenes are listed.
    rows: Vec<usize>,
    scroll: ListState,
    /// The row at the playhead when it was drawn last.
    now: Option<usize>,
    _subscriptions: Vec<Subscription>,
}

/// What there is to show, worked out when something changed.
#[derive(Default)]
struct Shown {
    /// What it was worked out from.
    seen: Option<(Arc<Timeline>, Arc<Scenes>, Option<Id>)>,
    track: Option<Id>,
    /// It is a file that is not on a track. Times are seconds in the file, and
    /// the track has the id of the file.
    is_file: bool,
    /// Tracks with videos, with their names.
    tracks: Vec<(SharedString, Id)>,
    shots: Vec<(Shot, Scene)>,
    /// Files whose scenes were not found yet, and all files.
    missing: Vec<String>,
    files: Vec<String>,
    /// How many scenes of the files nobody has looked at, also if they are cut
    /// out here.
    open: usize,
    is_described: bool,
}

impl EventEmitter<Event> for ScenePanel {}

impl ScenePanel {
    pub fn new(
        session: Entity<Session>,
        viewer: Entity<Viewer>,
        finder: Entity<Finder>,
        previews: Entity<Previews>,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search what is seen"));
        let searched = cx.subscribe_in(&search, window, |this, _, event, _, cx| match event {
            InputEvent::PressEnter { .. } => this.press_enter(cx),
            InputEvent::Change => {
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
                cx.observe(&viewer, |this, _, cx| this.update(cx)),
                cx.observe(&previews, |_, _, cx| cx.notify()),
                // It may work now.
                cx.observe(&finder, |this, _, cx| this.find(cx)),
            ],
            session,
            viewer,
            finder,
            previews,
            window_focus,
            search,
            by_meaning: false,
            asked: None,
            chosen: None,
            shown: Shown::default(),
            rows: vec![],
            scroll: ListState::new(0, ListAlignment::Top, px(400.0)),
            now: None,
        }
    }

    /// Works out what to show, if something is different now.
    fn update(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let scenes = self.viewer.read(cx).scenes.clone();
        let Some(open) = &self.session.read(cx).open else {
            self.shown = Shown::default();
            self.rows.clear();
            self.scroll.reset(0);
            self.asked = None;
            return;
        };
        let timeline = open.timeline.clone();
        let chosen = self.chosen.as_ref().filter(|(p, _)| *p == open.id);
        let mut media = open.media.iter();
        let file =
            media.find(|m| m.kind == MediaKind::Video && chosen.is_some_and(|(_, id)| *id == m.id));
        let file = file.map(as_track);
        let is_filmed = |t: &&Track| t.kind == TrackKind::Video && !t.clips.is_empty();
        let tracks = timeline.tracks.iter().filter(is_filmed);
        let tracks: Vec<&Track> = tracks.chain(&file).collect();
        let is_known = |t: &Track| t.filmed_files().iter().any(|f| scenes.contains_key(*f));
        let holds = |id: &Id| tracks.iter().find(|t| t.clips.iter().any(|c| c.id == *id));
        let track = tracks
            .iter()
            .find(|t| chosen.is_some_and(|(_, id)| *id == t.id))
            .or_else(|| open.selected.last().and_then(holds))
            .or_else(|| tracks.iter().find(|t| is_known(t)))
            .or(tracks.first())
            .copied();
        let id = track.map(|t| t.id.clone());
        if let Some((old, then, shown)) = &self.shown.seen
            && Arc::ptr_eq(old, &timeline)
            && Arc::ptr_eq(then, &scenes)
            && *shown == id
        {
            return;
        }
        let files = track.map_or(vec![], Track::filmed_files);
        let known = files.iter().filter_map(|f| scenes.get(*f));
        let known: Vec<&Scene> = known.flatten().collect();
        let shots = track.map_or(vec![], |t| t.shots(&scenes)).into_iter();
        let shots = shots.filter_map(|shot| {
            let scene = shot.of(&scenes)?.clone();
            Some((shot, scene))
        });
        let same_track = self.shown.track == id;
        let missing = files.iter().filter(|f| !scenes.contains_key(**f));
        let missing = missing.map(|f| f.to_string()).collect();
        let open = known.iter().filter(|s| !s.is_described()).count();
        self.shown = Shown {
            tracks: tracks
                .iter()
                .map(|t| (t.name.clone().into(), t.id.clone()))
                .collect(),
            shots: shots.collect(),
            missing,
            open,
            is_described: open < known.len(),
            files: files.into_iter().map(Into::into).collect(),
            is_file: file.is_some_and(|f| Some(&f.id) == id.as_ref()),
            track: id.clone(),
            seen: Some((timeline, scenes.clone(), id)),
        };
        if !same_track {
            self.scroll.reset(0);
            self.rows.clear();
        }
        self.previews.update(cx, |p, cx| {
            for file in &self.shown.files {
                if let Some(scenes) = scenes.get(file) {
                    p.want_scenes(file, scenes, cx);
                }
            }
        });
        self.find(cx);
    }

    /// Lists the scenes with the words that are searched for, or all of them.
    fn find(&mut self, cx: &mut Context<Self>) {
        let wanted = self.search.read(cx).value();
        let all = self.shown.shots.iter().enumerate();
        let rows = if wanted.trim().is_empty() {
            all.map(|(i, _)| i).collect()
        } else if self.by_meaning {
            // Something else may be seen now.
            match self.asked.take() {
                Some((asked, _)) if asked == wanted.trim() => self.ask(cx),
                _ => {}
            }
            vec![]
        } else {
            let fits = all.filter(|(_, (_, scene))| scene.matches(&wanted));
            fits.map(|(i, _)| i).collect()
        };
        self.show(rows, cx);
    }

    fn show(&mut self, rows: Vec<usize>, cx: &mut Context<Self>) {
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

    /// Looks for scenes that are about the question in the search field.
    fn ask(&mut self, cx: &mut Context<Self>) {
        let question = self.search.read(cx).value().trim().to_string();
        let shots = self.shown.shots.iter().enumerate();
        let shots = shots.filter(|(_, (_, scene))| scene.is_described());
        let (places, texts): (Vec<usize>, Vec<String>) =
            shots.map(|(i, (_, scene))| (i, scene.in_words())).unzip();
        if question.is_empty() || texts.is_empty() {
            return;
        }
        let about = question.clone();
        let search = look(
            &self.finder,
            move |host, keys, cancel| in_order(host, keys, &about, &texts, cancel),
            move |this: &mut Self, found, cx| {
                let Some((_, answer)) = &mut this.asked else {
                    return;
                };
                match found {
                    Ok(found) => {
                        *answer = Answer::Found(());
                        let rows = found.into_iter().take(MOST_CLOSE);
                        let rows = rows.map(|i| places[i]).collect();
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
        self.find(cx);
        if by_meaning {
            self.ask(cx);
        }
    }

    fn press_enter(&mut self, cx: &mut Context<Self>) {
        match &self.asked {
            Some((_, Answer::Waiting(_))) => {}
            None | Some((_, Answer::Failed(_))) if self.by_meaning => self.ask(cx),
            _ => self.go_to_next(cx),
        }
    }

    fn is_searching(&self, cx: &App) -> bool {
        !self.search.read(cx).value().trim().is_empty()
    }

    /// Goes to the next scene that was found, and after the last to the first.
    fn go_to_next(&mut self, cx: &mut Context<Self>) {
        if !self.is_searching(cx) {
            return;
        }
        let position = self.position(cx);
        // By meaning, the best is first and not the earliest.
        let next = match self.by_meaning {
            true => self.row_at(position).map(|row| row + 1),
            false => {
                let start = |row: &usize| self.shown.shots[*row].0.start;
                self.rows.iter().position(|r| start(r) > position + 0.05)
            }
        };
        let next = next.filter(|n| *n < self.rows.len()).unwrap_or(0);
        if next < self.rows.len() {
            self.go_to(next, cx);
            self.scroll.scroll_to_reveal_item(next);
        }
    }

    fn position(&self, cx: &App) -> f64 {
        let open = self.session.read(cx).open.as_ref();
        open.map_or(0.0, |o| o.player.position())
    }

    /// The row of the scene that is seen at a time.
    fn row_at(&self, position: f64) -> Option<usize> {
        if self.shown.is_file {
            return None;
        }
        // Where clips overlap, the later one is in front.
        self.rows.iter().rposition(|row| {
            let (shot, _) = &self.shown.shots[*row];
            shot.start <= position + 0.001 && position + 0.001 < shot.end
        })
    }

    fn go_to(&self, row: usize, cx: &mut Context<Self>) {
        let shot = self.rows.get(row).map(|r| &self.shown.shots[*r].0);
        if let Some(shot) = shot.filter(|_| !self.shown.is_file) {
            let time = shot.start;
            self.session.update(cx, |s, cx| s.go_to(time, cx));
        }
    }

    fn choose(&mut self, track: Id, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        self.chosen = open.map(|o| (o.id.clone(), track));
        self.update(cx);
    }

    /// Shows the scenes of a file: on the track that it is on, where people can
    /// jump to them, or else in all of it.
    pub fn show_file(&mut self, file: &MediaItem, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let mut tracks = open.timeline.tracks.iter();
        let track = tracks.find(|t| t.filmed_files().contains(&file.file.as_str()));
        if let Some(track) = track.map(|t| t.id.clone()) {
            self.choose(track, cx);
            return;
        }
        let name = Some(file.file.clone());
        self.viewer.update(cx, |v, cx| v.watch(name, cx));
        self.choose(file.id.clone(), cx);
    }

    /// Puts a file on the timeline and shows its scenes there.
    fn place(&mut self, file: &str, cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| s.place(file, cx));
        let open = self.session.read(cx).open.as_ref();
        let item = open.and_then(|o| o.media.iter().find(|m| m.id == file).cloned());
        if let Some(item) = item {
            self.show_file(&item, cx);
        }
    }

    fn start(&self, files: Vec<String>, task: Task, cx: &mut Context<Self>) {
        self.viewer.update(cx, |v, cx| v.start(files, task, cx));
    }

    fn header(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        let menu_owner = this.clone();
        let is_known = self.shown.missing.len() < self.shown.files.len();
        let can_repeat = !self.viewer.read(cx).is_working() && is_known;
        let is_described = self.shown.is_described;
        let tracks = picker(
            "scenes-track",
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
                        true => d.child("Scenes"),
                        false => d.child(tracks),
                    }),
            )
            .child(
                Button::new("scenes-menu")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Ellipsis)
                    .accessibility_label("More about these scenes")
                    .dropdown_menu(move |menu, _, _| {
                        let menu = CUTS.iter().fold(menu, |menu, &(name, threshold)| {
                            let owner = menu_owner.clone();
                            let item = PopupMenuItem::new(name).disabled(!can_repeat);
                            menu.item(item.on_click(move |_, window, cx| {
                                let task = Task::Find(threshold);
                                owner.update(cx, |this, cx| this.repeat(task, window, cx));
                            }))
                        });
                        let (again, owner) = (menu_owner.clone(), menu_owner.clone());
                        menu.item(
                            PopupMenuItem::new("Describe again")
                                .disabled(!can_repeat || !is_described)
                                .on_click(move |_, window, cx| {
                                    let task = Task::Describe(true);
                                    again.update(cx, |this, cx| this.repeat(task, window, cx));
                                }),
                        )
                        .separator()
                        .item(
                            PopupMenuItem::new("AI Models...").on_click(move |_, _, cx| {
                                owner.update(cx, |_, cx| cx.emit(Event::Settings))
                            }),
                        )
                    }),
            )
            .child(
                Button::new("close-scenes")
                    .ghost()
                    .xsmall()
                    .icon(IconName::Close)
                    .accessibility_label("Close the scenes")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
            )
    }

    /// Does something again with all files. Descriptions would be lost, so this
    /// asks first if there are any.
    fn repeat(&mut self, task: Task, window: &mut Window, cx: &mut Context<Self>) {
        let files = self.shown.files.clone();
        if !self.shown.is_described {
            self.start(files, task, cx);
            return;
        }
        let (title, text, verb) = match task {
            Task::Find(_) => (
                "Find the scenes again?",
                "Scenes that begin or end somewhere else then lose their descriptions, also in other projects with the same files.",
                "Find again",
            ),
            Task::Describe(_) => (
                "Describe all scenes again?",
                "This replaces their descriptions, also in other projects with the same files. The AI model looks at every scene again, which may cost money.",
                "Describe again",
            ),
        };
        let answers = [PromptButton::ok(verb), PromptButton::cancel("Cancel")];
        let answer = window.prompt(PromptLevel::Warning, title, Some(text), &answers, cx);
        cx.spawn(async move |this, cx| {
            if answer.await == Ok(0) {
                let _ = this.update(cx, |this, cx| this.start(files, task, cx));
            }
        })
        .detach();
    }

    /// What is being done, what went wrong, and what can be done.
    fn state(&self, cx: &mut Context<Self>) -> Option<Div> {
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone())?;
        let viewer = self.viewer.read(cx);
        let area = || div().flex_none().flex().flex_col().gap_2().px_3().pt_3();
        if let Some(work) = &viewer.work {
            let text = match work.project == project {
                true => work.in_words(),
                false => "The scenes of another project are being found".into(),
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
                            Button::new("stop-scenes")
                                .ghost()
                                .xsmall()
                                .label("Stop")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.viewer.update(cx, Viewer::stop);
                                })),
                        ),
                ),
            );
        }
        let failed = viewer.failed.as_ref().filter(|(id, _)| *id == project);
        let failed = failed.map(|(_, problem)| problem.clone());
        let (missing, all, open) = (
            self.shown.missing.len(),
            self.shown.files.len(),
            self.shown.open,
        );
        if missing == 0 && open == 0 && failed.is_none() {
            return None;
        }
        let has_failed = failed.is_some();
        let text = match () {
            () if missing == all => Some(
                "The app finds where the picture cuts, so that you can jump from scene to scene. This happens on your computer.".into(),
            ),
            () if missing > 0 => Some(format!("{missing} of {all} files were not searched yet")),
            () if open > 0 => {
                let scenes = match open {
                    1 => "1 scene has no description yet".into(),
                    open => format!("{open} scenes have no description yet"),
                };
                Some(format!(
                    "{scenes}. Your AI model can look at a picture of each, so that you can search for what is in it."
                ))
            }
            () => None,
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
                                Button::new("find-scenes")
                                    .primary()
                                    .xsmall()
                                    .label("Find scenes")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let files = this.shown.missing.clone();
                                        this.start(files, Task::Find(ave_media::USUAL_CUT), cx);
                                    })),
                            )
                        })
                        .when(missing == 0 && open > 0, |row| {
                            row.child(
                                Button::new("describe-scenes")
                                    .primary()
                                    .xsmall()
                                    .label("Describe")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        let files = this.shown.files.clone();
                                        this.start(files, Task::Describe(false), cx);
                                    })),
                            )
                        })
                        .when(has_failed, |row| {
                            row.child(
                                Button::new("scenes-settings")
                                    .ghost()
                                    .xsmall()
                                    .label("AI settings...")
                                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Settings))),
                            )
                        }),
                ),
        )
    }

    /// The search, and what can be done with a file.
    fn tools(&self, cx: &mut Context<Self>) -> Div {
        let count = self.rows.len();
        let by_meaning = self.by_meaning;
        let asked = self.asked.as_ref().map(|(_, answer)| answer);
        let failed = match asked {
            Some(Answer::Failed(problem)) => Some(problem.clone()),
            _ => None,
        };
        let file = self.shown.track.clone().filter(|_| self.shown.is_file);
        let found = self.is_searching(cx).then(|| match asked {
            Some(Answer::Waiting(_)) => "Searching".into(),
            Some(Answer::Failed(_)) => String::new(),
            Some(Answer::Found(())) => "The closest first".into(),
            None if by_meaning => "Press Enter".into(),
            None if count == 0 => "Not found".into(),
            None => format!("{count} found"),
        });
        div()
            .flex_none()
            .flex()
            .flex_col()
            .gap_2()
            .p_3()
            .when(self.shown.is_described, |tools| {
                tools.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(
                            div().flex_1().min_w_0().child(
                                Input::new(&self.search)
                                    .id("scene-search")
                                    .aria_label("Search what is seen")
                                    .small()
                                    .cleanable(true),
                            ),
                        )
                        .child(
                            choice(Button::new("scenes-by-meaning"), by_meaning)
                                .xsmall()
                                .label("By meaning")
                                .tooltip("Find what is seen, whatever the words are")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.set_by_meaning(!by_meaning, cx);
                                })),
                        ),
                )
            })
            .children(failed.map(|problem| {
                div()
                    .flex()
                    .flex_col()
                    .items_start()
                    .gap_2()
                    .child(note(theme::PLAYHEAD, problem))
                    .child(
                        Button::new("scene-search-settings")
                            .ghost()
                            .xsmall()
                            .label("Settings...")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::SearchSettings))),
                    )
            }))
            .when(file.is_some() || found.is_some(), |tools| {
                tools.child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .children(file.map(|file| {
                            Button::new("place-scene-file")
                                .outline()
                                .xsmall()
                                .label("Add to the timeline")
                                .on_click(cx.listener(move |this, _, _, cx| this.place(&file, cx)))
                        }))
                        .child(div().flex_1())
                        .children(found.map(caption)),
                )
            })
    }

    fn row(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let shown = self.rows.get(index).and_then(|r| self.shown.shots.get(*r));
        let Some((shot, scene)) = shown else {
            return div().into_any_element();
        };
        let is_now = self.now == Some(index);
        let still = self.previews.read(cx).scene(&shot.file, scene).cloned();
        let times = format!("{}  {:.1}s", clock(shot.start), shot.end - shot.start);
        let about: SharedString = scene.about.clone().into();
        let tags = scene.tags.join(", ");
        let row = div()
            .id(SharedString::from(format!("scene-{index}")))
            .w_full()
            .p_1p5()
            .flex()
            .gap_2()
            .rounded(px(4.0))
            .when(is_now, |r| r.bg(faded(theme::ACCENT, 0.15)))
            .hover(|r| r.bg(rgb(theme::RAISED)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.window_focus.focus(window, cx);
                this.go_to(index, cx);
            }))
            .child(
                div()
                    .flex_none()
                    .w(px(96.0))
                    .h(px(54.0))
                    .rounded_sm()
                    .overflow_hidden()
                    .bg(rgb(theme::APP))
                    .children(still.map(|s| img(s).size_full().object_fit(ObjectFit::Contain))),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .font_family("Menlo")
                            .text_xs()
                            .text_color(rgb(theme::FAINT))
                            .child(times),
                    )
                    .when(scene.is_described(), |text| {
                        let color = if is_now { theme::TEXT } else { theme::MUTED };
                        text.child(div().text_xs().text_color(rgb(color)).child(about))
                    })
                    .when(!tags.is_empty(), |text| {
                        text.child(note(theme::FAINT, tags))
                    }),
            )
            .test_support();
        // Only something as wide as the list makes long descriptions wrap.
        div().w_full().px_1p5().pb_1().child(row).into_any_element()
    }
}

impl Render for ScenePanel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let open = self.session.read(cx).open.as_ref();
        let is_playing = open.is_some_and(|o| o.player.is_playing());
        let now = self.row_at(self.position(cx));
        if now != self.now {
            self.now = now;
            if let Some(now) = now.filter(|_| is_playing) {
                self.scroll.scroll_to_reveal_item(now);
            }
        }
        let is_known = self.shown.missing.len() < self.shown.files.len();
        let nothing = if self.shown.files.is_empty() {
            Some("Add a video to the timeline to see its scenes")
        } else if is_known && self.shown.shots.is_empty() {
            Some("There is nothing to see here")
        } else {
            None
        };
        let this = cx.entity();
        div()
            .id("scenes")
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(theme::PANEL))
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                this.window_focus.focus(window, cx);
                if this.is_searching(cx) {
                    this.search.update(cx, |s, cx| s.set_value("", window, cx));
                    this.find(cx);
                } else {
                    cx.propagate();
                }
            }))
            .child(self.header(cx))
            .children(self.state(cx))
            .children(nothing.map(|text| caption(text).p_3()))
            .when(!self.shown.shots.is_empty(), |panel| {
                panel.child(self.tools(cx)).child(
                    div().flex_1().min_h_0().child(
                        list(self.scroll.clone(), move |index, _, cx| {
                            this.update(cx, |this, cx| this.row(index, cx))
                        })
                        .size_full(),
                    ),
                )
            })
    }
}

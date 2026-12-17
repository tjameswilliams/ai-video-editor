//! The form to make something with a ComfyUI workflow. What is in it depends on
//! the workflow.

use std::collections::BTreeMap;

use ave_connect::{Field, Given, Role, Takes, Workflow};
use ave_core::edit::Edge;
use ave_core::model::Id;
use ave_store::{MediaItem, MediaKind};
use ave_tools::{Source, Wish, wish_again};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::prelude::*;
use gpui_kit::{AnyElement, Context, Div, Entity, EventEmitter, SharedString, Window, div, px};
use serde_json::Value;

use crate::comfy_settings::{read_value, write_value};
use crate::maker::Maker;
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, dialog, note, picker, row};

/// The workflow that was used last.
const LAST: &str = "last-workflow";
/// Files to choose from in a menu. Others can be typed.
const MOST_FILES: usize = 30;

pub enum Event {
    Closed,
    /// People want to add workflows first.
    Settings,
}

pub struct MakeForm {
    session: Entity<Session>,
    maker: Entity<Maker>,
    project: Id,
    /// What is made again, if anything.
    again: Option<MediaItem>,
    workflow: Option<Workflow>,
    /// One for each field of the workflow.
    entries: Vec<Entry>,
    name: Entity<InputState>,
    shrinks: bool,
    takes_place: bool,
    shows_guide: bool,
    problem: Option<String>,
}

/// How a field is filled in.
enum Entry {
    Line(Entity<InputState>),
    /// Also for lists of files, one on each line.
    Text(Entity<TextareaState>),
    Switch(bool),
    Choice(Option<String>),
}

impl EventEmitter<Event> for MakeForm {}

impl MakeForm {
    /// With `again`, it starts with what that item was made with.
    pub fn new(
        session: Entity<Session>,
        maker: Entity<Maker>,
        project: Id,
        again: Option<MediaItem>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let name = cx.new(|cx| InputState::new(window, cx).placeholder("From the prompt"));
        let last: Option<String> = session.update(cx, |s, _| s.setting(LAST));
        let mut this = Self {
            session,
            project,
            workflow: None,
            entries: vec![],
            name,
            shrinks: true,
            takes_place: again.as_ref().is_some_and(|item| item.on_timeline),
            shows_guide: false,
            problem: None,
            again: None,
            maker,
        };
        let mut given = Given::new();
        let usable = this.usable(cx);
        let preferred = || usable.iter().find(|w| w.is_preferred);
        let last = usable.iter().find(|w| Some(&w.id) == last.as_ref());
        let mut workflow = last.or_else(preferred).or(usable.first()).cloned();
        if let Some(item) = again {
            match wish_again(&item, &this.maker.read(cx).workflows) {
                Ok(wish) => {
                    given = this.with_names(wish.given, &wish.workflow, cx);
                    workflow = Some(wish.workflow);
                }
                Err(e) => this.problem = Some(e),
            }
            this.again = Some(item);
        }
        if let Some(workflow) = workflow {
            this.show(workflow, &given, window, cx);
        }
        this
    }

    /// Workflows that people want used and that work.
    fn usable(&self, cx: &Context<Self>) -> Vec<Workflow> {
        let all = self.maker.read(cx).workflows.iter();
        all.filter(|w| !w.is_off && w.can_run()).cloned().collect()
    }

    /// What was made remembers its files by their names in the library, which
    /// say nothing to people.
    fn with_names(&self, given: Given, workflow: &Workflow, cx: &Context<Self>) -> Given {
        let media = self.media(cx);
        let named = |text: &str| {
            let is_it = |m: &&MediaItem| text.starts_with(m.file.as_str());
            match media.iter().find(is_it) {
                Some(item) => format!("{}{}", self.call(item, cx), &text[item.file.len()..]),
                None => text.into(),
            }
        };
        let rename = |(key, value): (String, Value)| {
            let field = workflow.fields.iter().find(|f| f.key == key);
            let value = match value {
                value if !field.is_some_and(|f| f.takes.is_file()) => value,
                Value::String(text) => named(&text).into(),
                Value::Array(all) => {
                    let all = all.iter().filter_map(Value::as_str);
                    all.map(|text| Value::from(named(text))).collect()
                }
                value => value,
            };
            (key, value)
        };
        given.into_iter().map(rename).collect()
    }

    fn media(&self, cx: &Context<Self>) -> Vec<MediaItem> {
        let open = self.session.read(cx).open.as_ref();
        open.map(|o| o.media.clone()).unwrap_or_default()
    }

    /// What to write for a file: its name, or its id if others are called the
    /// same.
    fn call(&self, item: &MediaItem, cx: &Context<Self>) -> String {
        let media = self.media(cx);
        let name = &item.details.name;
        let same = media.iter().filter(|m| m.details.name == *name).count();
        match same {
            0 | 1 => name.clone(),
            _ => item.id.chars().take(8).collect(),
        }
    }

    /// Shows the fields of a workflow, filled in with what is given.
    fn show(
        &mut self,
        workflow: Workflow,
        given: &Given,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let entries = workflow.fields.iter().map(|field| {
            let given = given.get(&field.key);
            let usual = workflow.usual_value(field);
            let text = match given {
                Some(Value::Array(all)) => {
                    let lines: Vec<String> = all.iter().map(write_value).collect();
                    lines.join("\n")
                }
                Some(value) => write_value(value),
                None => String::new(),
            };
            let long = matches!(field.role, Role::Prompt | Role::Negative);
            match field.takes {
                Takes::Switch => {
                    let on = given.or(usual.as_ref()).and_then(Value::as_bool);
                    Entry::Switch(on.unwrap_or(false))
                }
                Takes::Choice if !field.options.is_empty() => {
                    Entry::Choice(Some(text).filter(|t| !t.is_empty()))
                }
                _ if field.role.is_list() || long => {
                    let rows = match field.role {
                        Role::Prompt => (4, 9),
                        _ => (2, 5),
                    };
                    let hint = match field.role.is_list() {
                        true => format!("Up to {}, one on each line", field.room()),
                        false => String::new(),
                    };
                    Entry::Text(cx.new(|cx| {
                        TextareaState::new(window, cx)
                            .auto_grow(rows.0, rows.1)
                            .placeholder(hint)
                            .default_value(text)
                    }))
                }
                _ => {
                    let hint = self.hint(field, usual.as_ref());
                    Entry::Line(cx.new(|cx| {
                        InputState::new(window, cx)
                            .placeholder(hint)
                            .default_value(text)
                    }))
                }
            }
        });
        self.entries = entries.collect();
        self.workflow = Some(workflow);
        self.focus(window, cx);
        cx.notify();
    }

    /// What an empty field stands for.
    fn hint(&self, field: &Field, usual: Option<&Value>) -> String {
        let seed = self.again.as_ref().and_then(|item| item.origin.seed);
        match (field.role, usual) {
            (Role::Seed, _) => match seed {
                Some(seed) => format!("Another one each time. It was {seed}"),
                None => "Another one each time".into(),
            },
            _ if field.takes.is_file() => "A name, also with @3.5 or @2-5 for a part".into(),
            (_, Some(value)) if field.takes != Takes::Text => write_value(value),
            _ => String::new(),
        }
    }

    pub fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(Entry::Text(first)) = self
            .entries
            .iter()
            .find(|entry| matches!(entry, Entry::Text(_)))
        {
            first.update(cx, |i, cx| i.focus(window, cx));
        }
    }

    /// Looks at the workflows again, after people changed some.
    pub fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let usable = self.usable(cx);
        let same = |w: &&Workflow| self.workflow.as_ref().is_some_and(|now| now.id == w.id);
        match usable.iter().find(same).or(usable.first()).cloned() {
            Some(new) if Some(&new) == self.workflow.as_ref() => {}
            Some(new) => self.change_workflow(new, window, cx),
            None => self.workflow = None,
        }
        self.focus(window, cx);
        cx.notify();
    }

    fn choose_workflow(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(new) = self.usable(cx).into_iter().find(|w| w.id == id) {
            self.change_workflow(new, window, cx);
        }
    }

    /// Goes on with another workflow. What fits there too is kept.
    fn change_workflow(&mut self, new: Workflow, window: &mut Window, cx: &mut Context<Self>) {
        let mut given = Given::new();
        if let Some(old) = &self.workflow {
            for field in &new.fields {
                let same = |f: &Field| match f.role {
                    Role::Other => f.key == field.key && f.takes == field.takes,
                    role => role == field.role,
                };
                let at = old.fields.iter().position(same);
                let value =
                    at.and_then(|at| self.value(&old.fields[at], &self.entries[at], cx).ok());
                if let Some(value) = value.flatten() {
                    given.insert(field.key.clone(), value);
                }
            }
        }
        self.problem = None;
        self.show(new, &given, window, cx);
    }

    /// What is filled in. Nothing for an empty field.
    fn value(
        &self,
        field: &Field,
        entry: &Entry,
        cx: &Context<Self>,
    ) -> Result<Option<Value>, String> {
        let text = match entry {
            Entry::Switch(on) => return Ok(Some((*on).into())),
            Entry::Choice(choice) => return Ok(choice.clone().map(Value::from)),
            Entry::Line(input) => input.read(cx).value().to_string(),
            Entry::Text(input) => input.read(cx).value().to_string(),
        };
        if !field.role.is_list() {
            return read_value(field.takes, &text, &field.label);
        }
        let lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
        let lines: Vec<Value> = lines.map(Value::from).collect();
        Ok((!lines.is_empty()).then(|| lines.into()))
    }

    fn given(&self, workflow: &Workflow, cx: &Context<Self>) -> Result<Given, String> {
        let media = self.media(cx);
        let session = self.session.read(cx);
        let open = session.open.as_ref().filter(|o| o.id == self.project);
        let open = open.ok_or("The project is not open any more")?;
        let mut given = Given::new();
        for (field, entry) in workflow.fields.iter().zip(&self.entries) {
            let Some(value) = self.value(field, entry, cx)? else {
                if field.is_needed {
                    return Err(format!("{} is needed", field.label));
                }
                continue;
            };
            if field.takes.is_file() {
                let files = match &value {
                    Value::Array(files) => files.iter().filter_map(Value::as_str).collect(),
                    one => Vec::from_iter(one.as_str()),
                };
                for file in files {
                    Source::find(file, field.takes, Edge::End, &media, &open.timeline)
                        .map_err(|e| format!("{}: {e}", field.label))?;
                }
            }
            given.insert(field.key.clone(), value);
        }
        Ok(given)
    }

    fn start(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let Some(workflow) = self.workflow.clone() else {
            return;
        };
        let given = match self.given(&workflow, cx) {
            Ok(given) => given,
            Err(problem) => {
                self.problem = Some(problem);
                return;
            }
        };
        self.session
            .update(cx, |s, _| s.set_setting(LAST, &workflow.id));
        let name = self.name.read(cx).value().trim().to_string();
        let wish = Wish {
            workflow,
            given,
            name: Some(name).filter(|n| !n.is_empty()),
            shrink: Some(self.shrinks),
        };
        let replaces = self.again.clone().filter(|_| self.takes_place);
        let project = self.project.clone();
        self.maker
            .update(cx, |m, cx| m.start(&project, wish, replaces, cx));
        cx.emit(Event::Closed);
    }

    /// Writes a file into a field, or adds it to a list.
    fn put(&mut self, at: usize, file: &str, window: &mut Window, cx: &mut Context<Self>) {
        match &self.entries[at] {
            Entry::Line(input) => {
                let file = file.to_string();
                input.update(cx, |i, cx| i.set_value(file, window, cx));
            }
            Entry::Text(input) => input.update(cx, |i, cx| {
                let now = i.value().trim_end().to_string();
                let text = match now.is_empty() {
                    true => file.to_string(),
                    false => format!("{now}\n{file}"),
                };
                i.set_value(text, window, cx);
            }),
            _ => {}
        }
        cx.notify();
    }

    /// The menu with files that fit into a field.
    fn files_button(&self, at: usize, field: &Field, cx: &mut Context<Self>) -> AnyElement {
        let fits = |item: &MediaItem| match field.takes {
            Takes::Picture => item.kind != MediaKind::Audio,
            Takes::Sound => item.kind != MediaKind::Image,
            _ => item.kind == MediaKind::Video,
        };
        let media = self.media(cx);
        let edge = match field.role {
            Role::LastPicture => "first frame",
            _ => "last frame",
        };
        let mut items: Vec<(SharedString, String)> = vec![];
        let open = self.session.read(cx).open.as_ref();
        if let Some(open) = open
            && let [selected] = open.selected.as_slice()
            && let Some(clip) = open.timeline.clip(selected)
            && media.iter().any(|m| m.file == clip.file && fits(m))
        {
            items.push(("The selected clip".into(), selected.clone()));
        }
        for item in media.iter().filter(|m| fits(m)).take(MOST_FILES) {
            let name = &item.details.name;
            let label = match field.takes == Takes::Picture && item.kind == MediaKind::Video {
                true => format!("{name} ({edge})"),
                false => name.clone(),
            };
            items.push((label.into(), self.call(item, cx)));
        }
        let this = cx.entity();
        Button::new(("make-file", at))
            .outline()
            .xsmall()
            .label("Choose")
            .accessibility_label(format!("Choose {}", field.label))
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                if items.is_empty() {
                    return menu.item(PopupMenuItem::new("Import something first").disabled(true));
                }
                items.iter().fold(menu, |menu, (label, file)| {
                    let (this, file) = (this.clone(), file.clone());
                    let item = PopupMenuItem::new(label.clone());
                    menu.item(item.on_click(move |_, window, cx| {
                        this.update(cx, |this, cx| this.put(at, &file, window, cx));
                    }))
                })
            })
            .into_any_element()
    }

    fn field_row(&self, at: usize, field: &Field, cx: &mut Context<Self>) -> Div {
        let label = SharedString::from(match field.is_needed {
            true => format!("{} (needed)", field.label),
            false => field.label.clone(),
        });
        let id = format!("make-{}", field.key);
        let control = match &self.entries[at] {
            Entry::Switch(on) => Checkbox::new(SharedString::from(id))
                .checked(*on)
                .small()
                .accessibility_label(field.label.clone())
                .on_click(cx.listener(move |this, on: &bool, _, cx| {
                    this.entries[at] = Entry::Switch(*on);
                    cx.notify();
                }))
                .into_any_element(),
            Entry::Choice(now) => {
                let usual = self.workflow.as_ref().and_then(|w| w.usual_value(field));
                let usual = usual.as_ref().map(write_value).unwrap_or_default();
                let mut all = vec![(SharedString::from(format!("Usual: {usual}")), None)];
                let options = field.options.iter();
                all.extend(options.map(|o| (o.clone().into(), Some(o.clone()))));
                let this = cx.entity();
                picker(
                    SharedString::from(id),
                    field.label.clone(),
                    all,
                    Some(now),
                    move |choice, _, cx| {
                        this.update(cx, |this, cx| {
                            this.entries[at] = Entry::Choice(choice);
                            cx.notify();
                        });
                    },
                )
            }
            Entry::Line(input) => Input::new(input)
                .id(SharedString::from(id))
                .aria_label(field.label.clone())
                .small()
                .into_any_element(),
            Entry::Text(input) => Textarea::new(input)
                .aria_label(field.label.clone())
                .small()
                .into_any_element(),
        };
        let is_file = field.takes.is_file();
        let unit = (field.in_frames || field.role == Role::Length).then(|| caption("seconds"));
        let mut about = field.about.trim().to_string();
        if let (true, Some(most)) = (is_file, field.max) {
            about += &format!(" At most {most} seconds.");
        }
        let control = div()
            .child(div().flex_1().min_w_0().child(control))
            .children(unit)
            .when(is_file, |r| r.child(self.files_button(at, field, cx)));
        div()
            .flex()
            .flex_col()
            .gap_0p5()
            .child(row(label, control))
            .when(!about.trim().is_empty(), |d| {
                d.child(caption(about.trim().to_string()).pl(px(112.0)))
            })
    }

    fn fields(&self, workflow: &Workflow, cx: &mut Context<Self>) -> AnyElement {
        // The ones people always fill in come first.
        let mut order: Vec<usize> = (0..workflow.fields.len()).collect();
        order.sort_by_key(|&at| {
            let field = &workflow.fields[at];
            (
                field.role != Role::Prompt,
                !field.is_needed,
                field.role == Role::Other,
            )
        });
        let rows: Vec<_> = order
            .into_iter()
            .map(|at| self.field_row(at, &workflow.fields[at], cx))
            .collect();
        div()
            .id("make-fields")
            .max_h(px(430.0))
            .overflow_y_scroll()
            .pr_2()
            .flex()
            .flex_col()
            .gap_2()
            .children(rows)
            .into_any_element()
    }

    fn workflow_row(&self, workflow: &Workflow, cx: &mut Context<Self>) -> Div {
        let mut by_kind: BTreeMap<&str, Vec<Workflow>> = BTreeMap::new();
        for workflow in self.usable(cx) {
            let kind = workflow.kind.name();
            by_kind.entry(kind).or_default().push(workflow);
        }
        let all = by_kind.into_iter().flat_map(|(kind, all)| {
            let label = move |w: &Workflow| SharedString::from(format!("{}: {kind}", w.name));
            all.into_iter().map(move |w| (label(&w), w.id))
        });
        let this = cx.entity();
        let pick = picker(
            "make-workflow",
            "Workflow",
            all.collect(),
            Some(&workflow.id),
            move |id: String, window, cx| {
                this.update(cx, |this, cx| this.choose_workflow(&id, window, cx));
            },
        );
        let has_guide = !workflow.guide().is_empty();
        row(
            "Workflow",
            div().child(pick).when(has_guide, |r| {
                r.child(
                    Button::new("make-guide")
                        .ghost()
                        .xsmall()
                        .label(match self.shows_guide {
                            true => "Hide the prompt guide",
                            false => "Prompt guide",
                        })
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.shows_guide = !this.shows_guide;
                            cx.notify();
                        })),
                )
            }),
        )
    }
}

impl Render for MakeForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let title = match self.again {
            Some(_) => "Make it again",
            None => "Generate with ComfyUI",
        };
        let workflow = self.workflow.clone();
        let takes_video = |w: &Workflow| w.fields.iter().any(|f| f.takes == Takes::Video);
        let content = match &workflow {
            Some(workflow) => {
                let about = workflow.about.trim().to_string();
                let guide = self.shows_guide.then(|| {
                    div()
                        .id("make-guide-text")
                        .max_h(px(220.0))
                        .overflow_y_scroll()
                        .child(caption(workflow.guide().to_string()))
                });
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(self.workflow_row(workflow, cx))
                    .when(!about.is_empty(), |d| d.child(caption(about)))
                    .children(guide)
                    .child(self.fields(workflow, cx))
                    .child(row(
                        "Name",
                        div().child(
                            Input::new(&self.name)
                                .id("make-name")
                                .aria_label("Name")
                                .small(),
                        ),
                    ))
                    .when(takes_video(workflow), |d| {
                        d.child(
                            Checkbox::new("make-shrink")
                                .label("Make much larger videos smaller first, which is faster")
                                .small()
                                .checked(self.shrinks)
                                .on_click(cx.listener(|this, on: &bool, _, cx| {
                                    this.shrinks = *on;
                                    cx.notify();
                                })),
                        )
                    })
                    .when(self.again.as_ref().is_some_and(|i| i.on_timeline), |d| {
                        d.child(
                            Checkbox::new("make-in-place")
                                .label("Show the new one on the timeline instead of the old one")
                                .small()
                                .checked(self.takes_place)
                                .on_click(cx.listener(|this, on: &bool, _, cx| {
                                    this.takes_place = *on;
                                    cx.notify();
                                })),
                        )
                    })
            }
            None => div().child(caption(
                "There are no workflows yet. Add some from ComfyUI in the settings.",
            )),
        };
        dialog(title, px(600.0), |panel| {
            panel
                .child(content)
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(
                            Button::new("make-settings")
                                .ghost()
                                .small()
                                .label("ComfyUI settings...")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Settings))),
                        )
                        .child(div().flex_1())
                        .child(
                            Button::new("cancel-make")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Event::Closed))),
                        )
                        .when(workflow.is_some(), |buttons| {
                            buttons.child(
                                Button::new("start-make")
                                    .primary()
                                    .small()
                                    .label("Generate")
                                    .on_click(cx.listener(|this, _, _, cx| this.start(cx))),
                            )
                        }),
                )
        })
    }
}

//! The form for a new project, and for the settings of one.

use ave_core::edit::EditError;
use ave_core::model::{Id, Timeline};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Entity, EventEmitter, SharedString, Subscription, TestSupportExt, Window, div, px, rgb,
};

use crate::export_form::parse_size;
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, choice, dialog};

/// The sizes and speeds the original offers.
pub const SIZES: [(&str, u32, u32); 6] = [
    ("FHD landscape", 1920, 1080),
    ("4K UHD", 3840, 2160),
    ("HD", 1280, 720),
    ("Vertical / shorts", 1080, 1920),
    ("Square", 1080, 1080),
    ("IG portrait 4:5", 1080, 1350),
];
const SPEEDS: [f64; 5] = [24.0, 25.0, 30.0, 50.0, 60.0];

pub struct ProjectForm {
    session: Entity<Session>,
    purpose: Purpose,
    name: Entity<InputState>,
    description: Entity<TextareaState>,
    /// None for the one that is typed.
    size: Option<(u32, u32)>,
    custom: Entity<InputState>,
    speed: f64,
    /// What can be chosen: the usual ones, and the one the project has.
    speeds: Vec<f64>,
    problem: Option<String>,
    _subscriptions: Vec<Subscription>,
}

enum Purpose {
    /// In this folder, or at the top level.
    New(Option<Id>),
    Change(Id),
}

pub struct Closed;

impl EventEmitter<Closed> for ProjectForm {}

impl ProjectForm {
    /// For a new project, in a folder or at the top level.
    pub fn new(
        session: Entity<Session>,
        folder: Option<Id>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let start = Timeline::default();
        Self::build(session, Purpose::New(folder), ("", ""), &start, window, cx)
    }

    /// For the settings of the open project.
    pub fn of_open(
        session: Entity<Session>,
        window: &mut Window,
        cx: &mut gpui_kit::App,
    ) -> Option<Entity<Self>> {
        let now = session.read(cx);
        let open = now.open.as_ref()?;
        let project = now.projects.iter().find(|p| p.id == open.id)?.clone();
        let timeline = open.timeline.clone();
        Some(cx.new(|cx| {
            let words = (project.name.as_str(), project.description.as_str());
            let purpose = Purpose::Change(project.id.clone());
            Self::build(session, purpose, words, &timeline, window, cx)
        }))
    }

    fn build(
        session: Entity<Session>,
        purpose: Purpose,
        (name, description): (&str, &str),
        timeline: &Timeline,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let size = (timeline.width, timeline.height);
        let is_listed = SIZES.iter().any(|(_, w, h)| (*w, *h) == size);
        let typed_size = match is_listed {
            true => String::new(),
            false => format!("{}x{}", size.0, size.1),
        };
        let (name, description) = (name.to_string(), description.to_string());
        let name = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Project name")
                .default_value(name)
        });
        let description = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 6)
                .placeholder("What it is about, if you like")
                .default_value(description)
        });
        let custom = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("1440x900")
                .default_value(typed_size)
        });
        name.update(cx, |name, cx| name.focus(window, cx));
        let entered =
            |this: &mut Self, _: Entity<InputState>, event: &InputEvent, cx: &mut Context<Self>| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.save(cx);
                }
            };
        let speed = timeline.frame_rate;
        let mut speeds = SPEEDS.to_vec();
        if !speeds.contains(&speed) {
            speeds.push(speed);
        }
        Self {
            _subscriptions: vec![cx.subscribe(&name, entered), cx.subscribe(&custom, entered)],
            session,
            purpose,
            name,
            description,
            size: is_listed.then_some(size),
            custom,
            speed,
            speeds,
            problem: None,
        }
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let size = match self.size {
            Some(size) => Ok(size),
            None => parse_size(&self.custom.read(cx).value()),
        };
        let size = match size {
            Ok(size) => size,
            Err(problem) => {
                self.problem = Some(problem);
                return;
            }
        };
        let name = self.name.read(cx).value();
        let description = self.description.read(cx).value();
        let description = description.trim();
        let speed = self.speed;
        let is_saved = self.session.update(cx, |s, cx| match &self.purpose {
            Purpose::New(folder) => {
                let is_made = s.create_project(&name, folder.as_deref(), size, speed, cx);
                let id = s.open.as_ref().map(|o| o.id.clone());
                if let Some(id) = id.filter(|_| is_made && !description.is_empty()) {
                    s.describe_project(&id, description, cx);
                }
                is_made
            }
            Purpose::Change(id) => {
                let listed = s.projects.iter().find(|p| p.id == *id);
                let Some(before) = listed.map(|p| (p.name.clone(), p.description.clone())) else {
                    return true;
                };
                if before.0 != name.trim() && !s.rename_project(id, &name, cx) {
                    return false;
                }
                if before.1 != description {
                    s.describe_project(id, description, cx);
                }
                let shape = |t: &Timeline| (t.width, t.height, t.frame_rate);
                let wanted = (size.0, size.1, speed);
                let open = s.open.as_ref().filter(|o| o.id == *id);
                if open.is_some_and(|o| shape(&o.timeline) != wanted) {
                    let change = |t: &mut Timeline| {
                        (t.width, t.height, t.frame_rate) = wanted;
                        Ok::<_, EditError>(())
                    };
                    s.edit("Change project settings", change, cx);
                }
                true
            }
        });
        if is_saved {
            cx.emit(Closed);
        } else {
            self.problem = self.session.read(cx).problem.clone();
        }
    }
}

impl Render for ProjectForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let is_new = matches!(self.purpose, Purpose::New(_));
        let sizes = SIZES.iter().enumerate().map(|(i, (name, w, h))| {
            let size = Some((*w, *h));
            choice(Button::new(("size", i)), self.size == size)
                .small()
                .label(format!("{w} x {h}  {name}"))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.size = size;
                    cx.notify();
                }))
        });
        let sizes: Vec<_> = sizes.collect();
        let custom = choice(Button::new("custom-size"), self.size.is_none())
            .small()
            .label("Custom")
            .on_click(cx.listener(|this, _, window, cx| {
                this.size = None;
                this.custom.update(cx, |c, cx| c.focus(window, cx));
                cx.notify();
            }));
        let speeds = self.speeds.iter().enumerate().map(|(i, &speed)| {
            choice(Button::new(("speed", i)), self.speed == speed)
                .small()
                .label(format!("{speed} fps"))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.speed = speed;
                    cx.notify();
                }))
        });
        let speeds: Vec<_> = speeds.collect();
        let (title, done) = match is_new {
            true => ("New project", "Create project"),
            false => ("Project settings", "Save"),
        };
        dialog(title, px(380.0), |panel| {
            panel
                .child(
                    div()
                        .id("project-name")
                        .test_support()
                        .child(Input::new(&self.name).aria_label("Name").small()),
                )
                .child(
                    div().id("project-description").test_support().child(
                        Textarea::new(&self.description)
                            .aria_label("Description")
                            .small(),
                    ),
                )
                .child(caption("Size"))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap_1()
                        .children(sizes)
                        .child(custom),
                )
                .when(self.size.is_none(), |p| {
                    let custom = Input::new(&self.custom).aria_label("Width and height");
                    let custom = div().id("typed-size").test_support().child(custom.small());
                    p.child(custom)
                })
                .child(caption("Speed"))
                .child(div().flex().flex_wrap().gap_1().children(speeds))
                .when(!is_new, |p| {
                    p.child(caption(
                        "A new size or speed changes the whole project. You can undo that.",
                    ))
                })
                .children(self.problem.clone().map(|problem| {
                    div()
                        .text_xs()
                        .text_color(rgb(theme::PLAYHEAD))
                        .child(SharedString::from(problem))
                }))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .pt_1()
                        .child(
                            Button::new("cancel")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-project")
                                .primary()
                                .small()
                                .label(done)
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

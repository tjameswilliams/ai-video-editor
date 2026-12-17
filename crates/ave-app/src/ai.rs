//! Graphics being written by AI, while editing goes on.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Access, Cancel, Doing, Error, Job, Keys, Model, Settings, Stage, WriteError};
use ave_core::edit::EditError;
use ave_core::model::{Id, Overlay, Placement, Timeline};
use ave_graphics::Properties;
use ave_graphics::script::SCRIPT;
use ave_tools::{merge, rules_in_words, size_in};
use gpui_kit::component::Sizable;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::prelude::*;
use gpui_kit::{App, Context, Div, Entity, SharedString, div, px, rgb};

use crate::session::Session;
use crate::theme;

const REVIEWS: &str = "ai-reviews";

pub struct Ai {
    session: Entity<Session>,
    pub keys: Arc<dyn Keys>,
    pub settings: Settings,
    /// Whether a model looks at every graphic that was written.
    pub reviews: bool,
    pub state: State,
}

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Working {
        wish: Wish,
        stage: Stage,
        cancel: Cancel,
    },
    /// Why is in the session's `problem`, where there is more room for it.
    Failed(Wish),
}

/// What people asked for.
#[derive(Clone)]
pub struct Wish {
    pub project: Id,
    pub request: String,
    pub target: Target,
}

#[derive(Clone)]
pub enum Target {
    New { start: f64, seconds: f64 },
    Graphic(Id),
}

enum Message {
    Stage(Stage),
    /// Nothing if people stopped it.
    Ended(Result<Option<Properties>, String>),
}

impl Ai {
    pub fn new(session: Entity<Session>, keys: Arc<dyn Keys>, cx: &mut Context<Self>) -> Self {
        let (settings, reviews) = session.update(cx, |s, _| {
            (
                s.setting(ave_tools::MODELS).unwrap_or_default(),
                s.setting(REVIEWS).unwrap_or_default(),
            )
        });
        Self {
            session,
            keys,
            settings,
            reviews,
            state: State::Idle,
        }
    }

    pub fn set_settings(&mut self, settings: Settings, cx: &mut Context<Self>) {
        self.session
            .update(cx, |s, _| s.set_setting(ave_tools::MODELS, &settings));
        self.settings = settings;
        cx.notify();
    }

    pub fn set_reviews(&mut self, on: bool, cx: &mut Context<Self>) {
        self.session.update(cx, |s, _| s.set_setting(REVIEWS, &on));
        self.reviews = on;
        cx.notify();
    }

    pub fn is_working(&self) -> bool {
        matches!(self.state, State::Working { .. })
    }

    /// How far the work on this graphic is, if it is being changed.
    pub fn progress_of(&self, graphic: &str) -> Option<String> {
        match &self.state {
            State::Working { wish, stage, .. } => match &wish.target {
                Target::Graphic(id) if id == graphic => Some(words(*stage)),
                _ => None,
            },
            _ => None,
        }
    }

    /// Starts writing. Does nothing while something else is being written.
    pub fn start(&mut self, wish: Wish, cx: &mut Context<Self>) {
        if self.is_working() {
            return;
        }
        let Some(job) = self.job(&wish, cx) else {
            return;
        };
        self.session.update(cx, |s, _| s.problem = None);
        let cancel = Cancel::default();
        let (tell, told) = async_channel::unbounded();
        let writer = self.settings.active().clone();
        let reviewer = self.reviews.then(|| self.settings.reviewer().clone());
        let before = job.current.clone();
        thread::spawn({
            let (keys, cancel) = (self.keys.clone(), cancel.clone());
            move || {
                let mut progress = |stage| _ = tell.try_send(Message::Stage(stage));
                let work = || write(&job, writer, reviewer, &*keys, &cancel, &mut progress);
                // Without an end, the window would wait for one forever.
                let ended = catch_unwind(AssertUnwindSafe(work));
                let ended =
                    ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
                _ = tell.try_send(Message::Ended(ended));
            }
        });
        let stage = Stage {
            attempt: 1,
            doing: Doing::Thinking,
        };
        self.state = State::Working {
            wish: wish.clone(),
            stage,
            cancel,
        };
        cx.notify();
        cx.spawn(async move |this, cx| {
            while let Ok(message) = told.recv().await {
                let heard = this.update(cx, |this, cx| match message {
                    Message::Stage(now) => {
                        if let State::Working { stage, .. } = &mut this.state {
                            *stage = now;
                            cx.notify();
                        }
                    }
                    Message::Ended(ended) => this.end(&wish, before.as_ref(), ended, cx),
                });
                if heard.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn job(&self, wish: &Wish, cx: &App) -> Option<Job> {
        let open = self.session.read(cx).open.as_ref()?;
        let timeline = open.timeline.as_ref();
        let (current, seconds, size) = match &wish.target {
            Target::New { seconds, .. } => {
                let size = size_in(timeline, &WHOLE);
                (None, *seconds, size)
            }
            Target::Graphic(id) => {
                let overlay = timeline.overlay(id)?;
                let size = size_in(timeline, &overlay.first_spot().placement);
                (Some(overlay.properties.clone()), overlay.whole(), size)
            }
        };
        Some(Job {
            request: wish.request.clone(),
            current,
            seconds,
            size,
            style: rules_in_words(&self.session.read(cx).styles(&open.id)),
        })
    }

    fn end(
        &mut self,
        wish: &Wish,
        before: Option<&Properties>,
        ended: Result<Option<Properties>, String>,
        cx: &mut Context<Self>,
    ) {
        cx.notify();
        self.state = State::Idle;
        let properties = match ended {
            Ok(Some(properties)) => properties,
            Ok(None) => return,
            Err(problem) => {
                self.state = State::Failed(wish.clone());
                self.session.update(cx, |s, cx| {
                    s.problem = Some(problem);
                    cx.notify();
                });
                return;
            }
        };
        let done = self.session.update(cx, |session, cx| match &wish.target {
            Target::New { start, seconds } => {
                let overlay = Overlay {
                    component: SCRIPT.into(),
                    properties,
                    start: *start,
                    end: start + seconds,
                    placement: WHOLE,
                    // It comes in and leaves by itself.
                    ..Overlay::default()
                };
                let add = |t: &mut Timeline| t.add_overlay(overlay);
                let added = session.edit_project(&wish.project, "Add AI graphic", add, cx);
                added.map(|id| session.show_made(&wish.project, id, cx))
            }
            Target::Graphic(id) => {
                let change = |t: &mut Timeline| -> Result<(), EditError> {
                    t.change_overlay(id, |o| {
                        o.properties = merge(properties, before, &o.properties);
                    })
                };
                session.edit_project(&wish.project, "Change AI graphic", change, cx)
            }
        });
        if done.is_none() {
            self.state = State::Failed(wish.clone());
        }
    }

    pub fn stop(&mut self, cx: &mut Context<Self>) {
        if let State::Working { cancel, .. } = &self.state {
            cancel.cancel();
            cx.notify();
        }
    }

    /// Stops what is being written for a project that was deleted.
    pub fn forget(&mut self, project: &str, cx: &mut Context<Self>) {
        match &self.state {
            State::Working { wish, .. } if wish.project == project => self.stop(cx),
            State::Failed(wish) if wish.project == project => self.dismiss(cx),
            _ => {}
        }
    }

    fn retry(&mut self, cx: &mut Context<Self>) {
        if let State::Failed(wish) = &self.state {
            self.start(wish.clone(), cx);
        }
    }

    fn dismiss(&mut self, cx: &mut Context<Self>) {
        if !self.is_working() {
            self.state = State::Idle;
            cx.notify();
        }
    }
}

const WHOLE: Placement = Placement {
    x: 50.0,
    y: 50.0,
    width: 100.0,
    height: 100.0,
};

fn write(
    job: &Job,
    writer: Model,
    reviewer: Option<Model>,
    keys: &dyn Keys,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Stage),
) -> Result<Option<Properties>, String> {
    let access = |model| access(model, keys);
    let writer = access(writer)?;
    let reviewer = reviewer.map(access).transpose()?;
    match ave_ai::write_graphic(job, &writer, reviewer.as_ref(), cancel, progress) {
        Ok(properties) => Ok(Some(properties)),
        Err(WriteError::Ask(Error::Cancelled)) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// A model with its key. This can wait for people to open the keychain.
pub fn access(model: Model, keys: &dyn Keys) -> Result<Access, String> {
    let key = match model.has_key {
        true => keys.get(&model.id)?,
        false => String::new(),
    };
    Ok(Access { model, key })
}

fn words(stage: Stage) -> String {
    let doing = match stage.doing {
        Doing::Thinking => "thinking".into(),
        Doing::Writing(letters) => format!("writing, {letters} letters"),
        Doing::Trying => "trying it out".into(),
        Doing::Looking => "looking at the result".into(),
    };
    match stage.attempt {
        1 => format!("AI: {doing}"),
        n => format!("AI: improving, round {n}: {doing}"),
    }
}

/// The part of the title bar that is about what is being written.
pub fn ai_bar(ai: &Entity<Ai>, cx: &App) -> Option<Div> {
    let button = |id: &'static str, label: &'static str, act: fn(&mut Ai, &mut Context<Ai>)| {
        let ai = ai.clone();
        Button::new(id)
            .ghost()
            .xsmall()
            .label(label)
            .on_click(move |_, _, cx| ai.update(cx, act))
    };
    let bar = div().flex().flex_none().items_center().gap_2().text_xs();
    match &ai.read(cx).state {
        State::Idle => None,
        State::Working { stage, .. } => Some(
            bar.child(Spinner::new().xsmall())
                .child(
                    div()
                        .max_w(px(280.0))
                        .truncate()
                        .text_color(rgb(theme::MUTED))
                        .child(SharedString::from(words(*stage))),
                )
                .child(button("stop-ai", "Stop", Ai::stop).accessibility_label("Stop the AI")),
        ),
        State::Failed(_) => Some(
            bar.child(
                div()
                    .text_color(rgb(theme::PLAYHEAD))
                    .child("The AI graphic was not made"),
            )
            .child(button("retry-ai", "Try again", Ai::retry))
            .child(button("dismiss-ai", "Dismiss", Ai::dismiss)),
        ),
    }
}

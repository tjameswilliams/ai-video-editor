//! How tools on other threads reach the library and the projects, which only
//! the thread of the window may use.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::mpsc::{Sender, channel};
use std::thread;

use ave_ai::Cancel;
use ave_core::model::Id;
use ave_store::{Edit, Library};
use ave_tools::{Change, ExportWish, HelperStep, Host, Plan};
use gpui_kit::{Context, Entity};

use crate::awake::Awake;
use crate::session::Session;

/// What tools need from the thread of the window.
pub enum Ask {
    Library(Box<dyn FnOnce(&mut Library) + Send>),
    Edit(Id, Change, Sender<Result<(), String>>),
    Export(Id, ExportWish, Sender<Result<PathBuf, String>>),
    Plan(Plan),
    Help(HelperStep),
}

/// Hands everything over with a function.
pub struct Far<F>(pub F);

pub const GONE: &str = "The app is closing";

impl<F: Fn(Ask) + Send> Host for Far<F> {
    fn library(&self, work: Box<dyn FnOnce(&mut Library) + Send>) {
        self.0(Ask::Library(work));
    }

    fn edit(&self, project: &str, change: Change) -> Result<(), String> {
        let (send, receive) = channel();
        self.0(Ask::Edit(project.into(), change, send));
        receive.recv().unwrap_or_else(|_| Err(GONE.into()))
    }

    fn show_plan(&self, plan: &Plan) {
        self.0(Ask::Plan(plan.clone()));
    }

    fn show_help(&self, step: HelperStep) {
        self.0(Ask::Help(step));
    }

    fn export(&self, project: &str, wish: ExportWish) -> Result<PathBuf, String> {
        let (send, receive) = channel();
        self.0(Ask::Export(project.into(), wish, send));
        receive.recv().unwrap_or_else(|_| Err(GONE.into()))
    }
}

/// What comes from work on another thread.
pub enum Heard<P, T> {
    /// How far it is.
    Now(P),
    /// Nothing if it was stopped.
    Ended(Result<Option<T>, String>),
}

/// What work on another thread is called.
#[derive(Clone, Copy)]
pub struct Names {
    /// What undo calls its changes.
    pub change: &'static str,
    /// Why the computer stays awake.
    pub awake: &'static str,
}

/// Does something long on another thread, which can change projects from there,
/// and tells `O` about it with `hear`.
pub fn work_away<O: 'static, P: Send + 'static, T: Send + 'static>(
    session: Entity<Session>,
    names: Names,
    cancel: Cancel,
    work: impl FnOnce(&dyn Host, &Cancel, &dyn Fn(P)) -> Result<T, String> + Send + 'static,
    hear: impl Fn(&mut O, Heard<P, T>, &mut Context<O>) + 'static,
    cx: &mut Context<O>,
) {
    enum Message<P, T> {
        Ask(Ask),
        Heard(Heard<P, T>),
    }
    let (tell, told) = async_channel::unbounded();
    thread::spawn(move || {
        let _awake = Awake::new(names.awake);
        let host = Far({
            let tell = tell.clone();
            move |ask| _ = tell.try_send(Message::Ask(ask))
        });
        let now = |now| _ = tell.try_send(Message::Heard(Heard::Now(now)));
        let work = || match work(&host, &cancel, &now) {
            Err(_) if cancel.is_cancelled() => Ok(None),
            ended => ended.map(Some),
        };
        // Without an end, the window would wait for one forever.
        let ended = catch_unwind(AssertUnwindSafe(work));
        let ended = ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
        _ = tell.try_send(Message::Heard(Heard::Ended(ended)));
    });
    cx.spawn(async move |this, cx| {
        while let Ok(message) = told.recv().await {
            let heard = this.update(cx, |this, cx| match message {
                Message::Ask(Ask::Library(work)) => {
                    session.update(cx, |s, cx| s.lend_library(work, cx));
                }
                Message::Ask(Ask::Edit(project, change, answer)) => {
                    let label = Edit {
                        label: names.change,
                        group: None,
                    };
                    let done =
                        session.update(cx, |s, cx| s.edit_for_ai(&project, label, change, cx));
                    _ = answer.send(done);
                }
                // Only the AI exports and plans.
                Message::Ask(_) => {}
                Message::Heard(heard) => hear(this, heard, cx),
            });
            if heard.is_err() {
                return;
            }
        }
    })
    .detach();
}

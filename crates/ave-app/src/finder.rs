//! Searching by meaning while editing goes on.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Cancel, Keys};
use ave_tools::{Host, MEANING, Meaning};
use gpui_kit::{Context, Entity};

pub use crate::away::Look;
use crate::host::{Ask, Far};
use crate::session::Session;

pub struct Finder {
    session: Entity<Session>,
    pub keys: Arc<dyn Keys>,
    pub settings: Meaning,
}

/// What came of a question.
pub enum Answer<T> {
    /// Forgetting it ends the search.
    Waiting(#[expect(dead_code, reason = "it is only kept")] Look),
    Found(T),
    Failed(String),
}

enum Message<T> {
    Ask(Ask),
    Ended(Result<T, String>),
}

impl Finder {
    pub fn new(session: Entity<Session>, keys: Arc<dyn Keys>, cx: &mut Context<Self>) -> Self {
        let settings = session.update(cx, |s, _| s.setting(MEANING));
        Self {
            session,
            keys,
            settings: settings.unwrap_or_default(),
        }
    }

    pub fn set_settings(&mut self, settings: Meaning, cx: &mut Context<Self>) {
        self.session
            .update(cx, |s, _| s.set_setting(MEANING, &settings));
        self.settings = settings;
        cx.notify();
    }
}

/// Runs a search on another thread and tells `O` what came of it.
pub fn look<T: Send + 'static, O: 'static>(
    finder: &Entity<Finder>,
    search: impl FnOnce(&dyn Host, &dyn Keys, &Cancel) -> Result<T, String> + Send + 'static,
    done: impl FnOnce(&mut O, Result<T, String>, &mut Context<O>) + 'static,
    cx: &mut Context<O>,
) -> Look {
    let (session, keys) = {
        let finder = finder.read(cx);
        (finder.session.clone(), finder.keys.clone())
    };
    let cancel = Cancel::default();
    let (tell, told) = async_channel::unbounded();
    thread::spawn({
        let cancel = cancel.clone();
        move || {
            let host = Far({
                let tell = tell.clone();
                move |ask| _ = tell.try_send(Message::Ask(ask))
            });
            let ended = catch_unwind(AssertUnwindSafe(|| search(&host, &*keys, &cancel)));
            let ended =
                ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
            _ = tell.try_send(Message::Ended(ended));
        }
    });
    let task = cx.spawn(async move |this, cx| {
        while let Ok(message) = told.recv().await {
            match message {
                Message::Ask(Ask::Library(work)) => {
                    session.update(cx, |s, cx| s.lend_library(work, cx));
                }
                // Searching only needs the library.
                Message::Ask(_) => {}
                Message::Ended(ended) => {
                    let _ = this.update(cx, |this, cx| done(this, ended, cx));
                    return;
                }
            }
        }
    });
    Look::new(cancel, task)
}

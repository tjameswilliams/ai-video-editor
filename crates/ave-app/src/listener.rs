//! What is said in the open project, and files being transcribed while editing
//! goes on.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Cancel, Keys};
use ave_core::model::{Id, Timeline};
use ave_core::transcript::{Transcript, Transcripts};
use ave_tools::{LISTENING, Listening, transcribe};
use gpui_kit::{Context, Entity, Subscription};

use crate::awake::Awake;
use crate::host::{Ask, Far};
use crate::session::Session;

pub struct Listener {
    session: Entity<Session>,
    pub keys: Arc<dyn Keys>,
    pub settings: Listening,
    pub work: Option<Work>,
    /// What went wrong the last time, and in which project.
    pub failed: Option<(Id, String)>,
    /// The transcripts of the files on the timeline, and of the watched one.
    pub said: Arc<Transcripts>,
    /// A file that is read although it may not be on the timeline.
    watched: Option<String>,
    /// What `said` was read for.
    seen: Option<(Arc<Timeline>, u64)>,
    _subscription: Subscription,
}

/// Files being transcribed, one after the other.
pub struct Work {
    pub project: Id,
    /// Which file it is at, from 0, and which share of that is done.
    at: (usize, f64),
    count: usize,
    cancel: Cancel,
}

impl Work {
    pub fn in_words(&self) -> String {
        if self.cancel.is_cancelled() {
            return "Stopping".into();
        }
        let (file, share) = self.at;
        let of = match self.count {
            1 => String::new(),
            count => format!(" file {} of {count}", file + 1),
        };
        match (share * 100.0).round() {
            0.0 => format!("Transcribing{of}"),
            percent => format!("Transcribing{of}, {percent}%"),
        }
    }
}

enum Message {
    Ask(Ask),
    At(usize, f64),
    Ended(Result<(), String>),
}

impl Listener {
    pub fn new(session: Entity<Session>, keys: Arc<dyn Keys>, cx: &mut Context<Self>) -> Self {
        let settings = session.update(cx, |s, _| s.setting(LISTENING));
        Self {
            _subscription: cx.observe(&session, |this, _, cx| this.read(cx)),
            session,
            keys,
            settings: settings.unwrap_or_default(),
            work: None,
            failed: None,
            said: Arc::default(),
            watched: None,
            seen: None,
        }
    }

    /// Keeps the transcript of one more file at hand.
    pub fn watch(&mut self, file: Option<String>, cx: &mut Context<Self>) {
        if self.watched != file {
            self.watched = file;
            self.seen = None;
            self.read(cx);
        }
    }

    /// Reads the transcripts again if there may be others now.
    fn read(&mut self, cx: &mut Context<Self>) {
        let seen = self.seen.take();
        let watched = self.watched.clone();
        let read = self.session.update(cx, |s, _| {
            let timeline = s.open.as_ref()?.timeline.clone();
            let changes = s.library().transcript_changes();
            if let Some((old, then)) = &seen
                && *then == changes
                && Arc::ptr_eq(old, &timeline)
            {
                return Some((None, (timeline, changes)));
            }
            let files = timeline.tracks.iter().flat_map(|t| t.spoken_files());
            let files = files.chain(watched.as_deref());
            let said = s.library().transcripts(files).unwrap_or_default();
            Some((Some(said), (timeline, changes)))
        });
        let Some((said, seen)) = read else {
            self.said = Arc::default();
            return;
        };
        self.seen = Some(seen);
        if let Some(said) = said
            && said != *self.said
        {
            self.said = Arc::new(said);
            cx.notify();
        }
    }

    pub fn set_settings(&mut self, settings: Listening, cx: &mut Context<Self>) {
        self.session
            .update(cx, |s, _| s.set_setting(LISTENING, &settings));
        self.settings = settings;
        // It may work now.
        self.failed = None;
        cx.notify();
    }

    pub fn is_working(&self) -> bool {
        self.work.is_some()
    }

    /// Starts writing down what is said in files. Does nothing while others are
    /// being done.
    pub fn start(&mut self, files: Vec<String>, cx: &mut Context<Self>) {
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone());
        let Some(project) = project.filter(|_| !self.is_working() && !files.is_empty()) else {
            return;
        };
        let cancel = Cancel::default();
        self.failed = None;
        self.work = Some(Work {
            project,
            at: (0, 0.0),
            count: files.len(),
            cancel: cancel.clone(),
        });
        cx.notify();
        let (tell, told) = async_channel::unbounded();
        let keys = self.keys.clone();
        thread::spawn(move || {
            let _awake = Awake::new("A video is being transcribed");
            let host = Far({
                let tell = tell.clone();
                move |ask| _ = tell.try_send(Message::Ask(ask))
            });
            let work = || {
                for (i, file) in files.iter().enumerate() {
                    _ = tell.try_send(Message::At(i, 0.0));
                    let mut progress = |share| _ = tell.try_send(Message::At(i, share));
                    transcribe(&host, &*keys, file, None, &cancel, &mut progress)?;
                }
                Ok(())
            };
            // Without an end, the window would wait for one forever.
            let ended = catch_unwind(AssertUnwindSafe(work));
            let ended =
                ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
            _ = tell.try_send(Message::Ended(ended));
        });
        cx.spawn(async move |this, cx| {
            while let Ok(message) = told.recv().await {
                if this.update(cx, |this, cx| this.hear(message, cx)).is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn hear(&mut self, message: Message, cx: &mut Context<Self>) {
        match message {
            Message::Ask(Ask::Library(work)) => {
                self.session.update(cx, |s, cx| s.lend_library(work, cx));
                self.read(cx);
            }
            // Transcribing only needs the library.
            Message::Ask(_) => {}
            Message::At(file, share) => {
                if let Some(work) = &mut self.work {
                    work.at = (file, share);
                }
            }
            Message::Ended(ended) => {
                let work = self.work.take();
                if let (Some(work), Err(problem)) = (work, ended)
                    && !work.cancel.is_cancelled()
                {
                    self.failed = Some((work.project, problem));
                }
            }
        }
        cx.notify();
    }

    pub fn stop(&mut self, cx: &mut Context<Self>) {
        if let Some(work) = &self.work {
            work.cancel.cancel();
        }
        cx.notify();
    }

    /// Stops what is done for a project that was deleted.
    pub fn forget(&mut self, project: &str, cx: &mut Context<Self>) {
        if self.work.as_ref().is_some_and(|w| w.project == project) {
            self.stop(cx);
        }
        self.failed.take_if(|(id, _)| id == project);
    }

    /// Corrects the transcript of a file.
    pub fn change(
        &mut self,
        file: &str,
        change: impl FnOnce(&mut Transcript),
        cx: &mut Context<Self>,
    ) {
        let Some(mut transcript) = self.said.get(file).cloned() else {
            return;
        };
        change(&mut transcript);
        transcript.tidy();
        self.session.update(cx, |s, cx| {
            let saved = s.library().save_transcript(file, &transcript);
            if let Err(e) = saved {
                s.problem = Some(e.to_string());
            }
            cx.notify();
        });
        self.read(cx);
    }
}

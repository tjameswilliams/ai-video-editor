//! The scenes of the videos in the open project, and videos whose scenes are
//! being found and described while editing goes on.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Cancel, Keys};
use ave_core::model::{Id, Timeline};
use ave_core::scenes::Scenes;
use ave_tools::{Seeing, describe, divide};
use gpui_kit::{Context, Entity, Subscription};

use crate::awake::Awake;
use crate::host::{Ask, Far};
use crate::session::Session;

pub struct Viewer {
    session: Entity<Session>,
    keys: Arc<dyn Keys>,
    pub work: Option<Work>,
    /// What went wrong the last time, and in which project.
    pub failed: Option<(Id, String)>,
    /// The scenes of the videos on the timeline, and of the watched one.
    pub scenes: Arc<Scenes>,
    /// A file that is read although it may not be on the timeline.
    watched: Option<String>,
    /// What `scenes` was read for.
    seen: Option<(Arc<Timeline>, u64)>,
    _subscription: Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Task {
    /// Divides files where the picture differs by more than this.
    Find(f64),
    /// Has a model look at the scenes, also at those it described before if
    /// this is true.
    Describe(bool),
}

/// Files that something is done with, one after the other.
pub struct Work {
    pub project: Id,
    /// Which file it is at, from 0, and how far it is with that.
    at: (usize, Seeing),
    count: usize,
    cancel: Cancel,
}

impl Work {
    pub fn in_words(&self) -> String {
        if self.cancel.is_cancelled() {
            return "Stopping".into();
        }
        let (file, seeing) = self.at;
        let of = match self.count {
            1 => String::new(),
            count => format!(" in file {} of {count}", file + 1),
        };
        match seeing {
            Seeing::Finding(share) => match (share * 100.0).round() {
                0.0 => format!("Finding scenes{of}"),
                percent => format!("Finding scenes{of}, {percent}%"),
            },
            Seeing::Describing(_, 0) => format!("Describing scenes{of}"),
            Seeing::Describing(done, all) => format!("Describing scenes{of}, {done} of {all}"),
        }
    }
}

enum Message {
    Ask(Ask),
    At(usize, Seeing),
    Ended(Result<(), String>),
}

impl Viewer {
    pub fn new(session: Entity<Session>, keys: Arc<dyn Keys>, cx: &mut Context<Self>) -> Self {
        Self {
            _subscription: cx.observe(&session, |this, _, cx| this.read(cx)),
            session,
            keys,
            work: None,
            failed: None,
            scenes: Arc::default(),
            watched: None,
            seen: None,
        }
    }

    /// Keeps the scenes of one more file at hand.
    pub fn watch(&mut self, file: Option<String>, cx: &mut Context<Self>) {
        if self.watched != file {
            self.watched = file;
            self.seen = None;
            self.read(cx);
        }
    }

    /// Reads the scenes again if there may be others now.
    fn read(&mut self, cx: &mut Context<Self>) {
        let seen = self.seen.take();
        let watched = self.watched.clone();
        let read = self.session.update(cx, |s, _| {
            let timeline = s.open.as_ref()?.timeline.clone();
            let changes = s.library().scene_changes();
            if let Some((old, then)) = &seen
                && *then == changes
                && Arc::ptr_eq(old, &timeline)
            {
                return Some((None, (timeline, changes)));
            }
            let files = timeline.tracks.iter().flat_map(|t| t.filmed_files());
            let files = files.chain(watched.as_deref());
            let scenes = s.library().scenes(files).unwrap_or_default();
            Some((Some(scenes), (timeline, changes)))
        });
        let Some((scenes, seen)) = read else {
            self.scenes = Arc::default();
            return;
        };
        self.seen = Some(seen);
        if let Some(scenes) = scenes
            && scenes != *self.scenes
        {
            self.scenes = Arc::new(scenes);
            cx.notify();
        }
    }

    pub fn is_working(&self) -> bool {
        self.work.is_some()
    }

    /// Starts something with files. Does nothing while others are being done.
    pub fn start(&mut self, files: Vec<String>, task: Task, cx: &mut Context<Self>) {
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone());
        let Some(project) = project.filter(|_| !self.is_working() && !files.is_empty()) else {
            return;
        };
        let cancel = Cancel::default();
        let start = match task {
            Task::Find(_) => Seeing::Finding(0.0),
            Task::Describe(_) => Seeing::Describing(0, 0),
        };
        self.failed = None;
        self.work = Some(Work {
            project,
            at: (0, start),
            count: files.len(),
            cancel: cancel.clone(),
        });
        cx.notify();
        let (tell, told) = async_channel::unbounded();
        let keys = self.keys.clone();
        thread::spawn(move || {
            let _awake = Awake::new("The scenes of a video are being found");
            let host = Far({
                let tell = tell.clone();
                move |ask| _ = tell.try_send(Message::Ask(ask))
            });
            let work = || {
                for (i, file) in files.iter().enumerate() {
                    let mut progress = |at| _ = tell.try_send(Message::At(i, at));
                    progress(start);
                    match task {
                        Task::Find(threshold) => {
                            divide(&host, file, threshold, &cancel, &mut progress)?;
                        }
                        Task::Describe(again) => {
                            describe(&host, &*keys, file, again, &cancel, &mut progress)?;
                        }
                    }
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
            // This only needs the library.
            Message::Ask(_) => {}
            Message::At(file, seeing) => {
                if let Some(work) = &mut self.work {
                    work.at = (file, seeing);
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
}

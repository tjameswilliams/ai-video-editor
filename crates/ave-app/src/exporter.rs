//! Writes a project to a video file in the background.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use ave_core::model::Timeline;
use ave_export::{ExportError, ExportOptions, export};
use gpui_kit::Context;

use crate::awake::Awake;

/// How often the window hears about progress.
const PROGRESS: Duration = Duration::from_millis(100);

/// At most one export runs at a time. It works on a copy of the timeline, so
/// editing can go on meanwhile.
#[derive(Default)]
pub struct Exporter {
    pub state: State,
    /// Where the last file went, to suggest next time.
    pub folder: Option<PathBuf>,
}

#[derive(Default)]
pub enum State {
    #[default]
    Idle,
    Running(Running),
    Done(PathBuf),
    Failed(String),
}

pub struct Running {
    pub output: PathBuf,
    frames: (u64, u64),
    started: Instant,
    cancel: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

enum Message {
    Progress(u64, u64),
    Ended(Result<(), ExportError>),
}

impl Running {
    /// From 0 to 1.
    pub fn progress(&self) -> f64 {
        let (done, total) = self.frames;
        done as f64 / total.max(1) as f64
    }

    /// Seconds left, once enough is done to tell.
    pub fn time_left(&self) -> Option<f64> {
        let elapsed = self.started.elapsed().as_secs_f64();
        let (done, total) = self.frames;
        let known = elapsed > 2.0 && done > 0;
        known.then(|| elapsed * (total - done) as f64 / done as f64)
    }

    pub fn is_stopping(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }
}

impl Exporter {
    pub fn running(&self) -> Option<&Running> {
        match &self.state {
            State::Running(running) => Some(running),
            _ => None,
        }
    }

    /// Starts writing `timeline` to `output`. `media` is the folder that the
    /// clips' files are in. Does nothing while an export is running.
    pub fn start(
        &mut self,
        timeline: Arc<Timeline>,
        media: PathBuf,
        output: PathBuf,
        options: ExportOptions,
        cx: &mut Context<Self>,
    ) {
        if self.running().is_some() {
            return;
        }
        self.folder = output.parent().map(Path::to_path_buf);
        let cancel = Arc::new(AtomicBool::new(false));
        let (tell, told) = async_channel::unbounded();
        let thread = thread::spawn({
            let (cancel, output) = (cancel.clone(), output.clone());
            move || {
                let _awake = Awake::new("Exporting a video");
                let mut last = Instant::now();
                let work = || {
                    export(
                        &timeline,
                        move |file| media.join(file),
                        &output,
                        &options,
                        |done, total| {
                            if last.elapsed() >= PROGRESS {
                                last = Instant::now();
                                let _ = tell.try_send(Message::Progress(done, total));
                            }
                            !cancel.load(Ordering::Relaxed)
                        },
                    )
                };
                // Without an end, the window would wait for one forever.
                if let Ok(result) = catch_unwind(AssertUnwindSafe(work)) {
                    let _ = tell.try_send(Message::Ended(result));
                }
            }
        });
        self.state = State::Running(Running {
            output,
            frames: (0, 1),
            started: Instant::now(),
            cancel,
            thread: Some(thread),
        });
        cx.notify();
        cx.spawn(async move |this, cx| {
            loop {
                let message = told.recv().await.ok();
                let ended = !matches!(message, Some(Message::Progress(..)));
                let heard = this.update(cx, |this, cx| this.hear(message, cx));
                if ended || heard.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn hear(&mut self, message: Option<Message>, cx: &mut Context<Self>) {
        let State::Running(running) = &mut self.state else {
            return;
        };
        let output = running.output.clone();
        self.state = match message {
            Some(Message::Progress(done, total)) => {
                running.frames = (done, total);
                cx.notify();
                return;
            }
            Some(Message::Ended(Ok(()))) => State::Done(output),
            Some(Message::Ended(Err(ExportError::Cancelled))) => State::Idle,
            Some(Message::Ended(Err(e))) => State::Failed(e.to_string()),
            None => State::Failed("Something went wrong in the app itself".into()),
        };
        cx.notify();
    }

    pub fn cancel(&mut self, cx: &mut Context<Self>) {
        if let State::Running(running) = &self.state {
            running.cancel.store(true, Ordering::Relaxed);
            cx.notify();
        }
    }

    /// Takes away the message about the last export.
    pub fn dismiss(&mut self, cx: &mut Context<Self>) {
        if self.running().is_none() {
            self.state = State::Idle;
            cx.notify();
        }
    }

    /// Cancels and waits until the unfinished file is gone.
    pub fn stop(&mut self) {
        if let State::Running(running) = &mut self.state {
            running.cancel.store(true, Ordering::Relaxed);
            if let Some(thread) = running.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

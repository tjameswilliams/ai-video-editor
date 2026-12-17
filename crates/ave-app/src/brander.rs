//! An AI that writes a style guide from a website, while editing goes on.

use std::sync::Arc;

use ave_ai::{Cancel, Keys};
use ave_core::model::Id;
use ave_tools::{Branded, guide_from_site};
use gpui_kit::{Context, Entity, EventEmitter};

use crate::ai::{Ai, access};
use crate::host::{Heard, Names, work_away};
use crate::maker::Study;
use crate::session::Session;

pub struct Brander {
    session: Entity<Session>,
    ai: Entity<Ai>,
    keys: Arc<dyn Keys>,
    /// What it works on, or why that failed.
    pub study: Option<Study>,
}

/// The style guide that was made.
pub struct Made(pub Id);

impl EventEmitter<Made> for Brander {}

impl Brander {
    pub fn new(session: Entity<Session>, ai: Entity<Ai>, keys: Arc<dyn Keys>) -> Self {
        Self {
            session,
            ai,
            keys,
            study: None,
        }
    }

    /// The name of the model that does the work.
    pub fn model(&self, cx: &gpui_kit::App) -> String {
        self.ai.read(cx).settings.active().name.clone()
    }

    /// Writes a guide for the brand of a site. The project that is open now
    /// follows it then.
    pub fn start(&mut self, address: String, cx: &mut Context<Self>) {
        if let Some(Study::Working { .. }) = self.study {
            return;
        }
        cx.notify();
        let settings = &self.ai.read(cx).settings;
        if settings.is_untouched() {
            let problem = "No AI model was chosen yet. Choose one with AI Models in the menu";
            self.study = Some(Study::Failed(problem.into()));
            return;
        }
        let model = settings.active().clone();
        let own = settings.has_own_reviewer();
        let eyes = own.then(|| settings.reviewer().clone());
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone());
        let cancel = Cancel::default();
        self.study = Some(Study::Working {
            doing: "Reading the website".into(),
            cancel: cancel.clone(),
        });
        let keys = self.keys.clone();
        let names = Names {
            change: "Write a style guide",
            awake: "An AI writes a style guide",
        };
        let work = move |host: &dyn ave_tools::Host, cancel: &Cancel, tell: &dyn Fn(String)| {
            let model = access(model, &*keys)?;
            let eyes = eyes.map(|eyes| access(eyes, &*keys)).transpose()?;
            let tell = &mut |now| tell(now);
            guide_from_site(&address, host, &model, eyes.as_ref(), cancel, tell)
        };
        let hear = move |this: &mut Self, heard: Heard<String, Branded>, cx: &mut Context<Self>| {
            this.hear(project.as_deref(), heard, cx);
        };
        work_away(self.session.clone(), names, cancel, work, hear, cx);
    }

    fn hear(
        &mut self,
        project: Option<&str>,
        heard: Heard<String, Branded>,
        cx: &mut Context<Self>,
    ) {
        cx.notify();
        match heard {
            Heard::Now(now) => {
                if let Some(Study::Working { doing, .. }) = &mut self.study {
                    *doing = now;
                }
            }
            Heard::Ended(Ok(None)) => self.study = None,
            Heard::Ended(Err(problem)) => self.study = Some(Study::Failed(problem)),
            Heard::Ended(Ok(Some(made))) => {
                self.study = None;
                if let Some(project) = project {
                    self.session.update(cx, |s, cx| {
                        s.organize(|l| l.follow_guide(project, &made.guide, true), cx);
                    });
                }
                cx.emit(Made(made.guide));
            }
        }
    }

    /// Stops the work, or forgets why it failed.
    pub fn stop(&mut self, cx: &mut Context<Self>) {
        match &self.study {
            Some(Study::Working { cancel, .. }) => cancel.cancel(),
            _ => self.study = None,
        }
        cx.notify();
    }
}

//! Media being made by ComfyUI while editing goes on, and the programs whose
//! tools the AI can use.

use std::collections::{BTreeMap, HashMap};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::thread;

use ave_ai::{Cancel, Keys, Model};
use ave_connect::{Programs, USUAL_ADDRESS, Workflow};
use ave_core::model::Id;
use ave_store::{Edit, MediaItem};
use ave_tools::{
    COMFY, ComfySettings, Done, HELPERS, Helper, Helpers, Learned, Stage, Wish, learn, make, swap,
};
use gpui_kit::{Context, Entity, EventEmitter};

use crate::ai::access;
use crate::awake::Awake;
use crate::host::{Ask, Far, Heard, Names, work_away};
use crate::session::Session;

pub struct Maker {
    session: Entity<Session>,
    pub keys: Arc<dyn Keys>,
    pub comfy: ComfySettings,
    pub workflows: Vec<Workflow>,
    pub programs: Vec<Helper>,
    /// The programs that run.
    running: Arc<Programs>,
    pub jobs: Vec<Job>,
    started: usize,
    /// Workflows that an AI finds out about, by their ids.
    studies: HashMap<Id, Study>,
}

/// An AI at work to find out how to write prompts for a workflow.
pub enum Study {
    Working {
        doing: String,
        cancel: Cancel,
    },
    /// Why nothing was found out.
    Failed(String),
}

/// What was found out about the workflow with this id.
pub struct Studied(pub Id, pub Learned);

impl EventEmitter<Studied> for Maker {}

/// Something being made, or that could not be.
pub struct Job {
    pub number: usize,
    pub project: Id,
    pub name: String,
    pub state: State,
    cancel: Cancel,
    /// What it takes the place of on the timeline.
    replaces: Option<MediaItem>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum State {
    Working(Stage),
    Failed(String),
    /// It is done, but something is worth knowing.
    Noted(String),
}

impl Job {
    pub fn is_working(&self) -> bool {
        matches!(self.state, State::Working(_))
    }

    pub fn is_stopping(&self) -> bool {
        self.is_working() && self.cancel.is_cancelled()
    }

    pub fn in_words(&self) -> String {
        match &self.state {
            State::Working(_) if self.is_stopping() => "Stopping".into(),
            State::Working(Stage::Preparing) => "Preparing".into(),
            State::Working(Stage::Waiting(0)) => "Waiting".into(),
            State::Working(Stage::Waiting(1)) => "Waiting for 1 other".into(),
            State::Working(Stage::Waiting(n)) => format!("Waiting for {n} others"),
            State::Working(Stage::Working) => "Being made".into(),
            State::Working(Stage::Saving) => "Saving".into(),
            State::Failed(problem) => problem.clone(),
            State::Noted(notes) => notes.clone(),
        }
    }
}

enum Message {
    Ask(Ask),
    Stage(Stage),
    /// Nothing if people stopped it.
    Ended(Result<Option<Done>, String>),
}

/// Where the keychain has what is in the variables of a program.
fn secret_id(program: &str) -> String {
    format!("program:{program}")
}

/// What is in the variables of a program, by their names.
pub fn variables(keys: &dyn Keys, program: &str) -> Result<BTreeMap<String, String>, String> {
    let saved = keys.get(&secret_id(program))?;
    Ok(serde_json::from_str(&saved).unwrap_or_default())
}

impl Maker {
    pub fn new(session: Entity<Session>, keys: Arc<dyn Keys>, cx: &mut Context<Self>) -> Self {
        let (comfy, programs, workflows) = session.update(cx, |s, _| {
            let workflows = s.library().workflows();
            (s.setting(COMFY), s.setting(HELPERS), workflows)
        });
        let programs: Option<Vec<Helper>> = programs;
        Self {
            session,
            keys,
            comfy: comfy.unwrap_or_default(),
            workflows: workflows.unwrap_or_default(),
            programs: programs.unwrap_or_default(),
            running: Arc::default(),
            jobs: vec![],
            started: 0,
            studies: HashMap::new(),
        }
    }

    pub fn set_comfy(&mut self, settings: ComfySettings, cx: &mut Context<Self>) {
        self.session
            .update(cx, |s, _| s.set_setting(COMFY, &settings));
        self.comfy = settings;
        cx.notify();
    }

    /// Adds a workflow, or replaces the one with the same id.
    pub fn save_workflow(
        &mut self,
        workflow: Workflow,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let saved = self.session.update(cx, |s, _| {
            s.library().save_workflow(&workflow.id, &workflow)
        });
        saved.map_err(|e| e.to_string())?;
        cx.notify();
        match self.workflows.iter_mut().find(|w| w.id == workflow.id) {
            Some(old) => *old = workflow,
            None => self.workflows.push(workflow),
        }
        Ok(())
    }

    pub fn delete_workflow(&mut self, id: &str, cx: &mut Context<Self>) -> Result<(), String> {
        let deleted = self
            .session
            .update(cx, |s, _| s.library().delete_workflow(id));
        deleted.map_err(|e| e.to_string())?;
        self.workflows.retain(|w| w.id != id);
        self.stop_study(id, cx);
        cx.notify();
        Ok(())
    }

    /// Has an AI find out on the web how to write prompts for a workflow. What
    /// it finds is saved with the workflow, if that is saved itself.
    pub fn study(&mut self, workflow: Workflow, model: Model, cx: &mut Context<Self>) {
        let id = workflow.id.clone();
        if let Some(Study::Working { .. }) = self.studies.get(&id) {
            return;
        }
        let cancel = Cancel::default();
        let study = Study::Working {
            doing: "Thinking".into(),
            cancel: cancel.clone(),
        };
        self.studies.insert(id.clone(), study);
        cx.notify();
        let keys = self.keys.clone();
        let names = Names {
            change: "Find out about a workflow",
            awake: "An AI reads about a workflow",
        };
        let work = move |host: &dyn ave_tools::Host, cancel: &Cancel, tell: &dyn Fn(String)| {
            let model = access(model, &*keys)?;
            learn(&workflow, host, &*keys, &model, cancel, &mut |now| {
                tell(now)
            })
        };
        let hear = move |this: &mut Self, heard: Heard<String, Learned>, cx: &mut Context<Self>| {
            this.hear_study(&id, heard, cx);
        };
        work_away(self.session.clone(), names, cancel, work, hear, cx);
    }

    fn hear_study(&mut self, id: &str, heard: Heard<String, Learned>, cx: &mut Context<Self>) {
        cx.notify();
        let learned = match heard {
            Heard::Now(now) => {
                if let Some(Study::Working { doing, .. }) = self.studies.get_mut(id) {
                    *doing = now;
                }
                return;
            }
            Heard::Ended(Ok(Some(learned))) => learned,
            Heard::Ended(Ok(None)) => {
                self.studies.remove(id);
                return;
            }
            Heard::Ended(Err(problem)) => {
                self.studies.insert(id.into(), Study::Failed(problem));
                return;
            }
        };
        self.studies.remove(id);
        // It may not be saved yet, and is in a form then.
        if let Some(mut workflow) = self.workflows.iter().find(|w| w.id == id).cloned() {
            learned.put_in(&mut workflow);
            if let Err(problem) = self.save_workflow(workflow, cx) {
                self.studies.insert(id.into(), Study::Failed(problem));
            }
        }
        cx.emit(Studied(id.into(), learned));
    }

    pub fn study_of(&self, id: &str) -> Option<&Study> {
        self.studies.get(id)
    }

    /// Stops finding out, or forgets why it failed.
    pub fn stop_study(&mut self, id: &str, cx: &mut Context<Self>) {
        match self.studies.get(id) {
            Some(Study::Working { cancel, .. }) => cancel.cancel(),
            Some(Study::Failed(_)) => _ = self.studies.remove(id),
            None => return,
        }
        cx.notify();
    }

    /// Changes the programs. `secrets` is what is in their variables, for the
    /// ones where that changed.
    pub fn set_programs(
        &mut self,
        programs: Vec<Helper>,
        secrets: &BTreeMap<Id, BTreeMap<String, String>>,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        for (id, variables) in secrets {
            let text = match variables.is_empty() {
                true => String::new(),
                false => serde_json::to_string(variables).map_err(|e| e.to_string())?,
            };
            self.keys.set(&secret_id(id), &text)?;
        }
        for old in &self.programs {
            let new = programs.iter().find(|p| p.id == old.id);
            if new.is_none() && !old.variables.is_empty() {
                self.keys.set(&secret_id(&old.id), "")?;
            }
            if new.is_none_or(|new| !new.is_on) {
                self.running.stop(&old.id);
            }
        }
        self.session
            .update(cx, |s, _| s.set_setting(HELPERS, &programs));
        self.programs = programs;
        cx.notify();
        Ok(())
    }

    pub fn has_helpers(&self) -> bool {
        self.programs.iter().any(|p| p.is_on)
    }

    /// The programs that the AI can use.
    pub fn helpers(&self) -> Option<Helpers> {
        let keys = self.keys.clone();
        self.has_helpers().then(|| Helpers {
            all: self.programs.clone(),
            programs: self.running.clone(),
            secrets: Arc::new(move |helper| match helper.variables.is_empty() {
                true => Ok(BTreeMap::new()),
                false => variables(&*keys, &helper.id),
            }),
            comfy: self.comfy_address(),
        })
    }

    pub fn comfy_address(&self) -> String {
        match self.comfy.address.trim() {
            "" => USUAL_ADDRESS.into(),
            address => address.into(),
        }
    }

    /// What is being made for a project, and what could not be.
    pub fn jobs_of(&self, project: &str) -> impl Iterator<Item = &Job> {
        self.jobs.iter().filter(move |j| j.project == project)
    }

    pub fn is_working(&self) -> bool {
        self.jobs.iter().any(Job::is_working)
    }

    /// Starts making something. `replaces` is what it takes the place of on the
    /// timeline, if anything.
    pub fn start(
        &mut self,
        project: &str,
        wish: Wish,
        replaces: Option<MediaItem>,
        cx: &mut Context<Self>,
    ) {
        self.started += 1;
        let number = self.started;
        let cancel = Cancel::default();
        self.jobs.push(Job {
            number,
            project: project.into(),
            name: wish.workflow.name.clone(),
            state: State::Working(Stage::Preparing),
            cancel: cancel.clone(),
            replaces,
        });
        cx.notify();
        let (tell, told) = async_channel::unbounded();
        let project = project.to_string();
        thread::spawn(move || {
            let _awake = Awake::new("A video is being generated");
            let host = Far({
                let tell = tell.clone();
                move |ask| _ = tell.try_send(Message::Ask(ask))
            });
            let mut progress = |stage| _ = tell.try_send(Message::Stage(stage));
            let work = || match make(&host, &project, wish, &cancel, &mut progress) {
                Ok(done) => Ok(Some(done)),
                Err(_) if cancel.is_cancelled() => Ok(None),
                Err(e) => Err(e),
            };
            // Without an end, the window would wait for one forever.
            let ended = catch_unwind(AssertUnwindSafe(work));
            let ended =
                ended.unwrap_or_else(|_| Err("Something went wrong in the app itself".into()));
            _ = tell.try_send(Message::Ended(ended));
        });
        cx.spawn(async move |this, cx| {
            while let Ok(message) = told.recv().await {
                let heard = this.update(cx, |this, cx| this.hear(number, message, cx));
                if heard.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn hear(&mut self, number: usize, message: Message, cx: &mut Context<Self>) {
        if let Message::Ask(Ask::Library(work)) = message {
            self.session.update(cx, |s, cx| s.lend_library(work, cx));
            return;
        }
        let Some(at) = self.jobs.iter().position(|j| j.number == number) else {
            return;
        };
        cx.notify();
        match message {
            // Making only needs the library.
            Message::Ask(_) => {}
            Message::Stage(stage) => self.jobs[at].state = State::Working(stage),
            Message::Ended(Err(problem)) => self.jobs[at].state = State::Failed(problem),
            Message::Ended(Ok(None)) => _ = self.jobs.remove(at),
            Message::Ended(Ok(Some(done))) => {
                let mut notes = done.notes;
                if let (Some(old), Some(new)) = (self.jobs[at].replaces.take(), done.items.first())
                    && let Err(e) = self.put_in_place(&self.jobs[at].project, old, new.clone(), cx)
                {
                    notes.push(format!("It could not take the place of the old one: {e}"));
                }
                match notes.is_empty() {
                    true => _ = self.jobs.remove(at),
                    false => self.jobs[at].state = State::Noted(notes.join(". ")),
                }
            }
        }
    }

    /// Shows new media wherever the old is on the timeline.
    fn put_in_place(
        &self,
        project: &str,
        old: MediaItem,
        new: MediaItem,
        cx: &mut Context<Self>,
    ) -> Result<(), String> {
        let label = format!("Replace {}", old.details.name);
        let label = Edit {
            label: &label,
            group: None,
        };
        let change = Box::new(move |t: &mut _| swap(t, &old, &new, None).map(|_| ()));
        self.session
            .update(cx, |s, cx| s.edit_for_ai(project, label, change, cx))
    }

    /// Stops a job, or takes away what it left to read.
    pub fn stop(&mut self, number: usize, cx: &mut Context<Self>) {
        cx.notify();
        let Some(at) = self.jobs.iter().position(|j| j.number == number) else {
            return;
        };
        match self.jobs[at].is_working() {
            true => self.jobs[at].cancel.cancel(),
            false => _ = self.jobs.remove(at),
        }
    }

    /// Stops everything for a project that was deleted.
    pub fn forget(&mut self, project: &str, cx: &mut Context<Self>) {
        let jobs = self.jobs.iter().filter(|j| j.project == project);
        jobs.for_each(|j| j.cancel.cancel());
        self.jobs.retain(|j| j.project != project);
        cx.notify();
    }

    /// Stops everything, as the app is closing.
    pub fn stop_all(&mut self) {
        self.jobs.iter().for_each(|j| j.cancel.cancel());
        for study in self.studies.values() {
            if let Study::Working { cancel, .. } = study {
                cancel.cancel();
            }
        }
    }
}

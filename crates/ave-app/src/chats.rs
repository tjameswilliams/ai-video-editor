//! The chats with the AI: one for each project. The AI works in the
//! background, also while another project is open.

use std::collections::{HashMap, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;

use ave_ai::{
    Agent, AgentError, Asked, Cancel, Entry, Error, Event, Keys, Model, Partial, ToolCall,
    ToolResult, summarize, tokens_of,
};
use ave_core::model::{Id, Timeline};
use ave_export::ExportOptions;
use ave_store::{Edit, Guide};
use ave_tools::{
    Crew, ExportWish, Group, HelperStep, Helpers, Lessons, Plan, Toolbox, View, instructions,
    styles_in_words, tools_without, view,
};
use gpui_kit::{App, Context, Entity};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::ai::{Ai, access};
use crate::attachments::Attachment;
use crate::awake::Awake;
use crate::export_form::{file_name, movies};
use crate::exporter::Exporter;
use crate::host::{Ask, Far};
use crate::maker::Maker;
use crate::session::Session;

const UNDO: &str = "AI changes";
/// What people say by agreeing with a plan.
const AGREED: &str = "I agree with the plan. Carry it out.";
const PLAN_FIRST: &str = "People want to see a plan before anything changes. Show one with \
    update_plan, and change nothing until they agree with it.";

pub struct Chats {
    pub session: Entity<Session>,
    ai: Entity<Ai>,
    pub exporter: Entity<Exporter>,
    maker: Entity<Maker>,
    chats: HashMap<Id, Chat>,
    /// Models that turned out not to take pictures, by their ids.
    blind: HashSet<String>,
    /// The style guides that the open project follows, as last measured.
    followed: Vec<Guide>,
    /// What went wrong for helpers since the app was started.
    lessons: Arc<Lessons>,
}

#[derive(Default)]
pub struct Chat {
    pub log: Vec<Entry>,
    pub saved: Saved,
    /// What people asked while the AI was busy.
    pub queue: Vec<Prompt>,
    pub run: Option<Run>,
    pub problem: Option<String>,
    /// How much of the model's room the chat takes, in tokens.
    pub tokens: u64,
    /// Goes up whenever the log changes other than by getting longer.
    pub edition: usize,
}

/// What is kept of a chat besides its log.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Saved {
    pub plan: Option<Plan>,
    /// Tools that are switched off.
    pub off: HashSet<Group>,
    /// Whether people want a plan before anything is changed.
    pub plan_first: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Prompt {
    pub text: String,
    pub attachments: Vec<Attachment>,
    /// It was handed to the AI, which reads it after its current step.
    pub is_sent: bool,
}

/// The AI at work.
pub struct Run {
    cancel: Cancel,
    steer: Arc<Mutex<Vec<Asked>>>,
    pub doing: Doing,
    /// Tools at work, by the ids of their calls.
    pub tools: HashMap<String, Cancel>,
    /// Tools that are done, before their results are in the log.
    pub results: HashMap<String, ToolResult>,
    /// What the helper did that is at work, if one is.
    pub steps: Vec<HelpStep>,
}

/// A tool that a helper uses.
#[derive(Clone, Debug, PartialEq)]
pub struct HelpStep {
    pub call: ToolCall,
    /// Nothing while it is at work.
    pub failed: Option<bool>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Doing {
    Waiting,
    Writing {
        thoughts: String,
        text: String,
        tool: Option<String>,
        letters: usize,
    },
    Tools,
    Summarizing,
}

impl Run {
    pub fn is_stopping(&self) -> bool {
        self.cancel.is_cancelled()
    }

    fn hear_help(&mut self, step: HelperStep) {
        match step {
            HelperStep::Started { tool, input } => self.steps.push(HelpStep {
                call: ToolCall {
                    id: String::new(),
                    name: tool,
                    input: Ok(input),
                },
                failed: None,
            }),
            HelperStep::Ended { failed } => {
                if let Some(last) = self.steps.last_mut() {
                    last.failed = Some(failed);
                }
            }
        }
    }
}

impl Chat {
    /// Whether the AI stopped before it was done, so that it can go on.
    pub fn can_go_on(&self) -> bool {
        let is_done = match self.log.last() {
            None | Some(Entry::Answered(_)) => true,
            Some(Entry::Summary(summary)) => summary.unfinished.is_none(),
            Some(Entry::Asked(_) | Entry::Reminded(_) | Entry::Results(_)) => false,
        };
        self.run.is_none() && !is_done
    }

    /// Whether a summary would save anything.
    pub fn can_summarize(&self) -> bool {
        let last = self
            .log
            .iter()
            .rposition(|e| matches!(e, Entry::Summary(_)));
        self.run.is_none() && self.log.len() - last.unwrap_or(0) >= 3
    }
}

/// What the thread of the AI tells the window.
enum Message {
    Ask(Ask),
    Doing(Doing),
    Added(Entry),
    Changed(usize, Entry),
    Started(String, Cancel),
    Finished(ToolResult),
    CannotSee,
    /// Nothing if people stopped it.
    Ended(Result<(), Option<String>>),
}

/// What a run starts with.
struct Job {
    log: Vec<Entry>,
    project: Id,
    /// The style guides of the project, in words.
    styles: String,
    plan: Option<Plan>,
    follows_plan: bool,
    off: HashSet<Group>,
    model: Model,
    /// Looks at pictures for a model that cannot.
    eyes: Option<Model>,
    /// Looks at graphics that were written.
    reviewer: Option<Model>,
    is_blind: bool,
    /// Does tasks that are handed over. The model itself if people chose no
    /// other, and whether that cannot look at pictures.
    helper: (Option<Model>, bool),
    lessons: Arc<Lessons>,
    only_summarize: bool,
    helpers: Option<Helpers>,
}

impl Chats {
    pub fn new(
        session: Entity<Session>,
        ai: Entity<Ai>,
        exporter: Entity<Exporter>,
        maker: Entity<Maker>,
        cx: &mut Context<Self>,
    ) -> Self {
        // Another model has room for more or less.
        cx.observe(&ai, |_, _, cx| cx.notify()).detach();
        let this = Self {
            session: session.clone(),
            ai,
            exporter,
            maker,
            chats: HashMap::new(),
            blind: HashSet::new(),
            followed: vec![],
            lessons: Arc::default(),
        };
        cx.observe(&session, |this, _, cx| this.load(cx)).detach();
        this
    }

    /// A choice that holds for the whole library.
    pub fn setting<T: DeserializeOwned>(&self, name: &str, cx: &mut Context<Self>) -> Option<T> {
        self.session.update(cx, |s, _| s.setting(name))
    }

    pub fn set_setting(&self, name: &str, value: &impl Serialize, cx: &mut Context<Self>) {
        self.session.update(cx, |s, _| s.set_setting(name, value));
    }

    pub fn open_id(&self, cx: &App) -> Option<Id> {
        Some(self.session.read(cx).open.as_ref()?.id.clone())
    }

    /// The chat of the open project.
    pub fn current(&self, cx: &App) -> Option<&Chat> {
        self.of(&self.open_id(cx)?)
    }

    /// The chat of a project, if it was read.
    pub fn of(&self, project: &str) -> Option<&Chat> {
        self.chats.get(project)
    }

    pub fn is_working(&self, project: &str) -> bool {
        self.chats.get(project).is_some_and(|c| c.run.is_some())
    }

    /// Stops the AI and lets go of the chat of a project that was deleted.
    pub fn forget(&mut self, project: &str, cx: &mut Context<Self>) {
        if let Some(Chat { run: Some(run), .. }) = self.chats.remove(project) {
            run.cancel.cancel();
        }
        cx.notify();
    }

    /// Reads the chat of the open project, if it was not read before.
    fn load(&mut self, cx: &mut Context<Self>) {
        let Some(project) = self.open_id(cx) else {
            return;
        };
        self.load_of(&project, cx);
        // The AI reads them as well, so they take up room.
        let session = self.session.read(cx);
        let follows = session.open.as_ref().map(|o| o.follows.as_slice());
        let follows = follows.unwrap_or_default();
        let is_same = |(a, b): (&Guide, &Id)| a.id == *b && session.guides.contains(a);
        let is_known =
            self.followed.len() == follows.len() && self.followed.iter().zip(follows).all(is_same);
        if is_known {
            return;
        }
        let guides = follows
            .iter()
            .filter_map(|id| session.guides.iter().find(|g| g.id == *id));
        self.followed = guides.cloned().collect();
        self.measure(&project, cx);
        cx.notify();
    }

    /// Reads the chat of a project, if it was not read before.
    pub fn load_of(&mut self, project: &str, cx: &mut Context<Self>) {
        if self.chats.contains_key(project) {
            return;
        }
        let read = self.session.update(cx, |s, _| {
            let library = s.library();
            let log = library.chat(project)?;
            let saved = library.chat_state(project)?;
            ave_store::Result::Ok((log, saved))
        });
        let mut chat = Chat::default();
        match read {
            Ok((log, saved)) => {
                chat.log = log;
                chat.saved = saved.unwrap_or_default();
            }
            Err(e) => chat.problem = Some(e.to_string()),
        }
        // The app was closed while tools were at work.
        if let Some(Entry::Answered(answer)) = chat.log.last()
            && !answer.calls.is_empty()
        {
            let results = answer.calls.iter().map(|call| ToolResult {
                call: call.id.clone(),
                text: "The app was closed. It is not known whether this was done.".into(),
                failed: true,
                ..ToolResult::default()
            });
            let results = Entry::Results(results.collect());
            self.chats.insert(project.into(), chat);
            self.add(project, results, cx);
        } else {
            self.chats.insert(project.into(), chat);
        }
        self.measure(project, cx);
        cx.notify();
    }

    /// Calculates how much room a chat takes.
    fn measure(&mut self, project: &str, cx: &App) {
        let styles = styles_in_words(&self.session.read(cx).styles(project));
        let added = &self.ai.read(cx).settings.active().instructions;
        let instructions = instructions(added, &styles);
        let off = self.off(project, cx);
        if let Some(chat) = self.chats.get_mut(project) {
            let tools = tools_without(&off);
            chat.tokens = tokens_of(&chat.log, &instructions, &tools);
        }
    }

    /// Tools that the AI does not get in a chat.
    fn off(&self, project: &str, cx: &App) -> HashSet<Group> {
        let chat = self.chats.get(project);
        let mut off = chat.map(|c| c.saved.off.clone()).unwrap_or_default();
        if !self.maker.read(cx).has_helpers() {
            off.insert(Group::Outside);
        }
        off
    }

    /// How full the model's room is, from 0 to 1.
    pub fn fullness(&self, cx: &App) -> f64 {
        let room = self.ai.read(cx).settings.active().room();
        let tokens = self.current(cx).map_or(0, |c| c.tokens);
        (tokens as f64 / room.max(1) as f64).min(1.0)
    }

    /// Adds to the log of a chat, also to the saved one.
    fn add(&mut self, project: &str, entry: Entry, cx: &mut Context<Self>) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        chat.log.push(entry);
        let number = chat.log.len() - 1;
        self.save_entry(project, number, cx);
        self.measure(project, cx);
    }

    fn save_entry(&mut self, project: &str, number: usize, cx: &mut Context<Self>) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        let entry = &chat.log[number];
        let saved = self.session.update(cx, |s, _| {
            s.library().save_chat_entry(project, number, entry)
        });
        if let Err(e) = saved {
            chat.problem = Some(e.to_string());
        }
    }

    /// Changes what is kept besides the log, for the open project.
    pub fn change_saved(&mut self, change: impl FnOnce(&mut Saved), cx: &mut Context<Self>) {
        if let Some(project) = self.open_id(cx) {
            self.change_saved_of(&project, change, cx);
        }
    }

    fn change_saved_of(
        &mut self,
        project: &str,
        change: impl FnOnce(&mut Saved),
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        change(&mut chat.saved);
        let state = &chat.saved;
        let saved = self
            .session
            .update(cx, |s, _| s.library().set_chat_state(project, state));
        if let Err(e) = saved {
            chat.problem = Some(e.to_string());
        }
        self.measure(project, cx);
        cx.notify();
    }

    /// Asks the AI something about the open project, now or when it is done
    /// with what it is doing.
    pub fn send(&mut self, prompt: Prompt, cx: &mut Context<Self>) {
        if let Some(project) = self.open_id(cx) {
            self.send_to(&project, prompt, cx);
        }
    }

    /// Like [`Chats::send`], for any project.
    pub fn send_to(&mut self, project: &str, prompt: Prompt, cx: &mut Context<Self>) {
        self.load_of(project, cx);
        let is_empty = prompt.text.trim().is_empty() && prompt.attachments.is_empty();
        let Some(chat) = self.chats.get_mut(project).filter(|_| !is_empty) else {
            return;
        };
        cx.notify();
        if chat.run.is_some() {
            chat.queue.push(prompt);
        } else {
            self.start(project, Some(prompt), false, cx);
        }
    }

    /// Has the AI read something from the queue right after its current step.
    /// If it is not working, it starts with that.
    pub fn send_now(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(project) = self.open_id(cx) else {
            return;
        };
        let asked = self.chats.get(&project).and_then(|c| c.queue.get(index));
        let Some(prompt) = asked.filter(|p| !p.is_sent).cloned() else {
            return;
        };
        let asked = self.asked(&project, &prompt, cx);
        let Some(chat) = self.chats.get_mut(&project) else {
            return;
        };
        cx.notify();
        match &chat.run {
            Some(run) => {
                let mut steer = run.steer.lock().unwrap_or_else(PoisonError::into_inner);
                steer.push(asked);
                chat.queue[index].is_sent = true;
            }
            None => {
                chat.queue.remove(index);
                self.start(&project, Some(prompt), false, cx);
            }
        }
    }

    pub fn unqueue(&mut self, index: usize, cx: &mut Context<Self>) {
        let Some(project) = self.open_id(cx) else {
            return;
        };
        if let Some(chat) = self.chats.get_mut(&project)
            && chat.queue.get(index).is_some_and(|p| !p.is_sent)
        {
            chat.queue.remove(index);
            cx.notify();
        }
    }

    /// Lets the AI go on where it stopped.
    pub fn go_on(&mut self, cx: &mut Context<Self>) {
        if let Some(project) = self.open_id(cx)
            && self.chats.get(&project).is_some_and(Chat::can_go_on)
        {
            self.start(&project, None, true, cx);
        }
    }

    pub fn stop(&mut self, cx: &mut Context<Self>) {
        if let Some(project) = self.open_id(cx) {
            self.stop_in(&project, cx);
        }
    }

    /// Like [`Chats::stop`], for any project.
    pub fn stop_in(&mut self, project: &str, cx: &mut Context<Self>) {
        if let Some(run) = self.of(project).and_then(|c| c.run.as_ref()) {
            run.cancel.cancel();
            cx.notify();
        }
    }

    /// Stops one tool. The AI hears about that and goes on.
    pub fn stop_tool(&mut self, call: &str, cx: &mut Context<Self>) {
        let run = self.current(cx).and_then(|c| c.run.as_ref());
        if let Some(cancel) = run.and_then(|r| r.tools.get(call)) {
            cancel.cancel();
            cx.notify();
        }
    }

    pub fn agree_with_plan(&mut self, cx: &mut Context<Self>) {
        self.change_saved(
            |saved| {
                if let Some(plan) = &mut saved.plan {
                    plan.is_agreed = true;
                }
            },
            cx,
        );
        let Some(project) = self.open_id(cx) else {
            return;
        };
        let prompt = Prompt {
            text: AGREED.into(),
            ..Prompt::default()
        };
        if self.is_working(&project) {
            self.send(prompt, cx);
        } else {
            self.start(&project, Some(prompt), true, cx);
        }
    }

    /// Takes the plan away.
    pub fn drop_plan(&mut self, cx: &mut Context<Self>) {
        self.change_saved(|saved| saved.plan = None, cx);
    }

    /// Forgets the whole chat of the open project.
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        let Some(project) = self.open_id(cx) else {
            return;
        };
        let Some(chat) = self.chats.get_mut(&project) else {
            return;
        };
        if chat.run.is_some() {
            return;
        }
        let cleared = self
            .session
            .update(cx, |s, _| s.library().clear_chat(&project));
        chat.problem = cleared.err().map(|e| e.to_string());
        if chat.problem.is_none() {
            chat.log.clear();
            chat.queue.clear();
            chat.edition += 1;
        }
        self.drop_plan(cx);
    }

    /// Has the AI sum up the chat, to make room.
    pub fn summarize(&mut self, cx: &mut Context<Self>) {
        let Some(project) = self.open_id(cx) else {
            return;
        };
        if self.chats.get(&project).is_some_and(Chat::can_summarize) {
            let job = self.job(&project, false, true, cx);
            self.run(&project, job, cx);
        }
    }

    /// What people ask, with what the AI has to know about the project.
    fn asked(&self, project: &str, prompt: &Prompt, cx: &mut Context<Self>) -> Asked {
        let mut context = self.context(project, cx).unwrap_or_default();
        if let Some(chat) = self.chats.get(project) {
            let plan = chat.saved.plan.as_ref().filter(|p| !p.is_done());
            if let Some(plan) = plan {
                context += &plan.in_words();
            } else if chat.saved.plan_first {
                context += PLAN_FIRST;
            }
        }
        let mut asked = Asked {
            text: prompt.text.trim().into(),
            context,
            ..Asked::default()
        };
        for attachment in prompt.attachments.clone() {
            match attachment {
                Attachment::Picture { picture, .. } => asked.pictures.push(picture),
                Attachment::Document(document) => asked.documents.push(document),
            }
        }
        asked
    }

    fn context(&self, project: &str, cx: &mut Context<Self>) -> Option<String> {
        self.session.update(cx, |session, _| {
            if let Some(open) = session.open.as_ref().filter(|o| o.id == project) {
                let track = open.track.iter();
                let selected: Vec<Id> = open.selected.iter().chain(track).cloned().collect();
                return Some(view(&View {
                    project: &open.name,
                    timeline: &open.timeline,
                    media: &open.media,
                    selected: &selected,
                    playhead: open.player.position(),
                }));
            }
            let library = session.library();
            let name = library.project(project).ok()?.name;
            Some(view(&View {
                project: &name,
                timeline: &library.open_project(project).ok()?.timeline,
                media: &library.media(project).ok()?,
                selected: &[],
                playhead: 0.0,
            }))
        })
    }

    fn start(
        &mut self,
        project: &str,
        prompt: Option<Prompt>,
        follows_plan: bool,
        cx: &mut Context<Self>,
    ) {
        if let Some(prompt) = prompt {
            let asked = self.asked(project, &prompt, cx);
            self.add(project, Entry::Asked(asked), cx);
        }
        let job = self.job(project, follows_plan, false, cx);
        self.run(project, job, cx);
    }

    fn job(&self, project: &str, follows_plan: bool, only_summarize: bool, cx: &App) -> Job {
        let ai = self.ai.read(cx);
        let settings = &ai.settings;
        let model = settings.active().clone();
        let chat = self.chats.get(project);
        Job {
            log: chat.map(|c| c.log.clone()).unwrap_or_default(),
            project: project.into(),
            styles: styles_in_words(&self.session.read(cx).styles(project)),
            plan: chat.and_then(|c| c.saved.plan.clone()),
            follows_plan,
            off: self.off(project, cx),
            eyes: settings
                .has_own_reviewer()
                .then(|| settings.reviewer().clone()),
            reviewer: ai.reviews.then(|| settings.reviewer().clone()),
            is_blind: self.blind.contains(&model.id),
            helper: (
                settings.has_own_helper().then(|| settings.helper().clone()),
                self.blind.contains(&settings.helper().id),
            ),
            lessons: self.lessons.clone(),
            model,
            only_summarize,
            helpers: self.maker.read(cx).helpers(),
        }
    }

    fn run(&mut self, project: &str, job: Job, cx: &mut Context<Self>) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        let cancel = Cancel::default();
        let steer = Arc::new(Mutex::new(Vec::new()));
        let (tell, told) = async_channel::unbounded();
        let doing = if job.only_summarize {
            Doing::Summarizing
        } else {
            Doing::Waiting
        };
        chat.problem = None;
        chat.run = Some(Run {
            cancel: cancel.clone(),
            steer: steer.clone(),
            doing,
            tools: HashMap::new(),
            results: HashMap::new(),
            steps: vec![],
        });
        cx.notify();
        let model = job.model.id.clone();
        let keys = self.ai.read(cx).keys.clone();
        thread::spawn(move || {
            let _awake = Awake::new("The AI is editing a video");
            let work = || work(job, &keys, &steer, &cancel, &tell);
            // Without an end, the window would wait for one forever.
            let ended = catch_unwind(AssertUnwindSafe(work));
            let ended = ended
                .unwrap_or_else(|_| Err(Some("Something went wrong in the app itself".into())));
            _ = tell.try_send(Message::Ended(ended));
        });
        let project = project.to_string();
        let group = Uuid::new_v4().to_string();
        cx.spawn(async move |this, cx| {
            let mut next = None;
            while let Some(mut message) = match next.take() {
                Some(next) => Some(next),
                None => told.recv().await.ok(),
            } {
                // Only the last of several partial answers is worth showing.
                while matches!(message, Message::Doing(_))
                    && let Ok(newer) = told.try_recv()
                {
                    if !matches!(newer, Message::Doing(_)) {
                        next = Some(newer);
                        break;
                    }
                    message = newer;
                }
                let heard = this.update(cx, |this, cx| {
                    this.hear(&project, &group, &model, message, cx);
                });
                if heard.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    fn hear(
        &mut self,
        project: &str,
        group: &str,
        model: &str,
        message: Message,
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        match message {
            Message::Ask(Ask::Plan(plan)) => {
                self.change_saved_of(project, |saved| saved.plan = Some(plan), cx);
            }
            Message::Ask(Ask::Help(step)) => {
                if let Some(run) = &mut chat.run {
                    run.hear_help(step);
                }
            }
            Message::Ask(ask) => {
                let label = Edit {
                    label: UNDO,
                    group: Some(group),
                };
                self.answer(ask, label, cx);
                return;
            }
            Message::CannotSee => _ = self.blind.insert(model.into()),
            Message::Doing(doing) => {
                if let Some(run) = &mut chat.run {
                    run.doing = doing;
                }
            }
            Message::Started(call, cancel) => {
                if let Some(run) = &mut chat.run {
                    run.tools.insert(call, cancel);
                    run.steps.clear();
                    run.doing = Doing::Tools;
                }
            }
            Message::Finished(result) => {
                if let Some(run) = &mut chat.run {
                    run.tools.remove(&result.call);
                    run.results.insert(result.call.clone(), result);
                }
            }
            Message::Added(entry) => {
                if let Some(run) = &mut chat.run {
                    run.doing = match &entry {
                        Entry::Answered(answer) if !answer.calls.is_empty() => Doing::Tools,
                        _ => Doing::Waiting,
                    };
                    if matches!(entry, Entry::Results(_)) {
                        run.results.clear();
                    }
                }
                if matches!(entry, Entry::Asked(_))
                    && let Some(sent) = chat.queue.iter().position(|p| p.is_sent)
                {
                    chat.queue.remove(sent);
                }
                self.add(project, entry, cx);
            }
            Message::Changed(number, entry) => {
                if let Some(old) = chat.log.get_mut(number) {
                    *old = entry;
                    chat.edition += 1;
                    self.save_entry(project, number, cx);
                }
            }
            Message::Ended(ended) => self.end(project, ended, cx),
        }
        cx.notify();
    }

    fn end(&mut self, project: &str, ended: Result<(), Option<String>>, cx: &mut Context<Self>) {
        let Some(chat) = self.chats.get_mut(project) else {
            return;
        };
        chat.run = None;
        // It ended before it could read these.
        chat.queue.iter_mut().for_each(|p| p.is_sent = false);
        let went_well = ended.is_ok();
        chat.problem = ended.err().flatten();
        let next = went_well && !chat.queue.is_empty();
        let next = next.then(|| chat.queue.remove(0));
        if chat.saved.plan.as_ref().is_some_and(Plan::is_done) {
            self.change_saved_of(project, |saved| saved.plan = None, cx);
        }
        if let Some(next) = next {
            self.start(project, Some(next), false, cx);
        }
    }

    /// Does what tools ask for, except showing plans.
    pub fn answer(&mut self, ask: Ask, label: Edit, cx: &mut Context<Self>) {
        match ask {
            Ask::Library(work) => {
                self.session.update(cx, |s, cx| s.lend_library(work, cx));
            }
            Ask::Edit(project, change, answer) => {
                let edited = self
                    .session
                    .update(cx, |s, cx| s.edit_for_ai(&project, label, change, cx));
                _ = answer.send(edited);
            }
            Ask::Export(project, wish, answer) => {
                _ = answer.send(self.export(&project, wish, cx));
            }
            Ask::Plan(_) | Ask::Help(_) => {}
        }
    }

    /// Starts an export next to the last one, without asking for a name.
    fn export(
        &mut self,
        project: &str,
        wish: ExportWish,
        cx: &mut Context<Self>,
    ) -> Result<PathBuf, String> {
        if self.exporter.read(cx).running().is_some() {
            return Err("Another export is still running".into());
        }
        let opened = self.session.update(cx, |s, _| {
            let media = s.media_folder();
            let library = s.library();
            let name = library.project(project)?.name;
            let timeline = library.open_project(project)?.timeline;
            ave_store::Result::Ok((name, timeline, media))
        });
        let (name, timeline, media) = opened.map_err(|e| e.to_string())?;
        if timeline.duration() <= 0.0 {
            return Err("There is nothing on the timeline yet".into());
        }
        let size = size_for(&timeline, wish.height)?;
        let last = self.exporter.read(cx).folder.clone();
        let folder = last.filter(|f| f.is_dir()).unwrap_or_else(movies);
        let name = file_name(wish.name.as_deref().unwrap_or(&name));
        let name = name.trim_end_matches(".mp4");
        let names = (2..).map(|n| format!("{name} {n}.mp4"));
        let mut paths = std::iter::once(format!("{name}.mp4"))
            .chain(names)
            .map(|name| folder.join(name));
        let output = paths
            .find(|p| !p.exists())
            .expect("there is no end to them");
        let options = ExportOptions {
            size: Some(size),
            allow_missing: true,
            ..ExportOptions::default()
        };
        self.exporter.update(cx, |e, cx| {
            e.start(Arc::new(timeline), media, output.clone(), options, cx);
        });
        Ok(output)
    }
}

/// The size of a video as high as this, in the shape of the project.
fn size_for(timeline: &Timeline, height: Option<u32>) -> Result<(u32, u32), String> {
    let Some(height) = height else {
        return Ok((timeline.width, timeline.height));
    };
    let shape = f64::from(timeline.width) / f64::from(timeline.height);
    // Videos have even sizes.
    let even = |side: f64| (side / 2.0).round() as u32 * 2;
    let size = (even(f64::from(height) * shape), even(f64::from(height)));
    if size.0.min(size.1) < 16 || size.0.max(size.1) > 8192 {
        return Err("The height has to fit in a video of at most 8192 pixels".into());
    }
    Ok(size)
}

/// Everything that the AI does, away from the window.
fn work(
    job: Job,
    keys: &Arc<dyn Keys>,
    steer: &Mutex<Vec<Asked>>,
    cancel: &Cancel,
    tell: &async_channel::Sender<Message>,
) -> Result<(), Option<String>> {
    let access = |model: Model| access(model, &**keys).map_err(Some);
    let model = access(job.model)?;
    let eyes = job.eyes.map(access).transpose()?;
    let reviewer = job.reviewer.map(access).transpose()?;
    let helper = job.helper.0.map(access).transpose()?;
    let instructions = instructions(&model.model.instructions, &job.styles);
    let mut log = job.log;
    let agent = Agent {
        model: &model,
        eyes: eyes.as_ref(),
        instructions: &instructions,
        is_blind: job.is_blind,
    };
    let send = |message| _ = tell.try_send(message);
    if job.only_summarize {
        let summary = summarize(&agent, &log, &tools_without(&job.off), cancel);
        let summary = summary.map_err(|e| why(&e.into()))?;
        send(Message::Added(summary));
        return Ok(());
    }
    let mut tools = Toolbox {
        host: Box::new(Far({
            let tell = tell.clone();
            move |ask| _ = tell.try_send(Message::Ask(ask))
        })),
        project: job.project,
        off: job.off,
        plan: job.plan,
        follows_plan: job.follows_plan,
        writer: model.clone(),
        reviewer,
        helpers: job.helpers,
        crew: Some(Crew {
            model: helper.unwrap_or_else(|| model.clone()),
            eyes: eyes.clone(),
            is_blind: job.helper.1,
            lessons: job.lessons,
        }),
        keys: keys.clone(),
    };
    let mut hear = |event: Event| match event {
        Event::Writing(Partial {
            thoughts,
            text,
            tool,
            letters,
        }) => {
            send(Message::Doing(Doing::Writing {
                thoughts: thoughts.into(),
                text: text.into(),
                tool: tool.map(Into::into),
                letters,
            }));
        }
        Event::Added(entry) => send(Message::Added(entry.clone())),
        Event::Changed(number, entry) => send(Message::Changed(number, entry.clone())),
        Event::Started(call, cancel) => send(Message::Started(call.id.clone(), cancel)),
        Event::Finished(result) => send(Message::Finished(result.clone())),
        Event::Summarizing => send(Message::Doing(Doing::Summarizing)),
        Event::CannotSee => send(Message::CannotSee),
    };
    let mut steer = || {
        let mut asked = steer.lock().unwrap_or_else(PoisonError::into_inner);
        std::mem::take(&mut *asked)
    };
    let done = agent.run(&mut log, &mut tools, &mut steer, cancel, &mut hear);
    done.map_err(|e| why(&e))
}

/// What to tell people. Nothing if they stopped it themselves.
fn why(error: &AgentError) -> Option<String> {
    (*error != AgentError::Ask(Error::Cancelled)).then(|| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exports_keep_the_shape_of_the_project() {
        let tall = Timeline {
            width: 1080,
            height: 1920,
            ..Timeline::default()
        };
        assert_eq!(size_for(&tall, None), Ok((1080, 1920)));
        assert_eq!(size_for(&tall, Some(1280)), Ok((720, 1280)));
        assert_eq!(size_for(&tall, Some(853)), Ok((480, 854)));
        assert!(size_for(&tall, Some(0)).is_err());
        assert!(size_for(&tall, Some(9000)).is_err());
    }
}

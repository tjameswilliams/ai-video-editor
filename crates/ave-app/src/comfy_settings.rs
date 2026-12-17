//! The form about ComfyUI: where it runs, the workflows people use, and what
//! can be set in each of them.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::thread;

use ave_ai::Cancel;
use ave_connect::{
    Comfy, Field, Graph, Kind, Role, Spot, Takes, USUAL_ADDRESS, Workflow, describe, key, refine,
    trial,
};
use ave_core::model::Id;
use ave_tools::ComfySettings;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Div, Entity, EventEmitter, FontWeight, PathPromptOptions, SharedString,
    TestSupportExt, Window, div, px, rgb,
};
use serde_json::Value;
use uuid::Uuid;

use crate::ai::Ai;
use crate::comfy_help::Help;
use crate::maker::{Maker, Studied, Study};
use crate::theme;
use crate::widgets::{caption, choice, dialog, note, options, picker, row};

pub struct Closed;

pub struct ComfyForm {
    maker: Entity<Maker>,
    ai: Entity<Ai>,
    /// Only saved at the end.
    workflows: Vec<Workflow>,
    removed: Vec<Id>,
    /// The workflow in the fields.
    shown: Option<Workflow>,
    /// The input that is being edited.
    field: Option<usize>,
    shows_more: bool,
    address: Entity<InputState>,
    texts: Texts,
    /// The talk with the AI about the workflow that is shown.
    help: Help,
    wish: Entity<TextareaState>,
    problem: Option<String>,
    state: Check,
}

/// The text fields, for the workflow and for the input that is shown.
struct Texts {
    name: Entity<InputState>,
    about: Entity<TextareaState>,
    guide: Entity<TextareaState>,
    added: Entity<InputState>,
    output: Entity<InputState>,
    fps: Entity<InputState>,
    cut: Entity<InputState>,
    address: Entity<InputState>,
    label: Entity<InputState>,
    key: Entity<InputState>,
    spots: Entity<InputState>,
    field_about: Entity<InputState>,
    standard: Entity<InputState>,
    min: Entity<InputState>,
    max: Entity<InputState>,
    options: Entity<InputState>,
    most: Entity<InputState>,
}

enum Check {
    None,
    Running(Cancel),
    Done(Result<String, String>),
}

impl EventEmitter<Closed> for ComfyForm {}

impl Drop for ComfyForm {
    fn drop(&mut self) {
        if let Check::Running(cancel) = &self.state {
            cancel.cancel();
        }
    }
}

/// A number people typed, also with a comma. Nothing if it is empty.
fn number(text: &str, what: &str) -> Result<Option<f64>, String> {
    let text = text.trim().replace(',', ".");
    if text.is_empty() {
        return Ok(None);
    }
    let number = text.parse::<f64>().ok().filter(|n| n.is_finite());
    number.map(Some).ok_or(format!("{what} has to be a number"))
}

/// Reads what people typed for an input.
pub fn read_value(takes: Takes, text: &str, what: &str) -> Result<Option<Value>, String> {
    let text = text.trim();
    if text.is_empty() {
        return Ok(None);
    }
    Ok(Some(match takes {
        Takes::Number => number(text, what)?.into(),
        Takes::Whole => match text.parse::<i64>() {
            Ok(number) => number.into(),
            Err(_) => return Err(format!("{what} has to be a whole number")),
        },
        Takes::Switch => match text.to_lowercase().as_str() {
            "yes" | "true" | "on" => true.into(),
            "no" | "false" | "off" => false.into(),
            _ => return Err(format!("{what} has to be yes or no")),
        },
        _ => text.into(),
    }))
}

/// The site of a page, without what everybody knows.
fn short_address(address: &str) -> String {
    let (_, rest) = address.split_once("://").unwrap_or(("", address));
    let site = rest.split('/').next().unwrap_or(rest);
    site.trim_start_matches("www.").into()
}

/// The opposite of [`read_value`].
pub fn write_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(true) => "yes".into(),
        Value::Bool(false) => "no".into(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

impl ComfyForm {
    pub fn new(
        maker: Entity<Maker>,
        ai: Entity<Ai>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut field = |placeholder: &'static str| {
            cx.new(|cx| InputState::new(window, cx).placeholder(placeholder))
        };
        let address = field(USUAL_ADDRESS);
        let (name, added, output) = (field("Name"), field("Nothing"), field("Found by itself"));
        let (fps, cut) = (field("Found by itself"), field("0"));
        let own_address = field("The usual one");
        let (label, key) = (field("Length"), field("length"));
        let (spots, field_about) = (field("12.text, 15.text"), field("What it does"));
        let standard = field("As in the workflow");
        let (min, max) = (field("None"), field("None"));
        let options = field("None, or: fast, slow");
        let most = field("As many as it sets");
        let mut area = |placeholder: &'static str, rows: (usize, usize)| {
            cx.new(|cx| {
                TextareaState::new(window, cx)
                    .auto_grow(rows.0, rows.1)
                    .placeholder(placeholder)
            })
        };
        let about = area("When to use it. The AI reads this too", (2, 4));
        let guide = area("How to write prompts for it. The AI reads this too", (3, 8));
        let wish = area(
            "What to do, or an answer. Leave it empty to have everything checked",
            (1, 5),
        );
        let (comfy, workflows) = {
            let maker = maker.read(cx);
            (maker.comfy.address.clone(), maker.workflows.clone())
        };
        address.update(cx, |i, cx| i.set_value(comfy, window, cx));
        cx.observe(&maker, |_, _, cx| cx.notify()).detach();
        cx.subscribe_in(&maker, window, Self::hear_study).detach();
        let mut this = Self {
            maker,
            ai,
            help: Help::default(),
            wish,
            workflows,
            removed: vec![],
            shown: None,
            field: None,
            shows_more: false,
            address,
            texts: Texts {
                name,
                about,
                guide,
                added,
                output,
                fps,
                cut,
                address: own_address,
                label,
                key,
                spots,
                field_about,
                standard,
                min,
                max,
                options,
                most,
            },
            problem: None,
            state: Check::None,
        };
        if let Some(first) = this.workflows.first().cloned() {
            this.show(first, window, cx);
        }
        this
    }

    /// Puts a workflow in the fields.
    fn show(&mut self, workflow: Workflow, window: &mut Window, cx: &mut Context<Self>) {
        let number = |n: Option<f64>| n.map(|n| n.to_string()).unwrap_or_default();
        let texts = &self.texts;
        for (input, text) in [
            (&texts.name, workflow.name.clone()),
            (&texts.added, workflow.added.clone()),
            (&texts.output, workflow.output.clone().unwrap_or_default()),
            (&texts.fps, number(workflow.fps)),
            (&texts.cut, workflow.cut_frames.to_string()),
            (&texts.address, workflow.address.clone()),
        ] {
            input.update(cx, |i, cx| i.set_value(text, window, cx));
        }
        for (input, text) in [
            (&texts.about, workflow.about.clone()),
            (&texts.guide, workflow.guide.clone()),
        ] {
            input.update(cx, |i, cx| i.set_value(text, window, cx));
        }
        if self.shown.as_ref().is_none_or(|w| w.id != workflow.id) {
            self.help = Help::default();
        }
        self.problem = None;
        self.field = None;
        self.shown = Some(workflow);
        cx.notify();
    }

    /// Opens an input for editing.
    fn show_field(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = self.shown.as_ref().and_then(|w| w.fields.get(at)).cloned() else {
            return;
        };
        let number = |n: Option<f64>| n.map(|n| n.to_string()).unwrap_or_default();
        let spots = field.spots.iter().map(Spot::to_string);
        let spots = spots.collect::<Vec<_>>().join(", ");
        let standard = field.standard.as_ref().map(write_value).unwrap_or_default();
        let texts = &self.texts;
        for (input, text) in [
            (&texts.label, field.label.clone()),
            (&texts.key, field.key.clone()),
            (&texts.spots, spots),
            (&texts.field_about, field.about.clone()),
            (&texts.standard, standard),
            (&texts.min, number(field.min)),
            (&texts.max, number(field.max)),
            (&texts.options, field.options.join(", ")),
            (&texts.most, number(field.most.map(|n| n as f64))),
        ] {
            input.update(cx, |i, cx| i.set_value(text, window, cx));
        }
        self.field = Some(at);
        cx.notify();
    }

    /// Asks the AI to set up the workflow, or to go on with it.
    fn ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let Some(workflow) = self.shown.clone() else {
            return;
        };
        let wish = self.wish.read(cx).value().trim().to_string();
        let wish = match wish.is_empty() {
            true => "Set up this workflow.".into(),
            false => wish,
        };
        self.wish.update(cx, |i, cx| i.set_value("", window, cx));
        self.field = None;
        let comfy = match workflow.address.is_empty() {
            true => self.comfy(cx),
            false => Comfy::new(&workflow.address),
        };
        let ai = self.ai.read(cx);
        let (model, keys) = (ai.settings.active().clone(), ai.keys.clone());
        let told = self.help.ask(&workflow, &wish, comfy, model, keys);
        cx.spawn_in(window, async move |this, cx| {
            while let Ok(message) = told.recv().await {
                let heard = this.update_in(cx, |this, window, cx| {
                    let is_shown = this.shown.as_ref().is_some_and(|w| w.id == workflow.id);
                    if is_shown && let Some(changed) = this.help.hear(message) {
                        this.show(changed, window, cx);
                    }
                    cx.notify();
                });
                if heard.is_err() {
                    return;
                }
            }
        })
        .detach();
    }

    /// Has an AI find out on the web how to write prompts for the workflow. That
    /// goes on when the form is closed.
    fn study(&mut self, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        if let Some(workflow) = self.shown.clone() {
            let model = self.ai.read(cx).settings.active().clone();
            self.maker.update(cx, |m, cx| m.study(workflow, model, cx));
        }
    }

    /// Takes over what was found out, next to everything that is not saved yet.
    fn hear_study(
        &mut self,
        _: &Entity<Maker>,
        Studied(id, learned): &Studied,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let shown = self.shown.iter_mut();
        for workflow in self.workflows.iter_mut().chain(shown) {
            if workflow.id == *id {
                learned.put_in(workflow);
            }
        }
        if self.shown.as_ref().is_some_and(|w| w.id == *id) {
            for (input, text) in [
                (&self.texts.about, learned.about.clone()),
                (&self.texts.guide, learned.guide.clone()),
            ] {
                input.update(cx, |i, cx| i.set_value(text, window, cx));
            }
        }
        cx.notify();
    }

    /// Whether the AI is busy, and what it said.
    #[cfg(test)]
    pub fn help_now(&self) -> (bool, Option<String>) {
        (self.is_helped(), self.help.said().map(String::from))
    }

    fn is_helped(&self) -> bool {
        self.help.doing.is_some()
    }

    /// Reads the fields into the workflows. Returns whether they make sense.
    fn keep(&mut self, cx: &mut Context<Self>) -> bool {
        cx.notify();
        if self.is_helped() {
            self.problem = Some("Wait until the AI is done, or stop it first".into());
            return false;
        }
        self.problem = self.read(cx).err();
        self.problem.is_none()
    }

    fn read(&mut self, cx: &mut Context<Self>) -> Result<(), String> {
        let Some(mut workflow) = self.shown.clone() else {
            return Ok(());
        };
        let read = |input: &Entity<InputState>| input.read(cx).value().trim().to_string();
        let texts = &self.texts;
        workflow.name = read(&texts.name);
        if workflow.name.is_empty() {
            return Err("Enter a name for the workflow".into());
        }
        let mut others = self.workflows.iter().filter(|w| w.id != workflow.id);
        if others.any(|w| w.name.eq_ignore_ascii_case(&workflow.name)) {
            return Err("Another workflow has this name already".into());
        }
        workflow.about = texts.about.read(cx).value().trim().into();
        workflow.guide = texts.guide.read(cx).value().trim().into();
        workflow.added = read(&texts.added);
        workflow.address = read(&texts.address);
        let output = read(&texts.output);
        let output = output.trim_start_matches('#');
        workflow.output = (!output.is_empty()).then(|| output.into());
        workflow.fps = number(&read(&texts.fps), "The frame rate")?;
        let cut = number(&read(&texts.cut), "Frames to cut off")?;
        workflow.cut_frames = cut.unwrap_or(0.0).clamp(0.0, 1000.0) as u32;
        if let Some(field) = self.field.and_then(|at| workflow.fields.get_mut(at)) {
            self.read_field(field, cx)?;
        }
        let place = self.workflows.iter_mut().find(|w| w.id == workflow.id);
        match place {
            Some(old) => *old = workflow.clone(),
            None => self.workflows.push(workflow.clone()),
        }
        // Only one can be the preferred one of its kind.
        if workflow.is_preferred {
            let same = |w: &&mut Workflow| w.kind == workflow.kind && w.id != workflow.id;
            let others = self.workflows.iter_mut().filter(same);
            others.for_each(|w| w.is_preferred = false);
        }
        self.shown = Some(workflow);
        Ok(())
    }

    fn read_field(&self, field: &mut Field, cx: &Context<Self>) -> Result<(), String> {
        let read = |input: &Entity<InputState>| input.read(cx).value().trim().to_string();
        let texts = &self.texts;
        field.label = read(&texts.label);
        if field.label.is_empty() {
            return Err("Enter a name for the input".into());
        }
        let name = field.label.clone();
        field.key = match read(&texts.key) {
            empty if empty.is_empty() => key(&name),
            own => own,
        };
        if let Some(takes) = field.role.takes() {
            field.takes = takes;
        }
        let spots = read(&texts.spots);
        let spots = spots.split(',').map(str::trim).filter(|s| !s.is_empty());
        let spots = spots.map(|s| {
            let spot = Spot::read(s.trim_start_matches('#'));
            spot.ok_or_else(|| format!("{name}: {s} is not a node and an input, such as 12.text"))
        });
        field.spots = spots.collect::<Result<_, _>>()?;
        field.about = read(&texts.field_about);
        let options = read(&texts.options);
        let options = options.split(',').map(str::trim).filter(|o| !o.is_empty());
        field.options = options.map(String::from).collect();
        let takes = field.takes;
        field.standard = match takes.is_file() {
            true => None,
            false => read_value(takes, &read(&texts.standard), &name)?,
        };
        let most = number(&read(&texts.most), "The number of files")?;
        field.most = most.map(|n| n.clamp(1.0, 100.0) as usize);
        field.min = number(&read(&texts.min), "The smallest value")?;
        field.max = number(&read(&texts.max), "The largest value")?;
        Ok(())
    }

    fn select(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.keep(cx)
            && let Some(workflow) = self.workflows.iter().find(|w| w.id == id).cloned()
        {
            self.show(workflow, window, cx);
        }
    }

    /// Opens another input, or closes the open one.
    fn toggle_field(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        match self.field == Some(at) {
            true => self.field = None,
            false => self.show_field(at, window, cx),
        }
    }

    fn add_field(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let Some(workflow) = &mut self.shown else {
            return;
        };
        workflow.fields.push(Field {
            label: "New input".into(),
            key: "new_input".into(),
            ..Field::default()
        });
        let last = workflow.fields.len() - 1;
        self.show_field(last, window, cx);
    }

    fn remove_field(&mut self, cx: &mut Context<Self>) {
        if self.is_helped() {
            return;
        }
        if let (Some(at), Some(workflow)) = (self.field.take(), &mut self.shown)
            && at < workflow.fields.len()
        {
            workflow.fields.remove(at);
            self.keep(cx);
        }
    }

    fn change(&mut self, change: impl FnOnce(&mut Workflow), cx: &mut Context<Self>) {
        if self.is_helped() {
            return;
        }
        if let Some(workflow) = &mut self.shown {
            change(workflow);
        }
        cx.notify();
    }

    fn change_field(&mut self, change: impl FnOnce(&mut Field), cx: &mut Context<Self>) {
        let at = self.field;
        self.change(
            |w| {
                if let Some(field) = at.and_then(|at| w.fields.get_mut(at)) {
                    change(field);
                }
            },
            cx,
        );
    }

    fn remove(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shown) = self.shown.take() else {
            return;
        };
        self.help = Help::default();
        self.workflows.retain(|w| w.id != shown.id);
        self.removed.push(shown.id);
        self.field = None;
        self.problem = None;
        if let Some(first) = self.workflows.first().cloned() {
            self.show(first, window, cx);
        }
        cx.notify();
    }

    fn choose_files(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Add".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = chosen.await {
                let _ = this.update_in(cx, |this, window, cx| this.add(paths, window, cx));
            }
        })
        .detach();
    }

    /// Adds workflows that were exported from ComfyUI.
    pub fn add(&mut self, paths: Vec<PathBuf>, window: &mut Window, cx: &mut Context<Self>) {
        let mut problems = vec![];
        let mut last = None;
        for path in paths {
            let name = path.file_stem().unwrap_or_default().to_string_lossy();
            let text = std::fs::read_to_string(&path).map_err(|e| e.to_string());
            match text.and_then(|text| Graph::read(&text)) {
                Ok(graph) => {
                    let taken: BTreeSet<_> = self
                        .workflows
                        .iter()
                        .map(|w| w.name.to_lowercase())
                        .collect();
                    let mut names = std::iter::once(name.to_string())
                        .chain((2..).map(|n| format!("{name} {n}")));
                    let name = names.find(|n| !taken.contains(&n.to_lowercase()));
                    let mut workflow = describe(&name.unwrap_or_default(), graph);
                    workflow.id = Uuid::new_v4().to_string();
                    last = Some(workflow.clone());
                    self.learn(&workflow, cx);
                    self.workflows.push(workflow);
                }
                Err(e) => problems.push(format!("{name}: {e}")),
            }
        }
        if let Some(workflow) = last {
            self.show(workflow, window, cx);
        }
        if !problems.is_empty() {
            self.problem = Some(problems.join(". "));
        }
        cx.notify();
    }

    fn comfy(&self, cx: &Context<Self>) -> Comfy {
        Comfy::new(self.address.read(cx).value().trim())
    }

    /// Asks ComfyUI which options and limits the inputs of a new workflow have.
    /// Without an answer they stay as they are.
    fn learn(&mut self, workflow: &Workflow, cx: &mut Context<Self>) {
        let (comfy, mut refined) = (self.comfy(cx), workflow.clone());
        let before = workflow.clone();
        let work = cx.background_executor().spawn(async move {
            let nodes = comfy.nodes(&Cancel::default()).ok()?;
            refine(&mut refined, &nodes);
            Some(refined)
        });
        cx.spawn(async move |this, cx| {
            let Some(refined) = work.await else { return };
            let _ = this.update(cx, |this, cx| {
                // Not if people changed something meanwhile.
                let shown = this.shown.iter_mut();
                for workflow in this.workflows.iter_mut().chain(shown) {
                    if *workflow == before && this.field.is_none() {
                        *workflow = refined.clone();
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn check(&mut self, cx: &mut Context<Self>) {
        let cancel = Cancel::default();
        let comfy = self.comfy(cx);
        self.state = Check::Running(cancel.clone());
        cx.notify();
        let (tell, told) = async_channel::bounded(1);
        thread::spawn({
            let cancel = cancel.clone();
            move || _ = tell.try_send(comfy.check(&cancel).map_err(|e| e.to_string()))
        });
        cx.spawn(async move |this, cx| {
            let Ok(answer) = told.recv().await else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if !cancel.is_cancelled() {
                    this.state = Check::Done(answer);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn save(&mut self, cx: &mut Context<Self>) {
        if !self.keep(cx) {
            return;
        }
        let address = self.address.read(cx).value().trim().to_string();
        let is_address = address.is_empty() || address.starts_with("http");
        if !is_address {
            self.problem = Some("The address has to start with http:// or https://".into());
            return;
        }
        let saved = self.maker.update(cx, |maker, cx| {
            for id in &self.removed {
                maker.delete_workflow(id, cx)?;
            }
            for workflow in &self.workflows {
                if !maker.workflows.contains(workflow) {
                    maker.save_workflow(workflow.clone(), cx)?;
                }
            }
            maker.set_comfy(ComfySettings { address }, cx);
            Ok(())
        });
        match saved {
            Ok(()) => cx.emit(Closed),
            Err(e) => self.problem = Some(e),
        }
    }

    /// What the AI says about the workflow, and where to ask it.
    fn helper(&self, cx: &mut Context<Self>) -> Div {
        let model = &self.ai.read(cx).settings.active().name;
        let said = self.help.said().map(String::from);
        let problem = self.help.problem.clone();
        let panel = div()
            .p_2()
            .flex()
            .flex_col()
            .gap_2()
            .rounded(px(4.0))
            .bg(rgb(theme::RAISED))
            .children(said.map(|text| div().text_sm().child(SharedString::from(text))))
            .children(problem.map(|text| note(theme::PLAYHEAD, text)));
        if let Some((_, doing)) = &self.help.doing {
            return panel.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(Spinner::new().xsmall())
                    .child(caption(format!("{doing}...")).flex_1())
                    .child(
                        Button::new("stop-help")
                            .ghost()
                            .xsmall()
                            .label("Stop")
                            .accessibility_label("Stop the AI")
                            .on_click(cx.listener(|this, _, _, _| this.help.stop())),
                    ),
            );
        }
        panel.child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    div().flex_1().min_w_0().child(
                        Textarea::new(&self.wish)
                            .aria_label("What to tell the AI")
                            .small(),
                    ),
                )
                .child(
                    Button::new("ask-help")
                        .outline()
                        .small()
                        .label("Set up with AI")
                        .tooltip(format!(
                            "{model} reads the workflow and finds out what can be set. Nothing is generated"
                        ))
                        .on_click(cx.listener(|this, _, window, cx| this.ask(window, cx))),
                ),
        )
    }

    /// How to write prompts for the workflow, and who finds that out.
    fn guide(&self, workflow: &Workflow, cx: &mut Context<Self>) -> Div {
        let id = workflow.id.clone();
        let model = &self.ai.read(cx).settings.active().name;
        let is_own = !workflow.guide.trim().is_empty();
        let study = self.maker.read(cx).study_of(&id);
        let (doing, problem) = match study {
            Some(Study::Working { doing, cancel }) => {
                let doing = match cancel.is_cancelled() {
                    true => "Stopping".to_string(),
                    false => doing.clone(),
                };
                (Some(doing), None)
            }
            Some(Study::Failed(problem)) => (None, Some(problem.clone())),
            None => (None, None),
        };
        let guide = Textarea::new(&self.texts.guide)
            .aria_label("Prompt guide")
            .small();
        let part = div().flex().flex_col().gap_2().child(guide);
        let part = match doing {
            Some(doing) => part.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(Spinner::new().xsmall())
                    .child(caption(format!("{doing}...")).flex_1().min_w_0().truncate())
                    .child(
                        Button::new("stop-study")
                            .ghost()
                            .xsmall()
                            .label("Stop")
                            .accessibility_label("Stop finding out")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.maker.update(cx, |m, cx| m.stop_study(&id, cx));
                            })),
                    ),
            ),
            None => part.child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .child(
                        caption(match is_own {
                            true => "The AI reads this before it uses the workflow.",
                            false => "Each model wants its own kind of prompt. An AI can read about this one on the web and write it down. That takes a few minutes.",
                        })
                        .flex_1()
                        .min_w_0(),
                    )
                    .child(
                        Button::new("study-workflow")
                            .outline()
                            .small()
                            .label(match is_own {
                                true => "Find out again",
                                false => "Find out with AI",
                            })
                            .tooltip(format!(
                                "{model} searches the web, then writes this guide and when to use the workflow. It goes on when you close this"
                            ))
                            .on_click(cx.listener(|this, _, _, cx| this.study(cx))),
                    ),
            ),
        };
        let pages = workflow.sources.iter().filter(|_| is_own).enumerate();
        let pages = pages.map(|(i, address)| {
            let (shown, address) = (short_address(address), address.clone());
            Button::new(("guide-source", i))
                .link()
                .xsmall()
                .label(shown)
                .tooltip(address.clone())
                .on_click(move |_, _, cx| cx.open_url(&address))
        });
        let pages: Vec<_> = pages.collect();
        part.children(problem.map(|text| note(theme::PLAYHEAD, text)))
            .when(!pages.is_empty(), |part| {
                let row = div().flex().flex_wrap().items_center().gap_2();
                part.child(row.child(caption("From")).children(pages))
            })
    }

    fn list(&self, cx: &mut Context<Self>) -> Div {
        let shown = self.shown.as_ref().map(|w| &w.id);
        let items: Vec<_> = self
            .workflows
            .iter()
            .enumerate()
            .map(|(i, workflow)| {
                let id = workflow.id.clone();
                let name = match (workflow.is_off, workflow.can_run()) {
                    (true, _) => format!("{} (off)", workflow.name),
                    (_, false) => format!("{} (!)", workflow.name),
                    _ => workflow.name.clone(),
                };
                choice(Button::new(("workflow", i)), shown == Some(&id))
                    .small()
                    .w_full()
                    .label(name)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.select(&id, window, cx);
                    }))
            })
            .collect();
        div()
            .flex_none()
            .w(px(190.0))
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .id("workflows")
                    .max_h(px(440.0))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(items),
            )
            .child(
                Button::new("add-workflow")
                    .outline()
                    .small()
                    .icon(IconName::Plus)
                    .label("Add workflows...")
                    .tooltip("In ComfyUI, use Export (API) to get the files")
                    .on_click(cx.listener(|this, _, window, cx| this.choose_files(window, cx))),
            )
    }

    fn editor(&self, workflow: &Workflow, cx: &mut Context<Self>) -> AnyElement {
        let this = cx.entity();
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).small();
            row(label, div().child(input))
        };
        let area = |label: &'static str, input: &Entity<TextareaState>| {
            row(
                label,
                div().child(Textarea::new(input).aria_label(label).small()),
            )
        };
        let kinds = Kind::ALL.map(|k| (k.name(), k));
        let kind = picker(
            "workflow-kind",
            "Kind",
            options(&kinds),
            Some(&workflow.kind),
            move |kind, _, cx| {
                this.update(cx, |this, cx| this.change(|w| w.kind = kind, cx));
            },
        );
        let heading = |text: &'static str| {
            div()
                .pt_2()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(theme::MUTED))
                .child(text)
        };
        let issues = workflow.issues();
        let idle = match trial(workflow) {
            Ok((_, idle)) if issues.iter().all(|i| !i.is_serious) => idle,
            _ => vec![],
        };
        let idle = idle.into_iter().map(|key| {
            let field = workflow.fields.iter().find(|f| f.key == key);
            let name = field.map_or(key.clone(), |f| f.label.clone());
            note(
                theme::WARNING,
                format!("{name} changes nothing in the workflow"),
            )
        });
        let issues = issues.into_iter().map(|issue| {
            let color = match issue.is_serious {
                true => theme::PLAYHEAD,
                false => theme::WARNING,
            };
            note(color, issue.text)
        });
        let issues: Vec<_> = issues.chain(idle).collect();
        let fields: Vec<_> = (0..workflow.fields.len())
            .map(|at| self.field_row(workflow, at, cx))
            .collect();
        let (is_off, is_preferred) = (workflow.is_off, workflow.is_preferred);
        div()
            .id("workflow-editor")
            .flex_1()
            .min_w_0()
            .max_h(px(480.0))
            .overflow_y_scroll()
            .pr_2()
            .flex()
            .flex_col()
            .gap_2()
            .child(text("Name", "workflow-name", &self.texts.name))
            .child(row("Kind", div().child(kind)))
            .child(area("When to use it", &self.texts.about))
            .child(row(
                "",
                div()
                    .child(
                        Checkbox::new("workflow-on")
                            .label("Use it")
                            .small()
                            .checked(!is_off)
                            .on_click(cx.listener(|this, on: &bool, _, cx| {
                                let off = !*on;
                                this.change(|w| w.is_off = off, cx);
                            })),
                    )
                    .child(
                        Checkbox::new("workflow-preferred")
                            .label("Prefer it to others of its kind")
                            .small()
                            .checked(is_preferred)
                            .on_click(cx.listener(|this, on: &bool, _, cx| {
                                let on = *on;
                                this.change(|w| w.is_preferred = on, cx);
                            })),
                    ),
            ))
            .children(issues)
            .child(self.helper(cx))
            .child(heading("HOW TO WRITE PROMPTS FOR IT"))
            .child(self.guide(workflow, cx))
            .child(heading("WHAT CAN BE SET"))
            .children(fields)
            .child(
                div().flex().child(
                    Button::new("add-field")
                        .ghost()
                        .xsmall()
                        .icon(IconName::Plus)
                        .label("Add input")
                        .on_click(cx.listener(|this, _, window, cx| this.add_field(window, cx))),
                ),
            )
            .child(
                div().flex().child(
                    Button::new("workflow-more")
                        .ghost()
                        .xsmall()
                        .label(match self.shows_more {
                            true => "Fewer settings",
                            false => "More settings",
                        })
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.shows_more = !this.shows_more;
                            cx.notify();
                        })),
                ),
            )
            .when(self.shows_more, |editor| {
                editor
                    .child(text("Ends prompts", "workflow-added", &self.texts.added))
                    .child(text("Result node", "workflow-output", &self.texts.output))
                    .child(text("Frame rate", "workflow-fps", &self.texts.fps))
                    .child(text("Cut off frames", "workflow-cut", &self.texts.cut))
                    .child(text("Own address", "workflow-address", &self.texts.address))
            })
            .child(
                div().flex().child(
                    Button::new("remove-workflow")
                        .ghost()
                        .xsmall()
                        .label("Remove this workflow")
                        .on_click(cx.listener(|this, _, window, cx| this.remove(window, cx))),
                ),
            )
            .into_any_element()
    }

    fn field_row(&self, workflow: &Workflow, at: usize, cx: &mut Context<Self>) -> Div {
        let field = &workflow.fields[at];
        let is_open = self.field == Some(at);
        let mut about = match field.role {
            Role::Other => field.takes.name().to_string(),
            role => role.name().into(),
        };
        if field.is_needed {
            about += ", needed";
        }
        let head = div()
            .id(("workflow-field", at))
            .flex()
            .items_center()
            .gap_2()
            .px_2()
            .py_1()
            .rounded(px(4.0))
            .cursor_pointer()
            .hover(|r| r.bg(rgb(theme::RAISED)))
            .on_click(cx.listener(move |this, _, window, cx| this.toggle_field(at, window, cx)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .child(SharedString::from(field.label.clone())),
            )
            .child(caption(about).flex_none())
            .test_support();
        div()
            .flex()
            .flex_col()
            .border_1()
            .border_color(rgb(theme::LINE))
            .rounded(px(4.0))
            .child(head)
            .when(is_open, |row| row.child(self.field_editor(field, cx)))
    }

    fn field_editor(&self, field: &Field, cx: &mut Context<Self>) -> Div {
        let text = |label: &'static str, id: &'static str, input: &Entity<InputState>| {
            let input = Input::new(input).id(id).aria_label(label).xsmall();
            row(label, div().child(input))
        };
        let (for_role, for_takes) = (cx.entity(), cx.entity());
        let role = picker(
            "field-role",
            "What it is",
            options(&Role::ALL),
            Some(&field.role),
            move |role: Role, _, cx| {
                for_role.update(cx, |this, cx| {
                    this.change_field(
                        |f| {
                            f.role = role;
                            f.takes = role.takes().unwrap_or(f.takes);
                        },
                        cx,
                    );
                });
            },
        );
        let takes = picker(
            "field-takes",
            "What it takes",
            options(&Takes::ALL),
            Some(&field.takes),
            move |takes, _, cx| {
                for_takes.update(cx, |this, cx| this.change_field(|f| f.takes = takes, cx));
            },
        );
        let is_number = matches!(field.takes, Takes::Number | Takes::Whole);
        let is_long = matches!(field.takes, Takes::Sound | Takes::Video);
        let has_limits = is_number || is_long;
        let (least, longest) = match is_long {
            true => ("Shortest (s)", "Longest (s)"),
            false => ("At least", "At most"),
        };
        div()
            .p_2()
            .flex()
            .flex_col()
            .gap_1p5()
            .child(text("Name", "field-label", &self.texts.label))
            .child(text("Key for the AI", "field-key", &self.texts.key))
            .child(row("What it is", div().child(role)))
            .when(field.role.takes().is_none(), |f| {
                f.child(row("Takes", div().child(takes)))
            })
            .child(text("Sets", "field-spots", &self.texts.spots))
            .child(text("About", "field-about", &self.texts.field_about))
            .when(!field.takes.is_file(), |f| {
                f.child(text("Usually", "field-standard", &self.texts.standard))
            })
            .when(field.role.is_list(), |f| {
                f.child(text("Most files", "field-most", &self.texts.most))
            })
            .when(has_limits, |f| {
                f.child(text(least, "field-min", &self.texts.min))
                    .child(text(longest, "field-max", &self.texts.max))
            })
            .when(field.takes == Takes::Choice, |f| {
                f.child(text("Options", "field-options", &self.texts.options))
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(
                        Checkbox::new("field-needed")
                            .label("Needed")
                            .small()
                            .checked(field.is_needed)
                            .on_click(cx.listener(|this, on: &bool, _, cx| {
                                let on = *on;
                                this.change_field(|f| f.is_needed = on, cx);
                            })),
                    )
                    .when(is_number, |r| {
                        r.child(
                            Checkbox::new("field-frames")
                                .label("The workflow counts frames, people give seconds")
                                .small()
                                .checked(field.in_frames)
                                .on_click(cx.listener(|this, on: &bool, _, cx| {
                                    let on = *on;
                                    this.change_field(|f| f.in_frames = on, cx);
                                })),
                        )
                    })
                    .child(div().flex_1())
                    .child(
                        Button::new("remove-field")
                            .ghost()
                            .xsmall()
                            .label("Remove")
                            .accessibility_label("Remove this input")
                            .on_click(cx.listener(|this, _, _, cx| this.remove_field(cx))),
                    ),
            )
    }
}

impl Render for ComfyForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let state = match &self.state {
            Check::None => None,
            Check::Running(_) => Some(note(theme::MUTED, "Looking for ComfyUI...")),
            Check::Done(Ok(version)) if version.is_empty() => {
                Some(note(theme::AUDIO, "ComfyUI answers"))
            }
            Check::Done(Ok(version)) => {
                Some(note(theme::AUDIO, format!("ComfyUI {version} answers")))
            }
            Check::Done(Err(e)) => Some(note(theme::PLAYHEAD, e.clone())),
        };
        let is_checking = matches!(self.state, Check::Running(_));
        let editor = match self.shown.clone() {
            Some(workflow) => self.editor(&workflow, cx),
            None => div()
                .flex_1()
                .child(caption(
                    "Workflows make videos, pictures, music and speech. In ComfyUI, export one with Export (API), then add the file here.",
                ))
                .into_any_element(),
        };
        let list = self.list(cx);
        dialog("ComfyUI", px(820.0), |panel| {
            panel
                .child(row(
                    "Address",
                    div()
                        .child(
                            div().flex_1().child(
                                Input::new(&self.address)
                                    .id("comfy-address")
                                    .aria_label("Address")
                                    .small(),
                            ),
                        )
                        .child(
                            Button::new("check-comfy")
                                .outline()
                                .small()
                                .label("Check")
                                .tooltip("Looks whether ComfyUI answers there")
                                .disabled(is_checking)
                                .on_click(cx.listener(|this, _, _, cx| this.check(cx))),
                        ),
                ))
                .children(state)
                .child(div().flex().gap_4().child(list).child(editor))
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(
                            Button::new("cancel-comfy")
                                .ghost()
                                .small()
                                .label("Cancel")
                                .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
                        )
                        .child(
                            Button::new("save-comfy")
                                .primary()
                                .small()
                                .label("Save")
                                .on_click(cx.listener(|this, _, _, cx| this.save(cx))),
                        ),
                )
        })
    }
}

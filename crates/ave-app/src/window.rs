//! The main window: projects and media, the preview, and the timeline.

use std::path::PathBuf;
use std::sync::Arc;

use ave_ai::Keys;
use ave_capture::Equipment;
use ave_core::model::Id;
use ave_store::MediaItem;
use ave_tools::{AUDIOGRAM, Service, Where};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::menu::{ContextMenuExt, DropdownMenu, PopupMenuItem};
use gpui_kit::component::{
    Disableable, IconName, Selectable, Sizable, TitleBar, resizable_panel, v_resizable,
};
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Bounds, Context, DragMoveEvent, Entity, ExternalPaths, FocusHandle, Focusable, FontWeight,
    Modifiers, MouseButton, MouseMoveEvent, PathPromptOptions, Pixels, PlatformInput, PromptButton,
    PromptLevel, SharedString, StyleRefinement, Subscription, Window, canvas, div, point, px, rgb,
    size,
};

use crate::ai::{Ai, ai_bar};
use crate::ai_form::{self, AiForm, ScriptForm};
use crate::ai_settings::{self, AiSettings};
use crate::aim::Aim;
use crate::brander::Brander;
use crate::chat_panel::{self, ChatPanel};
use crate::chats::Chats;
use crate::comfy_settings::{self, ComfyForm};
use crate::connections::Connections;
use crate::export_form::{Closed, ExportForm, export_bar};
use crate::exporter::Exporter;
use crate::finder::Finder;
use crate::graphic_form::{self, GraphicForm};
use crate::graphic_library::{self, GraphicLibrary};
use crate::guide_form::{self, GuideForm};
use crate::handles::Handles;
use crate::inspector::{self, Inspector};
use crate::layout::{clock, fit_inside};
use crate::listener::Listener;
use crate::main_queue;
use crate::make_form::{self, MakeForm};
use crate::maker::Maker;
use crate::mcp_settings::{self, McpSettings};
use crate::media_form::{self, MediaForm};
use crate::media_panel::{self, MediaPanel};
use crate::menus::{self, Hands};
use crate::painting_form::{self, PaintingForm};
use crate::project_form::{self, ProjectForm};
use crate::project_list::{self, Others, ProjectList};
use crate::record_form::{self, RecordForm};
use crate::region::RegionBox;
use crate::scene_panel::{self, ScenePanel};
use crate::service_settings::{self, Purpose, ServiceForm};
use crate::session::{Place, Session};
use crate::setup_form::{self, SetupForm};
use crate::silence_form::{self, SilenceForm};
use crate::starters::Starter;
use crate::theme;
use crate::timeline::{self, TimelinePanel};
use crate::tracking_form::{self, TrackingForm};
use crate::transcript_panel::{self, TranscriptPanel};
use crate::updates::Updates;
use crate::viewer::Viewer;
use crate::web_form::{self, WebForm};
use crate::welcome::{self, WELCOMED, Welcome};
use crate::works::{Works, works_bar};
use crate::zoomer::Zoomer;
use crate::{
    AddMarker, Cancel, CheckSetup, Copy, Cut, Delete, Duplicate, Export, Generate, GoToEnd,
    GoToStart, Import, JoinClips, KeepFrame, NewProject, NextFrame, NextMarker, Paste,
    PreviousFrame, PreviousMarker, Quit, RecordSound, RecordVideo, Redo, SaveFrame, SearchProjects,
    SelectAll, ShowAiSettings, ShowComfySettings, ShowListeningSettings, ShowMcpSettings,
    ShowPaintingSettings, ShowSearchSettings, ShowStyleGuides, ShowTrackingSettings,
    ShowWebSettings, ShowWelcome, Split, ToggleChat, TogglePlay, ToggleScenes, ToggleSnapping,
    ToggleTranscript, Undo, WriteGraphic, ZoomToFit,
};

const SIDEBAR: Pixels = px(240.0);
const INSPECTOR: Pixels = px(270.0);
const CHAT: Pixels = px(340.0);
/// The transcript or the scenes.
const FINDING: Pixels = px(300.0);
/// What the preview keeps, or the chat and the transcript take the place of the
/// settings.
const PREVIEW: Pixels = px(530.0);
/// What it keeps at least, or the chat and the transcript cannot both be open.
const SMALL_PREVIEW: Pixels = px(320.0);
/// Whether they were open the last time.
const CHAT_OPEN: &str = "chat-open";
const TRANSCRIPT_OPEN: &str = "transcript-open";
const SCENES_OPEN: &str = "scenes-open";

/// What helps to find a moment. There is room for one at a time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Finding {
    Transcript,
    Scenes,
}

pub struct MainWindow {
    updates: Entity<Updates>,
    session: Entity<Session>,
    pub timeline: Entity<TimelinePanel>,
    pub inspector: Entity<Inspector>,
    graphic_form: Entity<GraphicForm>,
    pub region: Entity<RegionBox>,
    pub zoomer: Entity<Zoomer>,
    pub works: Entity<Works>,
    pub aim: Entity<Aim>,
    pub handles: Entity<Handles>,
    pub exporter: Entity<Exporter>,
    pub ai: Entity<Ai>,
    pub brander: Entity<Brander>,
    pub maker: Entity<Maker>,
    pub connections: Entity<Connections>,
    pub chat: Entity<ChatPanel>,
    shows_chat: bool,
    pub listener: Entity<Listener>,
    pub transcript: Entity<TranscriptPanel>,
    pub viewer: Entity<Viewer>,
    pub scenes: Entity<ScenePanel>,
    finding: Option<Finding>,
    pub finder: Entity<Finder>,
    media: Entity<MediaPanel>,
    pub projects: Entity<ProjectList>,
    project: Option<(Entity<ProjectForm>, Subscription)>,
    export: Option<(Entity<ExportForm>, Subscription)>,
    graphics: Option<(Entity<GraphicLibrary>, Subscription)>,
    describe: Option<(Entity<AiForm>, Subscription)>,
    script: Option<(Entity<ScriptForm>, Subscription)>,
    /// Can be in front of the form to describe a graphic.
    ai_settings: Option<(Entity<AiSettings>, Subscription)>,
    mcp: Option<(Entity<McpSettings>, Subscription)>,
    /// Can be in front of the form to make something.
    comfy: Option<(Entity<ComfyForm>, Subscription)>,
    make: Option<(Entity<MakeForm>, Subscription)>,
    service: Option<(Entity<ServiceForm>, Subscription)>,
    web: Option<(Entity<WebForm>, Subscription)>,
    painting: Option<(Entity<PaintingForm>, Subscription)>,
    tracking: Option<(Entity<TrackingForm>, Subscription)>,
    silence: Option<(Entity<SilenceForm>, Subscription)>,
    about: Option<(Entity<MediaForm>, Subscription)>,
    record: Option<(Entity<RecordForm>, Subscription)>,
    guides: Option<(Entity<GuideForm>, Subscription)>,
    setup: Option<(Entity<SetupForm>, Subscription)>,
    welcome: Option<(Entity<Welcome>, Subscription)>,
    equipment: Arc<dyn Equipment>,
    focus: FocusHandle,
    _subscriptions: Vec<Subscription>,
}

/// Where the project's frame goes inside the preview, and its size in screen
/// pixels. It starts on a whole pixel, so the picture is not drawn blurred.
pub fn frame_place(
    bounds: Bounds<Pixels>,
    shape: (u32, u32),
    scale: f32,
) -> (Bounds<Pixels>, (u32, u32)) {
    let scale = f64::from(scale);
    let pixels = |length: Pixels| f64::from(length) * scale;
    let space = (pixels(bounds.size.width), pixels(bounds.size.height));
    let (left, top, width, height) = fit_inside(space, shape);
    let left = (pixels(bounds.left()) + left).round();
    let top = (pixels(bounds.top()) + top).round();
    let length = |pixels: f64| px((pixels / scale) as f32);
    let place = Bounds {
        origin: point(length(left), length(top)),
        size: size(length(width.into()), length(height.into())),
    };
    (place, (width, height))
}

impl MainWindow {
    pub fn new(
        session: Entity<Session>,
        keys: Arc<dyn Keys>,
        equipment: Arc<dyn Equipment>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let ai = cx.new(|cx| Ai::new(session.clone(), keys, cx));
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        let keys = ai.read(cx).keys.clone();
        let viewer = cx.new(|cx| Viewer::new(session.clone(), keys.clone(), cx));
        let works = cx.new(|_| Works::new(session.clone()));
        let timeline = cx.new(|cx| {
            TimelinePanel::new(
                session.clone(),
                works.clone(),
                viewer.clone(),
                focus.clone(),
                cx,
            )
        });
        let zoomer = cx.new(|cx| Zoomer::new(session.clone(), cx));
        let aim = cx.new(|cx| Aim::new(session.clone(), zoomer.clone(), cx));
        let inspector = {
            let (session, zoomer, focus) = (session.clone(), zoomer.clone(), focus.clone());
            let works = works.clone();
            cx.new(|cx| Inspector::new(session, zoomer, works, focus, window, cx))
        };
        let graphic_form = {
            let (session, ai) = (session.clone(), ai.clone());
            let (works, focus) = (works.clone(), focus.clone());
            cx.new(|cx| GraphicForm::new(session, ai, works, focus, window, cx))
        };
        let handles = cx.new(|cx| Handles::new(session.clone(), cx));
        let region = cx.new(|cx| RegionBox::new(session.clone(), cx));
        let exporter = cx.new(|_| Exporter::default());
        let maker = cx.new(|cx| Maker::new(session.clone(), keys.clone(), cx));
        let chats = {
            let (session, ai) = (session.clone(), ai.clone());
            let (exporter, maker) = (exporter.clone(), maker.clone());
            cx.new(|cx| Chats::new(session, ai, exporter, maker, cx))
        };
        let listener = cx.new(|cx| Listener::new(session.clone(), keys.clone(), cx));
        let finder = cx.new(|cx| Finder::new(session.clone(), keys.clone(), cx));
        let transcript = {
            let (session, listener) = (session.clone(), listener.clone());
            let finder = finder.clone();
            cx.new(|cx| TranscriptPanel::new(session, listener, finder, focus.clone(), window, cx))
        };
        let scenes = {
            let (session, viewer) = (session.clone(), viewer.clone());
            let (finder, focus) = (finder.clone(), focus.clone());
            let previews = timeline.read(cx).previews.clone();
            cx.new(|cx| ScenePanel::new(session, viewer, finder, previews, focus, window, cx))
        };
        let media = {
            let (session, maker, finder) = (session.clone(), maker.clone(), finder.clone());
            cx.new(|cx| MediaPanel::new(session, maker, finder, focus.clone(), window, cx))
        };
        let connections = cx.new(|cx| Connections::new(chats.clone(), ai.clone(), keys, cx));
        let chat = cx.new(|cx| ChatPanel::new(chats.clone(), ai.clone(), window, cx));
        let others = Others {
            chats: chats.clone(),
            ai: ai.clone(),
            exporter: exporter.clone(),
            maker: maker.clone(),
            listener: listener.clone(),
            viewer: viewer.clone(),
            zoomer: zoomer.clone(),
            works: works.clone(),
        };
        let brander = {
            let (session, ai, keys) = (session.clone(), ai.clone(), maker.read(cx).keys.clone());
            cx.new(|_| Brander::new(session, ai, keys))
        };
        let projects =
            cx.new(|cx| ProjectList::new(session.clone(), others, focus.clone(), window, cx));
        let shows_chat = session.update(cx, |s, _| s.setting(CHAT_OPEN).unwrap_or_default());
        let was_open = [
            (Finding::Transcript, TRANSCRIPT_OPEN),
            (Finding::Scenes, SCENES_OPEN),
        ]
        .into_iter()
        .find(|(_, name)| session.update(cx, |s, _| s.setting(name).unwrap_or_default()));
        // Leaving now must not leave half a file behind.
        let quitting = cx.on_app_quit(|this, cx| {
            this.maker.update(cx, |m, _| m.stop_all());
            this.listener.update(cx, Listener::stop);
            this.viewer.update(cx, Viewer::stop);
            this.zoomer.update(cx, |z, _| z.stop_all());
            this.works.update(cx, |w, _| w.stop_all());
            this.exporter.update(cx, |e, _| e.stop());
            if let Some((form, _)) = &this.record {
                form.update(cx, |form, _| form.give_up());
            }
            async {}
        });
        let this = cx.entity();
        window.on_window_should_close(cx, move |window, cx| {
            this.update(cx, |this, cx| this.may_leave(window, cx))
        });
        let mut this = Self {
            updates: cx.new(|_| Updates::default()),
            _subscriptions: vec![
                cx.observe(&session, |_, _, cx| cx.notify()),
                cx.observe(&exporter, |_, _, cx| cx.notify()),
                cx.observe(&ai, |_, _, cx| cx.notify()),
                cx.observe(&maker, |_, _, cx| cx.notify()),
                cx.observe(&zoomer, |_, _, cx| cx.notify()),
                cx.observe(&works, |_, _, cx| cx.notify()),
                cx.subscribe_in(&timeline, window, |this, _, event, window, cx| {
                    let timeline::Event::Silence(place) = event;
                    this.show_silence(place.clone(), window, cx);
                }),
                cx.subscribe_in(&inspector, window, |this, _, event, window, cx| {
                    let inspector::Event::Silence(place) = event;
                    this.show_silence(place.clone(), window, cx);
                }),
                cx.subscribe_in(
                    &transcript,
                    window,
                    |this, _, event, window, cx| match event {
                        transcript_panel::Event::Closed => {
                            this.toggle_finding(Finding::Transcript, window, cx);
                        }
                        transcript_panel::Event::Settings => {
                            let purpose = Purpose::Listening(this.listener.clone());
                            this.show_service(purpose, window, cx);
                        }
                        transcript_panel::Event::SearchSettings => {
                            this.show_service(Purpose::Meaning(this.finder.clone()), window, cx);
                        }
                    },
                ),
                cx.subscribe_in(&scenes, window, |this, _, event, window, cx| match event {
                    scene_panel::Event::Closed => this.toggle_finding(Finding::Scenes, window, cx),
                    scene_panel::Event::Settings => this.show_ai_settings(window, cx),
                    scene_panel::Event::SearchSettings => {
                        this.show_service(Purpose::Meaning(this.finder.clone()), window, cx);
                    }
                }),
                cx.subscribe_in(&media, window, |this, _, event, window, cx| match event {
                    media_panel::Event::Make(again) => {
                        this.show_make(again.as_deref().cloned(), window, cx);
                    }
                    media_panel::Event::Import => this.choose_files(cx),
                    media_panel::Event::Transcript(file) => {
                        this.transcript.update(cx, |t, cx| t.show_file(file, cx));
                        if this.finding != Some(Finding::Transcript) {
                            this.toggle_finding(Finding::Transcript, window, cx);
                        }
                    }
                    media_panel::Event::Scenes(file) => {
                        this.scenes.update(cx, |s, cx| s.show_file(file, cx));
                        if this.finding != Some(Finding::Scenes) {
                            this.toggle_finding(Finding::Scenes, window, cx);
                        }
                    }
                    media_panel::Event::About(item) => this.show_about(item, window, cx),
                    media_panel::Event::Settings => {
                        this.show_service(Purpose::Meaning(this.finder.clone()), window, cx);
                    }
                }),
                cx.subscribe_in(&chat, window, |this, _, event, window, cx| match event {
                    chat_panel::Event::Closed => this.toggle_chat(window, cx),
                    chat_panel::Event::Settings => this.show_ai_settings(window, cx),
                    chat_panel::Event::Guides => this.show_guides(window, cx),
                }),
                cx.subscribe_in(
                    &projects,
                    window,
                    |this, _, event, window, cx| match event {
                        project_list::Event::New(folder) => {
                            this.show_new_project(folder.clone(), window, cx);
                        }
                        project_list::Event::Settings => this.show_project_settings(window, cx),
                    },
                ),
                cx.subscribe_in(&graphic_form, window, |this, _, event, window, cx| {
                    let graphic_form::Event::Script(id) = event;
                    this.show_script(id, window, cx);
                }),
                quitting,
            ],
            session,
            timeline,
            inspector,
            graphic_form,
            region,
            zoomer,
            works,
            aim,
            handles,
            exporter,
            ai,
            brander,
            maker,
            connections,
            chat,
            shows_chat,
            listener,
            transcript,
            viewer,
            scenes,
            finding: was_open.map(|(finding, _)| finding),
            finder,
            media,
            projects,
            project: None,
            export: None,
            graphics: None,
            describe: None,
            script: None,
            ai_settings: None,
            mcp: None,
            comfy: None,
            make: None,
            service: None,
            web: None,
            painting: None,
            tracking: None,
            silence: None,
            about: None,
            record: None,
            guides: None,
            setup: None,
            welcome: None,
            equipment,
            focus,
        };
        let was_here: bool = this
            .session
            .update(cx, |s, _| s.setting(WELCOMED).unwrap_or_default());
        if !was_here && this.ai.read(cx).settings.is_untouched() {
            this.show_welcome(window, cx);
        }
        this
    }

    /// Shows in the title bar when the website at `feed` has a newer version.
    pub fn look_for_updates(&self, feed: String, window: &Window, cx: &mut Context<Self>) {
        self.updates.update(cx, |u, cx| u.look(feed, window, cx));
    }

    fn show_welcome(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let ai = self.ai.clone();
        self.focus.focus(window, cx);
        let form = cx.new(|cx| Welcome::new(ai, window, cx));
        let done = cx.subscribe_in(&form, window, |this, _, event, window, cx| match event {
            welcome::Event::Closed => {
                this.close_forms(window, cx);
                this.session.update(cx, |s, cx| {
                    if s.projects.is_empty() {
                        s.create_project("My first project", None, (1920, 1080), 30.0, cx);
                    }
                });
            }
            welcome::Event::Start(starter) => this.start_with(starter, window, cx),
        });
        self.welcome = Some((form, done));
        cx.notify();
    }

    /// Makes a first project, in which the AI shows people around.
    fn start_with(&mut self, starter: &Starter, window: &mut Window, cx: &mut Context<Self>) {
        self.close_forms(window, cx);
        let is_made = self.session.update(cx, |s, cx| {
            s.create_project(starter.project, None, starter.size, 30.0, cx)
        });
        if !is_made {
            return;
        }
        if !self.shows_chat {
            self.toggle_chat(window, cx);
        }
        self.chat
            .update(cx, |chat, cx| chat.say(starter.request, cx));
    }

    #[cfg(test)]
    pub fn setup_form(&self) -> Option<Entity<SetupForm>> {
        self.setup.as_ref().map(|(form, _)| form.clone())
    }

    fn show_setup(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let (session, ai) = (self.session.clone(), self.ai.clone());
        let form = cx.new(|cx| SetupForm::new(session, ai, window, cx));
        let done = cx.subscribe_in(&form, window, |this, _, event, window, cx| {
            this.close_forms(window, cx);
            let setup_form::Event::Settings(service) = event else {
                return;
            };
            match service {
                Service::Ai => this.show_ai_settings(window, cx),
                Service::Comfy => this.show_comfy(window, cx),
                Service::Painting => this.show_painting(window, cx),
                Service::Web => this.show_web(window, cx),
                Service::Tracking => this.show_tracking(window, cx),
                Service::Listening => {
                    this.show_service(Purpose::Listening(this.listener.clone()), window, cx);
                }
                Service::Meaning => {
                    this.show_service(Purpose::Meaning(this.finder.clone()), window, cx);
                }
            }
        });
        self.setup = Some((form, done));
        self.focus.focus(window, cx);
        cx.notify();
    }

    /// Whether the window can close. If that would end an export or something
    /// being generated, this asks first and quits later if the answer is yes.
    fn may_leave(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let exports = self.exporter.read(cx).running().is_some();
        let (title, text, stay) = if exports {
            let text = "If you quit now, the video will not be finished.";
            ("An export is still running", text, "Keep exporting")
        } else if self.maker.read(cx).is_working() {
            let text = "If you quit now, it will be lost.";
            ("ComfyUI is still making something", text, "Keep going")
        } else if self.listener.read(cx).is_working() {
            let text = "If you quit now, the file it is at has to be done again.";
            ("A transcript is still being made", text, "Keep going")
        } else if self.viewer.read(cx).is_working() {
            let text =
                "What was found so far is kept. If you quit now, the rest can be done later.";
            ("Scenes are still being found", text, "Keep going")
        } else if self.zoomer.read(cx).is_working() {
            let text = "If you quit now, it has to be started again.";
            ("A zoom is still being worked on", text, "Keep going")
        } else if self.works.read(cx).is_working() {
            let text = "If you quit now, it has to be started again.";
            ("A new file is still being made", text, "Keep going")
        } else if self.has_recording(cx) {
            let text = "If you quit now, it will be deleted.";
            ("The recording is not on the timeline yet", text, "Keep it")
        } else {
            return true;
        };
        let answer = window.prompt(
            PromptLevel::Warning,
            title,
            Some(text),
            &[
                PromptButton::ok("Stop and quit"),
                PromptButton::cancel(stay),
            ],
            cx,
        );
        cx.spawn(async move |_, cx| {
            if answer.await == Ok(0) {
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        false
    }

    fn show_export(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ready = self.can_export(cx) && self.exporter.read(cx).running().is_none();
        if !ready || self.has_form() {
            return;
        }
        let (session, exporter) = (self.session.clone(), self.exporter.clone());
        let form = cx.new(|cx| ExportForm::new(session, exporter, window, cx));
        let closed = cx.subscribe_in(&form, window, |this, _, _: &Closed, window, cx| {
            this.close_forms(window, cx);
        });
        self.export = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn has_form(&self) -> bool {
        self.project.is_some()
            || self.export.is_some()
            || self.graphics.is_some()
            || self.describe.is_some()
            || self.script.is_some()
            || self.ai_settings.is_some()
            || self.mcp.is_some()
            || self.comfy.is_some()
            || self.make.is_some()
            || self.service.is_some()
            || self.web.is_some()
            || self.painting.is_some()
            || self.tracking.is_some()
            || self.silence.is_some()
            || self.about.is_some()
            || self.record.is_some()
            || self.guides.is_some()
            || self.setup.is_some()
            || self.welcome.is_some()
    }

    /// Whether there is a recording that is not in the library.
    fn has_recording(&self, cx: &App) -> bool {
        let form = self.record.as_ref();
        form.is_some_and(|(form, _)| form.read(cx).is_busy())
    }

    #[cfg(test)]
    pub fn record_form(&self) -> Option<Entity<RecordForm>> {
        self.record.as_ref().map(|(form, _)| form.clone())
    }

    fn show_record(&mut self, only_sound: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() || self.session.read(cx).open.is_none() {
            return;
        }
        let (session, equipment) = (self.session.clone(), self.equipment.clone());
        let form = cx.new(|cx| RecordForm::new(session, equipment, only_sound, cx));
        let closed = |this: &mut Self,
                      _: &Entity<RecordForm>,
                      _: &record_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.record = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn show_service(&mut self, purpose: Purpose, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let ai = self.ai.clone();
        let form = cx.new(|cx| ServiceForm::new(purpose, ai, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<ServiceForm>,
                      _: &service_settings::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.service = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub fn web_form(&self) -> Option<Entity<WebForm>> {
        self.web.as_ref().map(|(form, _)| form.clone())
    }

    fn show_web(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let (session, keys) = (self.session.clone(), self.ai.read(cx).keys.clone());
        let form = cx.new(|cx| WebForm::new(session, keys, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<WebForm>,
                      _: &web_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.web = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn show_painting(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let (session, keys) = (self.session.clone(), self.ai.read(cx).keys.clone());
        let form = cx.new(|cx| PaintingForm::new(session, keys, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<PaintingForm>,
                      _: &painting_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.painting = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub fn tracking_form(&self) -> Option<Entity<TrackingForm>> {
        self.tracking.as_ref().map(|(form, _)| form.clone())
    }

    fn show_tracking(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let session = self.session.clone();
        let form = cx.new(|cx| TrackingForm::new(session, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<TrackingForm>,
                      _: &tracking_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.tracking = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub fn silence_form(&self) -> Option<Entity<SilenceForm>> {
        self.silence.as_ref().map(|(form, _)| form.clone())
    }

    fn show_silence(&mut self, place: Where, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() || self.session.read(cx).open.is_none() {
            return;
        }
        let session = self.session.clone();
        self.focus.focus(window, cx);
        let form = cx.new(|cx| SilenceForm::new(session, place, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<SilenceForm>,
                      _: &silence_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.silence = Some((form, closed));
        cx.notify();
    }

    fn show_about(&mut self, item: &MediaItem, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() || self.session.read(cx).open.is_none() {
            return;
        }
        let session = self.session.clone();
        let Some(item) = session.update(cx, |s, _| s.item_now(&item.id)) else {
            return;
        };
        self.focus.focus(window, cx);
        let form = cx.new(|cx| MediaForm::new(session, &item, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<MediaForm>,
                      _: &media_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.about = Some((form, closed));
        cx.notify();
    }

    #[cfg(test)]
    pub fn guide_form(&self) -> Option<Entity<GuideForm>> {
        self.guides.as_ref().map(|(form, _)| form.clone())
    }

    fn show_guides(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let (session, brander) = (self.session.clone(), self.brander.clone());
        self.focus.focus(window, cx);
        let form = cx.new(|cx| GuideForm::new(session, brander, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<GuideForm>,
                      _: &guide_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.guides = Some((form, closed));
        cx.notify();
    }

    /// Shows the form to describe a graphic for the AI.
    fn show_describe(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() || self.session.read(cx).open.is_none() {
            return;
        }
        let (session, ai) = (self.session.clone(), self.ai.clone());
        let form = cx.new(|cx| AiForm::new(session, ai, window, cx));
        let done = cx.subscribe_in(&form, window, |this, _, event, window, cx| match event {
            ai_form::Event::Closed => this.close_forms(window, cx),
            ai_form::Event::Settings => this.show_ai_settings(window, cx),
        });
        self.describe = Some((form, done));
        cx.notify();
    }

    fn show_script(&mut self, graphic: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let form = ScriptForm::new(self.session.clone(), graphic, window, cx);
        let Some(form) = form else { return };
        let closed = cx.subscribe_in(&form, window, |this, _, _: &ai_form::Closed, window, cx| {
            this.close_forms(window, cx);
        });
        self.script = Some((form, closed));
        cx.notify();
    }

    fn show_ai_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.ai_settings.is_some() || (self.has_form() && self.describe.is_none()) {
            return;
        }
        let ai = self.ai.clone();
        let form = cx.new(|cx| AiSettings::new(ai, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<AiSettings>,
                      _: &ai_settings::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.ai_settings = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    #[cfg(test)]
    pub fn comfy_form(&self) -> Option<Entity<ComfyForm>> {
        self.comfy.as_ref().map(|(form, _)| form.clone())
    }

    #[cfg(test)]
    pub fn mcp_form(&self) -> Option<Entity<McpSettings>> {
        self.mcp.as_ref().map(|(form, _)| form.clone())
    }

    fn show_mcp(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let (connections, maker) = (self.connections.clone(), self.maker.clone());
        let form = cx.new(|cx| McpSettings::new(connections, maker, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<McpSettings>,
                      _: &mcp_settings::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.mcp = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    /// Shows the form to make something, or to make an item again.
    fn show_make(&mut self, again: Option<MediaItem>, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let Some(project) = open.map(|o| o.id.clone()).filter(|_| !self.has_form()) else {
            return;
        };
        let (session, maker) = (self.session.clone(), self.maker.clone());
        let again = again.and_then(|item| session.update(cx, |s, _| s.item_now(&item.id)));
        let form = cx.new(|cx| MakeForm::new(session, maker, project, again, window, cx));
        let done = cx.subscribe_in(&form, window, |this, _, event, window, cx| match event {
            make_form::Event::Closed => this.close_forms(window, cx),
            make_form::Event::Settings => this.show_comfy(window, cx),
        });
        self.make = Some((form, done));
        cx.notify();
    }

    fn show_comfy(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.comfy.is_some() || (self.has_form() && self.make.is_none()) {
            return;
        }
        let (maker, ai) = (self.maker.clone(), self.ai.clone());
        let form = cx.new(|cx| ComfyForm::new(maker, ai, window, cx));
        let closed = |this: &mut Self,
                      _: &Entity<ComfyForm>,
                      _: &comfy_settings::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.comfy = Some((form, closed));
        self.focus.focus(window, cx);
        cx.notify();
    }

    pub fn show_graphics(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        let library = cx.new(|cx| GraphicLibrary::new(&self.session, cx));
        let done = cx.subscribe_in(&library, window, |this, _, event, window, cx| {
            this.session.update(cx, |s, cx| match event {
                graphic_library::Event::Chosen(graphic) if graphic.id == AUDIOGRAM => {
                    let end = s.open.as_ref().map_or(0.0, |o| o.timeline.duration());
                    let works = this.works.clone();
                    cx.defer(move |cx| {
                        works.update(cx, |w, cx| w.add_audiogram(None, (0.0, end), cx));
                    });
                }
                graphic_library::Event::Chosen(graphic) => {
                    s.add_graphic(graphic, Default::default(), cx);
                }
                graphic_library::Event::Brand(saved) => s.add_brand_graphic(saved, cx),
                graphic_library::Event::Closed => {}
            });
            this.close_forms(window, cx);
        });
        self.graphics = Some((library, done));
        self.focus.focus(window, cx);
        cx.notify();
    }

    /// Adds a graphic: the two used most, or any from the library.
    fn add_button(&self, has_project: bool, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity();
        Button::new("add")
            .ghost()
            .small()
            .icon(IconName::Plus)
            .label("Add")
            .tooltip("Add text, graphics or a recording at the playhead")
            .disabled(!has_project)
            .dropdown_menu(move |menu, _, _| {
                let add = |name: &'static str, id: &'static str| {
                    let this = this.clone();
                    PopupMenuItem::new(name).on_click(move |_, _, cx| {
                        let graphic = ave_graphics::find(id).expect("it is in the library");
                        this.update(cx, |this, cx| {
                            this.session.update(cx, |s, cx| {
                                s.add_graphic(graphic, Default::default(), cx);
                            });
                        });
                    })
                };
                let library = this.clone();
                let write = this.clone();
                let record = |name: &'static str, only_sound: bool| {
                    let this = this.clone();
                    PopupMenuItem::new(name).on_click(move |_, window, cx| {
                        this.update(cx, |this, cx| this.show_record(only_sound, window, cx));
                    })
                };
                menu.item(add("Text", "text.basic"))
                    .item(add("Shape", "shape.rect"))
                    .separator()
                    .item(
                        PopupMenuItem::new("Write with AI...").on_click(move |_, window, cx| {
                            write.update(cx, |this, cx| this.show_describe(window, cx));
                        }),
                    )
                    .item(
                        PopupMenuItem::new("From library...").on_click(move |_, window, cx| {
                            library.update(cx, |this, cx| this.show_graphics(window, cx));
                        }),
                    )
                    .separator()
                    .item(record("Record video...", false))
                    .item(record("Record sound...", true))
            })
    }

    fn can_export(&self, cx: &App) -> bool {
        let open = self.session.read(cx).open.as_ref();
        open.is_some_and(|o| o.timeline.duration() > 0.0)
    }

    fn show_new_project(
        &mut self,
        folder: Option<Id>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.has_recording(cx) {
            return;
        }
        // There can be two, one in front of the other.
        self.close_forms(window, cx);
        self.close_forms(window, cx);
        let session = self.session.clone();
        let form = cx.new(|cx| ProjectForm::new(session, folder, window, cx));
        self.show_project_form(form, window, cx);
    }

    fn show_project_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_form() {
            return;
        }
        if let Some(form) = ProjectForm::of_open(self.session.clone(), window, cx) {
            self.show_project_form(form, window, cx);
        }
    }

    fn show_project_form(
        &mut self,
        form: Entity<ProjectForm>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let closed = |this: &mut Self,
                      _: &Entity<ProjectForm>,
                      _: &project_form::Closed,
                      window: &mut Window,
                      cx: &mut Context<Self>| this.close_forms(window, cx);
        let closed = cx.subscribe_in(&form, window, closed);
        self.project = Some((form, closed));
        cx.notify();
    }

    /// Closes the form in front.
    fn close_forms(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        cx.notify();
        if self.ai_settings.take().is_some()
            && let Some((form, _)) = &self.describe
        {
            form.update(cx, |form, cx| form.focus(window, cx));
            return;
        }
        if self.comfy.take().is_some()
            && let Some((form, _)) = &self.make
        {
            // The workflows may be others now.
            form.update(cx, |form, cx| form.refresh(window, cx));
            cx.notify();
            return;
        }
        self.project = None;
        self.export = None;
        self.graphics = None;
        self.describe = None;
        self.script = None;
        self.mcp = None;
        self.make = None;
        self.service = None;
        self.web = None;
        self.painting = None;
        self.tracking = None;
        self.silence = None;
        self.about = None;
        self.record = None;
        self.guides = None;
        self.setup = None;
        if self.welcome.take().is_some() {
            self.session
                .update(cx, |s, _| s.set_setting(WELCOMED, &true));
        }
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn has_room_for_both(window: &Window) -> bool {
        let others = SIDEBAR + CHAT + FINDING;
        window.viewport_size().width - others >= SMALL_PREVIEW
    }

    fn set_open(&mut self, chat: bool, finding: Option<Finding>, cx: &mut Context<Self>) {
        (self.shows_chat, self.finding) = (chat, finding);
        self.session.update(cx, |s, _| {
            s.set_setting(CHAT_OPEN, &chat);
            s.set_setting(TRANSCRIPT_OPEN, &(finding == Some(Finding::Transcript)));
            s.set_setting(SCENES_OPEN, &(finding == Some(Finding::Scenes)));
        });
        cx.notify();
    }

    /// Opens or closes what is said or seen in the project.
    fn toggle_finding(&mut self, which: Finding, window: &mut Window, cx: &mut Context<Self>) {
        let finding = Some(which).filter(|f| self.finding != Some(*f));
        let chat = self.shows_chat && (finding.is_none() || Self::has_room_for_both(window));
        self.set_open(chat, finding, cx);
        self.focus.focus(window, cx);
    }

    /// Opens or closes the chat with the AI.
    fn toggle_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let is_open = !self.shows_chat;
        let has_room = !is_open || Self::has_room_for_both(window);
        self.set_open(is_open, self.finding.filter(|_| has_room), cx);
        if is_open && self.session.read(cx).open.is_some() {
            self.chat.update(cx, |chat, cx| chat.focus(window, cx));
        } else {
            self.focus.focus(window, cx);
        }
        cx.notify();
    }

    /// Joins what is selected, or says why not.
    fn join_clips(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let ids = open.selected.clone();
        if let Some(problem) = menus::cannot_join(open, &ids) {
            self.session.update(cx, |s, cx| {
                s.problem = Some(problem.to_string());
                cx.notify();
            });
        } else if !self.works.read(cx).has(&ids) {
            self.works.update(cx, |w, cx| w.join(ids, cx));
        }
    }

    fn toggle_snapping(&mut self, cx: &mut Context<Self>) {
        self.timeline.update(cx, |t, _| t.snapping = !t.snapping);
        cx.notify();
    }

    fn choose_files(&mut self, cx: &mut Context<Self>) {
        let chosen = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Import".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = chosen.await {
                let _ = this.update(cx, |this, cx| this.import(paths, Place::Media, cx));
            }
        })
        .detach();
    }

    fn import(&mut self, paths: Vec<PathBuf>, place: Place, cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| s.import(paths, place, cx));
    }

    fn title_bar(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let session = self.session.read(cx);
        let open = session.open.as_ref();
        let name = match open {
            Some(open) => Button::new("project-settings")
                .ghost()
                .small()
                .label(open.name.clone())
                .tooltip("Project settings")
                .accessibility_label(format!("Settings of {}", open.name))
                .on_click(cx.listener(|this, _, window, cx| {
                    this.show_project_settings(window, cx);
                }))
                .into_any_element(),
            None => div()
                .font_weight(FontWeight::MEDIUM)
                .child("AI Video Editor")
                .into_any_element(),
        };
        let (undo, redo) = open.map_or((None, None), |o| (o.undo.clone(), o.redo.clone()));
        let tip = |verb: &str, step: &Option<String>| match step {
            Some(step) => format!("{verb}: {step}"),
            None => format!("Nothing to {}", verb.to_lowercase()),
        };
        let this = cx.entity();
        let open_form = move |window: &mut Window, cx: &mut App| {
            this.update(cx, |this, cx| this.show_export(window, cx));
        };
        TitleBar::new().child(
            div()
                .flex()
                .items_center()
                .w_full()
                .gap_1()
                .child(div().min_w_0().child(name))
                .child(div().flex_1())
                .child(
                    Button::new("undo")
                        .ghost()
                        .small()
                        .icon(IconName::Undo)
                        .tooltip(tip("Undo", &undo))
                        .accessibility_label("Undo")
                        .disabled(undo.is_none())
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.session.update(cx, Session::undo);
                        })),
                )
                .child(
                    Button::new("redo")
                        .ghost()
                        .small()
                        .icon(IconName::Redo)
                        .tooltip(tip("Redo", &redo))
                        .accessibility_label("Redo")
                        .disabled(redo.is_none())
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.session.update(cx, Session::redo);
                        })),
                )
                .child(div().w_1())
                .child(self.updates.clone())
                .children(works_bar(&self.works, cx))
                .children(ai_bar(&self.ai, cx))
                .child(export_bar(
                    &self.exporter,
                    self.can_export(cx),
                    open_form,
                    cx,
                ))
                .child(
                    Button::new("transcript-button")
                        .small()
                        .map(|b| match self.finding == Some(Finding::Transcript) {
                            true => b.secondary().selected(true),
                            false => b.ghost(),
                        })
                        .label("Transcript")
                        .tooltip("What is said, and captions (Command T)")
                        .disabled(open.is_none())
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_finding(Finding::Transcript, window, cx);
                        })),
                )
                .child(
                    Button::new("scenes-button")
                        .small()
                        .map(|b| match self.finding == Some(Finding::Scenes) {
                            true => b.secondary().selected(true),
                            false => b.ghost(),
                        })
                        .label("Scenes")
                        .tooltip("What is seen, from cut to cut (Shift Command T)")
                        .disabled(open.is_none())
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_finding(Finding::Scenes, window, cx);
                        })),
                )
                .child(
                    Button::new("chat")
                        .small()
                        .map(|b| match self.shows_chat {
                            true => b.secondary().selected(true),
                            false => b.ghost(),
                        })
                        .label("AI chat")
                        .tooltip("Ask the AI to edit (Command L)")
                        .disabled(open.is_none())
                        .on_click(cx.listener(|this, _, window, cx| this.toggle_chat(window, cx))),
                )
                .child(div().w_2()),
        )
    }

    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let session = self.session.read(cx);
        let importing = session.importing;
        let has_project = session.open.is_some();
        let media = self.media.clone();
        div()
            .flex_none()
            .w(SIDEBAR)
            .h_full()
            .flex()
            .flex_col()
            .bg(rgb(theme::PANEL))
            .border_r_1()
            .border_color(rgb(theme::LINE))
            .child(match has_project {
                false => div().flex_1().min_h_0().child(self.projects.clone()),
                true => div().flex_1().min_h_0().child(
                    v_resizable("sidebar")
                        .child(
                            resizable_panel()
                                .size(px(280.0))
                                .size_range(px(120.0)..px(2000.0))
                                .child(self.projects.clone()),
                        )
                        .child(
                            resizable_panel()
                                .size_range(px(120.0)..px(2000.0))
                                .child(media),
                        ),
                ),
            })
            .when(importing > 0, |side| {
                side.child(
                    div()
                        .px_3()
                        .py_2()
                        .text_xs()
                        .text_color(rgb(theme::MUTED))
                        .child(match importing {
                            1 => "Importing 1 file...".to_string(),
                            n => format!("Importing {n} files..."),
                        }),
                )
            })
    }

    /// Whether a click in the preview points at something.
    fn is_picking(&self, cx: &App) -> bool {
        self.zoomer.read(cx).picking().is_some()
    }

    fn preview(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let session = self.session.read(cx);
        // With room for the handles of something that fills the frame.
        let area = div().flex_1().min_h_0().bg(rgb(theme::CANVAS)).p_2();
        let Some(open) = &session.open else {
            let text = if session.projects.is_empty() {
                "Create a project to start"
            } else {
                "Open a project on the left"
            };
            return area
                .flex()
                .items_center()
                .justify_center()
                .text_color(rgb(theme::FAINT))
                .child(text);
        };
        let shape = (open.timeline.width, open.timeline.height);
        let session = self.session.clone();
        let picture = canvas(
            move |bounds: Bounds<Pixels>, window, cx| {
                let (place, size) = frame_place(bounds, shape, window.scale_factor());
                let open = session.read(cx).open.as_ref();
                let frame = open.and_then(|open| {
                    open.player.set_size(size);
                    open.player.frame()
                });
                (place, frame)
            },
            |_, (place, frame), window, _| {
                window.paint_quad(gpui_kit::fill(place, gpui_kit::black()));
                if let Some(frame) = frame {
                    window.paint_surface(place, frame.buffer().clone());
                }
            },
        );
        area.child(
            div()
                .relative()
                .size_full()
                .child(picture.size_full())
                .child(self.handles.clone())
                .when(!self.is_picking(cx), |p| p.child(self.region.clone()))
                .child(self.aim.clone())
                .context_menu({
                    let hands = Hands {
                        session: self.session.clone(),
                        works: self.works.clone(),
                    };
                    let handles = self.handles.clone();
                    move |menu, window, cx| {
                        let here = handles.read(cx).here(window.mouse_position(), cx);
                        menus::for_preview(&hands, menu, here, cx)
                    }
                }),
        )
    }

    fn controls(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let session = self.session.read(cx);
        let open = session.open.as_ref();
        let has_project = open.is_some();
        let playing = open.is_some_and(|o| o.player.is_playing());
        let position = open.map_or(0.0, |o| o.player.position());
        let duration = open.map_or(0.0, |o| o.timeline.duration());
        let (warning, problem) = notice(session);
        div()
            .flex()
            .flex_none()
            .items_center()
            .gap_2()
            .h(px(36.0))
            .px_3()
            .bg(rgb(theme::PANEL))
            .border_t_1()
            .border_b_1()
            .border_color(rgb(theme::LINE))
            .child(
                Button::new("play")
                    .primary()
                    .small()
                    .icon(if playing {
                        IconName::Pause
                    } else {
                        IconName::Play
                    })
                    .label(if playing { "Pause" } else { "Play" })
                    .disabled(duration <= 0.0)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.session.update(cx, Session::toggle_play);
                    })),
            )
            .child(
                div()
                    .font_family("Menlo")
                    .text_xs()
                    .w(px(64.0))
                    .child(clock(position)),
            )
            .child(
                div()
                    .font_family("Menlo")
                    .text_xs()
                    .text_color(rgb(theme::FAINT))
                    .child(format!("/ {}", clock(duration))),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .px_2()
                    .truncate()
                    .text_xs()
                    .text_color(rgb(if problem {
                        theme::PLAYHEAD
                    } else {
                        theme::WARNING
                    }))
                    .child(SharedString::from(warning)),
            )
            .child(self.add_button(has_project, cx))
            .child(
                Button::new("split")
                    .ghost()
                    .small()
                    .label("Split")
                    .tooltip("Cut at the playhead (S)")
                    .disabled(duration <= 0.0)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.session.update(cx, Session::split);
                    })),
            )
            .child(
                Button::new("mark")
                    .ghost()
                    .small()
                    .label("Mark")
                    .tooltip("Mark this moment (M). Once more to name the marker")
                    .disabled(!has_project)
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.timeline.update(cx, |t, cx| t.add_marker(window, cx));
                    })),
            )
            .child(
                Button::new("snapping")
                    .small()
                    .map(|b| match self.timeline.read(cx).snapping {
                        true => b.secondary().selected(true),
                        false => b.ghost(),
                    })
                    .label("Snap")
                    .tooltip("Line up dragged clips with others (N). Hold Command to pause it")
                    .on_click(cx.listener(|this, _, _, cx| this.toggle_snapping(cx))),
            )
            .child(
                Button::new("fit")
                    .ghost()
                    .small()
                    .label("Fit")
                    .tooltip("Show the whole timeline (Shift Z)")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.timeline.update(cx, TimelinePanel::fit);
                    })),
            )
            .child(
                div()
                    .w(px(110.0))
                    .child(self.timeline.read(cx).zoom_slider()),
            )
    }
}

/// What to tell the user next to the controls, and whether it is an error.
fn notice(session: &Session) -> (String, bool) {
    if let Some(problem) = &session.problem {
        return (problem.clone(), true);
    }
    let Some(open) = &session.open else {
        return (String::new(), false);
    };
    if let Some(problem) = open.player.problems().into_iter().next() {
        return (problem, true);
    }
    if open.missing.is_empty() {
        (String::new(), false)
    } else {
        (format!("Cannot show {}", open.missing.join(", ")), false)
    }
}

impl Focusable for MainWindow {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for MainWindow {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let session = self.session.read(cx);
        let has_project = session.open.is_some();
        if session.open.as_ref().is_some_and(|o| o.player.is_playing()) {
            window.request_animation_frame();
            main_queue::run_after_frame();
        }
        let on_session = |change: fn(&mut Session, &mut Context<Session>)| {
            move |this: &mut Self, cx: &mut Context<Self>| this.session.update(cx, change)
        };
        let play = on_session(Session::toggle_play);
        let undo = on_session(Session::undo);
        let redo = on_session(Session::redo);
        let delete = on_session(Session::delete_selected);
        let split = on_session(Session::split);
        let next = on_session(|s, cx| s.step_frames(1, cx));
        let previous = on_session(|s, cx| s.step_frames(-1, cx));
        let start = on_session(|s, cx| s.seek(0.0, cx));
        let cut = on_session(Session::cut);
        let paste = on_session(Session::paste);
        let duplicate = on_session(Session::duplicate);
        let end = on_session(|s, cx| {
            let end = s.open.as_ref().map_or(0.0, |o| o.timeline.duration());
            s.seek(end, cx);
        });
        let all = StyleRefinement::default().size_full();
        let shows_chat = has_project && self.shows_chat;
        let has_space = has_project && (!shows_chat || Self::has_room_for_both(window));
        let finding = self.finding.filter(|_| has_space);
        let mut room = window.viewport_size().width - SIDEBAR - INSPECTOR;
        for (_, width) in [(shows_chat, CHAT), (finding.is_some(), FINDING)]
            .iter()
            .filter(|(is_open, _)| *is_open)
        {
            room -= *width;
        }
        let shows_settings = has_project && (room >= PREVIEW || !shows_chat && finding.is_none());
        let open = self.session.read(cx).open.as_ref();
        let settings = match open.and_then(|o| o.graphic()) {
            Some(_) => self.graphic_form.clone().cached(all).into_any_element(),
            None => self.inspector.clone().cached(all).into_any_element(),
        };
        div()
            .size_full()
            .relative()
            .flex()
            .flex_col()
            .bg(rgb(theme::APP))
            .text_color(rgb(theme::TEXT))
            .text_sm()
            .key_context(if self.has_form() {
                "Editor Form"
            } else {
                "Editor"
            })
            .track_focus(&self.focus)
            .on_action(cx.listener(move |this, _: &TogglePlay, _, cx| play(this, cx)))
            .on_action(cx.listener(move |this, _: &Undo, _, cx| undo(this, cx)))
            .on_action(cx.listener(move |this, _: &Redo, _, cx| redo(this, cx)))
            .on_action(cx.listener(move |this, _: &Delete, _, cx| delete(this, cx)))
            .on_action(cx.listener(|this, _: &Copy, _, cx| {
                this.session.update(cx, |s, _| s.copy());
            }))
            .on_action(cx.listener(move |this, _: &Cut, _, cx| cut(this, cx)))
            .on_action(cx.listener(move |this, _: &Paste, _, cx| paste(this, cx)))
            .on_action(cx.listener(move |this, _: &Duplicate, _, cx| duplicate(this, cx)))
            .on_action(cx.listener(|this, _: &SelectAll, _, cx| {
                this.session.update(cx, |s, cx| s.select_all(None, cx));
            }))
            .on_action(cx.listener(|this, _: &JoinClips, _, cx| this.join_clips(cx)))
            .on_action(cx.listener(|this, _: &SaveFrame, _, cx| {
                this.works.update(cx, Works::export_frame);
            }))
            .on_action(cx.listener(|this, _: &KeepFrame, _, cx| {
                this.works.update(cx, Works::keep_frame);
            }))
            .on_action(cx.listener(|this, _: &ToggleSnapping, _, cx| this.toggle_snapping(cx)))
            .on_action(cx.listener(move |this, _: &Split, _, cx| split(this, cx)))
            .on_action(cx.listener(move |this, _: &NextFrame, _, cx| next(this, cx)))
            .on_action(cx.listener(move |this, _: &PreviousFrame, _, cx| previous(this, cx)))
            .on_action(cx.listener(move |this, _: &GoToStart, _, cx| start(this, cx)))
            .on_action(cx.listener(move |this, _: &GoToEnd, _, cx| end(this, cx)))
            .on_action(cx.listener(|this, _: &ZoomToFit, _, cx| {
                this.timeline.update(cx, TimelinePanel::fit);
            }))
            .on_action(cx.listener(|this, _: &AddMarker, window, cx| {
                this.timeline.update(cx, |t, cx| t.add_marker(window, cx));
            }))
            .on_action(cx.listener(|this, _: &NextMarker, _, cx| {
                this.timeline.update(cx, |t, cx| t.go_to_marker(false, cx));
            }))
            .on_action(cx.listener(|this, _: &PreviousMarker, _, cx| {
                this.timeline.update(cx, |t, cx| t.go_to_marker(true, cx));
            }))
            .on_action(cx.listener(|this, _: &Import, _, cx| this.choose_files(cx)))
            .on_action(cx.listener(|this, _: &Export, window, cx| this.show_export(window, cx)))
            .on_action(cx.listener(|this, _: &Quit, window, cx| {
                if this.may_leave(window, cx) {
                    cx.quit();
                }
            }))
            .on_action(cx.listener(|this, _: &NewProject, window, cx| {
                this.show_new_project(None, window, cx);
            }))
            .on_action(cx.listener(|this, _: &SearchProjects, window, cx| {
                this.projects.update(cx, |p, cx| p.focus_search(window, cx));
            }))
            .on_action(cx.listener(|this, _: &WriteGraphic, window, cx| {
                this.show_describe(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowAiSettings, window, cx| {
                this.show_ai_settings(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowComfySettings, window, cx| {
                this.show_comfy(window, cx);
            }))
            .on_action(cx.listener(|this, _: &Generate, window, cx| {
                this.show_make(None, window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowMcpSettings, window, cx| {
                this.show_mcp(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ToggleChat, window, cx| {
                this.toggle_chat(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ToggleTranscript, window, cx| {
                this.toggle_finding(Finding::Transcript, window, cx);
            }))
            .on_action(cx.listener(|this, _: &ToggleScenes, window, cx| {
                this.toggle_finding(Finding::Scenes, window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowListeningSettings, window, cx| {
                this.show_service(Purpose::Listening(this.listener.clone()), window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowSearchSettings, window, cx| {
                this.show_service(Purpose::Meaning(this.finder.clone()), window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowPaintingSettings, window, cx| {
                this.show_painting(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowWebSettings, window, cx| {
                this.show_web(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowTrackingSettings, window, cx| {
                this.show_tracking(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowStyleGuides, window, cx| {
                this.show_guides(window, cx);
            }))
            .on_action(cx.listener(|this, _: &ShowWelcome, window, cx| {
                this.show_welcome(window, cx);
            }))
            .on_action(cx.listener(|this, _: &CheckSetup, window, cx| {
                this.show_setup(window, cx);
            }))
            .on_action(cx.listener(|this, _: &RecordVideo, window, cx| {
                this.show_record(false, window, cx);
            }))
            .on_action(cx.listener(|this, _: &RecordSound, window, cx| {
                this.show_record(true, window, cx);
            }))
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                if !this.has_form() && this.zoomer.update(cx, Zoomer::stop_picking) {
                    return;
                }
                // One key must not throw away a recording.
                if !this.has_recording(cx) {
                    this.close_forms(window, cx);
                }
            }))
            .on_drag_move(|_: &DragMoveEvent<ExternalPaths>, window, cx| {
                // While keys were the last input nothing counts as being under the
                // pointer, and GPUI 0.3 does not see dragged files as pointer input.
                // Without this, files dropped after a key press are lost.
                if window.last_input_was_keyboard() {
                    let moved = MouseMoveEvent {
                        position: window.mouse_position(),
                        pressed_button: Some(MouseButton::Left),
                        modifiers: Modifiers::default(),
                    };
                    window.defer(cx, move |window, cx| {
                        window.dispatch_event(PlatformInput::MouseMove(moved), cx);
                    });
                }
            })
            .on_drop(cx.listener(|this, dropped: &ExternalPaths, _, cx| {
                this.import(dropped.paths().to_vec(), Place::NewTracks, cx);
            }))
            .child(self.title_bar(cx))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_h_0()
                    .child(self.sidebar(cx))
                    .child(
                        div().flex_1().min_w_0().h_full().child(
                            v_resizable("panels")
                                .child(
                                    resizable_panel().child(
                                        div()
                                            .size_full()
                                            .flex()
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .min_w_0()
                                                    .h_full()
                                                    .flex()
                                                    .flex_col()
                                                    .child(self.preview(cx))
                                                    .child(self.controls(cx)),
                                            )
                                            .when(shows_settings, |row| {
                                                row.child(
                                                    div()
                                                        .flex_none()
                                                        .w(INSPECTOR)
                                                        .h_full()
                                                        .bg(rgb(theme::PANEL))
                                                        .border_l_1()
                                                        .border_color(rgb(theme::LINE))
                                                        .child(settings),
                                                )
                                            }),
                                    ),
                                )
                                .child(
                                    resizable_panel()
                                        .size(px(260.0))
                                        .size_range(px(100.0)..px(700.0))
                                        .child(self.timeline.clone()),
                                ),
                        ),
                    )
                    .when_some(finding, |row, finding| {
                        row.child(
                            div()
                                .flex_none()
                                .w(FINDING)
                                .h_full()
                                .border_l_1()
                                .border_color(rgb(theme::LINE))
                                .map(|side| match finding {
                                    Finding::Transcript => side.child(self.transcript.clone()),
                                    Finding::Scenes => side.child(self.scenes.clone()),
                                }),
                        )
                    })
                    .when(shows_chat, |row| {
                        row.child(
                            div()
                                .flex_none()
                                .w(CHAT)
                                .h_full()
                                .border_l_1()
                                .border_color(rgb(theme::LINE))
                                .child(self.chat.clone()),
                        )
                    }),
            )
            .children(self.project.as_ref().map(|(form, _)| form.clone()))
            .children(self.export.as_ref().map(|(form, _)| form.clone()))
            .children(self.graphics.as_ref().map(|(list, _)| list.clone()))
            .children(self.describe.as_ref().map(|(form, _)| form.clone()))
            .children(self.script.as_ref().map(|(form, _)| form.clone()))
            .children(self.ai_settings.as_ref().map(|(form, _)| form.clone()))
            .children(self.mcp.as_ref().map(|(form, _)| form.clone()))
            .children(
                self.make
                    .as_ref()
                    .filter(|_| self.comfy.is_none())
                    .map(|(form, _)| form.clone()),
            )
            .children(self.comfy.as_ref().map(|(form, _)| form.clone()))
            .children(self.service.as_ref().map(|(form, _)| form.clone()))
            .children(self.web.as_ref().map(|(form, _)| form.clone()))
            .children(self.painting.as_ref().map(|(form, _)| form.clone()))
            .children(self.tracking.as_ref().map(|(form, _)| form.clone()))
            .children(self.silence.as_ref().map(|(form, _)| form.clone()))
            .children(self.about.as_ref().map(|(form, _)| form.clone()))
            .children(self.record.as_ref().map(|(form, _)| form.clone()))
            .children(self.guides.as_ref().map(|(form, _)| form.clone()))
            .children(self.setup.as_ref().map(|(form, _)| form.clone()))
            .children(self.welcome.as_ref().map(|(form, _)| form.clone()))
    }
}

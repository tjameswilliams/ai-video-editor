//! AI Video Editor.
//!
//! `ave [--library <folder>] [--silent]`. Without a folder, the library in the
//! usual place for app data is used.

mod about;
mod ai;
mod ai_form;
mod ai_settings;
mod aim;
mod attachments;
mod awake;
mod away;
mod brander;
mod chat_panel;
mod chats;
mod comfy_help;
mod comfy_settings;
mod connections;
mod export_form;
mod exporter;
mod finder;
mod former;
mod graphic_form;
mod graphic_library;
mod guide_form;
mod handles;
mod host;
mod inspector;
mod layout;
mod listener;
mod main_queue;
mod make_form;
mod maker;
mod marker_form;
mod mcp_settings;
mod media_form;
mod media_panel;
mod menus;
mod model_list;
mod painting_form;
mod previews;
mod project_form;
mod project_list;
mod record_form;
mod recorder;
mod region;
mod scene_panel;
mod service_settings;
mod services;
mod session;
mod setup_form;
mod silence_form;
mod starters;
#[cfg(test)]
mod tests;
mod theme;
mod thumbnails;
mod timeline;
mod tracking_form;
mod transcript_panel;
mod updates;
mod viewer;
mod web_form;
mod welcome;
mod widgets;
mod window;
mod works;
mod zoomer;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use ave_ai::{Keychain, Keys, MemoryKeys};
use ave_capture::Equipment;
use ave_store::Library;
use gpui_kit::component::TitleBar;
use gpui_kit::prelude::*;
use gpui_kit::{App, KeyBinding, Menu, MenuItem, WindowBounds, WindowOptions, px, size};

use connections::{ADDRESS, TOKEN, USUAL_PORT};
use session::Session;
use window::MainWindow;

gpui_kit::actions!(
    ave,
    [
        Quit,
        About,
        ShowLicenses,
        NewProject,
        SearchProjects,
        Import,
        Export,
        Undo,
        Redo,
        Copy,
        Cut,
        Paste,
        Duplicate,
        Delete,
        SelectAll,
        JoinClips,
        SaveFrame,
        KeepFrame,
        Split,
        AddMarker,
        NextMarker,
        PreviousMarker,
        ToggleSnapping,
        TogglePlay,
        NextFrame,
        PreviousFrame,
        GoToStart,
        GoToEnd,
        ZoomToFit,
        Cancel,
        WriteGraphic,
        ShowAiSettings,
        ShowComfySettings,
        Generate,
        ShowMcpSettings,
        ShowSearchSettings,
        ShowPaintingSettings,
        ShowWebSettings,
        ShowTrackingSettings,
        ShowStyleGuides,
        ShowWelcome,
        CheckSetup,
        ToggleChat,
        ToggleTranscript,
        ToggleScenes,
        ShowListeningSettings,
        RecordVideo,
        RecordSound,
    ]
);

fn main() -> ExitCode {
    let mut folder = None;
    let mut silent = false;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--library") => folder = args.next().map(PathBuf::from),
            Some("--silent") => silent = true,
            Some("--mcp") => return pass_on(),
            _ => {
                eprintln!("usage: ave [--library <folder>] [--silent]\n       ave --mcp");
                return ExitCode::FAILURE;
            }
        }
    }
    let Some(folder) = folder.or_else(default_library) else {
        eprintln!("There is no home folder to keep the library in. Use --library <folder>");
        return ExitCode::FAILURE;
    };
    let library = match Library::open(&folder) {
        Ok(library) => library,
        Err(e) => {
            eprintln!("{}: {e}", folder.display());
            return ExitCode::FAILURE;
        }
    };
    run(library, silent);
    ExitCode::SUCCESS
}

/// For agents that start a program to use the app: passes everything on to the
/// app that is open, as only one can use the library.
fn pass_on() -> ExitCode {
    let value = |name: &str| std::env::var(name).unwrap_or_default();
    let address = match value(ADDRESS).as_str() {
        "" => connections::address(USUAL_PORT),
        address => address.into(),
    };
    match ave_connect::bridge(&address, &value(TOKEN)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

/// Next to the original app's data, never in it.
fn default_library() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    Some(home.join("Library/Application Support/AI Video Editor Native"))
}

/// Where API keys are. A script that controls the app never gets to see them.
fn keys() -> Arc<dyn Keys> {
    if cfg!(feature = "driver") {
        Arc::new(MemoryKeys::default())
    } else {
        Arc::new(Keychain)
    }
}

/// What to record with. A script that controls the app does not get to see or
/// hear anybody.
fn equipment() -> Arc<dyn Equipment> {
    #[cfg(feature = "driver")]
    return Arc::new(ave_capture::pretend::Pretend::default());
    #[cfg(not(feature = "driver"))]
    ave_capture::equipment()
}

/// The look and the keys.
fn set_up(cx: &mut App) {
    gpui_kit::init(cx);
    theme::apply(cx);
    // Nothing typed into a form may edit the timeline behind it.
    let editing = Some("Editor && !Form && !Input");
    cx.bind_keys([
        KeyBinding::new("cmd-q", Quit, None),
        KeyBinding::new("cmd-n", NewProject, Some("Editor")),
        KeyBinding::new("cmd-k", SearchProjects, Some("Editor && !Form")),
        KeyBinding::new("cmd-i", Import, Some("Editor")),
        KeyBinding::new("cmd-e", Export, Some("Editor && !Form")),
        KeyBinding::new("cmd-r", RecordVideo, Some("Editor && !Form")),
        KeyBinding::new("cmd-g", Generate, Some("Editor && !Form")),
        KeyBinding::new("cmd-l", ToggleChat, Some("Editor && !Form")),
        KeyBinding::new("cmd-t", ToggleTranscript, Some("Editor && !Form")),
        KeyBinding::new("cmd-shift-t", ToggleScenes, Some("Editor && !Form")),
        KeyBinding::new("escape", Cancel, Some("Editor")),
        KeyBinding::new("cmd-z", Undo, editing),
        KeyBinding::new("cmd-shift-z", Redo, editing),
        KeyBinding::new("cmd-c", Copy, editing),
        KeyBinding::new("cmd-x", Cut, editing),
        KeyBinding::new("cmd-v", Paste, editing),
        KeyBinding::new("cmd-d", Duplicate, editing),
        KeyBinding::new("cmd-a", SelectAll, editing),
        KeyBinding::new("cmd-j", JoinClips, editing),
        KeyBinding::new("n", ToggleSnapping, editing),
        KeyBinding::new("backspace", Delete, editing),
        KeyBinding::new("delete", Delete, editing),
        KeyBinding::new("s", Split, editing),
        KeyBinding::new("m", AddMarker, editing),
        KeyBinding::new("shift-m", NextMarker, editing),
        KeyBinding::new("cmd-shift-m", PreviousMarker, editing),
        KeyBinding::new("space", TogglePlay, editing),
        KeyBinding::new("right", NextFrame, editing),
        KeyBinding::new("left", PreviousFrame, editing),
        KeyBinding::new("home", GoToStart, editing),
        KeyBinding::new("end", GoToEnd, editing),
        KeyBinding::new("shift-z", ZoomToFit, editing),
    ]);
}

/// Quits in order when another program asks for it, so that no half files of an
/// export or a recording stay behind.
#[cfg(unix)]
fn quit_when_told(cx: &mut App) {
    use signal_hook::consts::{SIGINT, SIGTERM};
    let Ok(mut signals) = signal_hook::iterator::Signals::new([SIGINT, SIGTERM]) else {
        return;
    };
    let (tell, told) = async_channel::bounded(1);
    std::thread::spawn(move || {
        if signals.forever().next().is_some() {
            _ = tell.try_send(());
        }
    });
    cx.spawn(async move |cx| {
        if told.recv().await.is_ok() {
            cx.update(|cx| cx.quit());
        }
    })
    .detach();
}

#[cfg(not(unix))]
fn quit_when_told(_: &mut App) {}

fn run(library: Library, silent: bool) {
    std::thread::spawn(ave_graphics::warm_up);
    let app = gpui_kit::application().with_assets(gpui_kit::assets::AllAssets);
    app.run(move |cx| {
        set_up(cx);
        cx.on_action(|_: &Quit, cx| cx.quit());
        quit_when_told(cx);
        cx.on_action(|_: &About, _| about::show());
        cx.on_action(|_: &ShowLicenses, cx| about::show_licenses(cx));
        let licenses = about::licenses().map(|_| MenuItem::action("Licenses", ShowLicenses));
        cx.set_menus([
            Menu::new("AI Video Editor").items(
                [
                    MenuItem::action("About AI Video Editor", About),
                    MenuItem::separator(),
                    MenuItem::action("AI Models...", ShowAiSettings),
                    MenuItem::action("Transcription...", ShowListeningSettings),
                    MenuItem::action("Search by Meaning...", ShowSearchSettings),
                    MenuItem::action("ComfyUI...", ShowComfySettings),
                    MenuItem::action("Pictures by Google...", ShowPaintingSettings),
                    MenuItem::action("Web...", ShowWebSettings),
                    MenuItem::action("Following Objects...", ShowTrackingSettings),
                    MenuItem::action("Agents and Tools (MCP)...", ShowMcpSettings),
                    MenuItem::action("Check the Setup...", CheckSetup),
                    MenuItem::separator(),
                    MenuItem::action("Welcome...", ShowWelcome),
                ]
                .into_iter()
                .chain(licenses)
                .chain([MenuItem::separator(), MenuItem::action("Quit", Quit)]),
            ),
            Menu::new("File").items([
                MenuItem::action("New Project", NewProject),
                MenuItem::action("Find Project", SearchProjects),
                MenuItem::action("Import...", Import),
                MenuItem::action("Record Video...", RecordVideo),
                MenuItem::action("Record Sound...", RecordSound),
                MenuItem::action("Style Guides...", ShowStyleGuides),
                MenuItem::action("Add Frame to the Media", KeepFrame),
                MenuItem::action("Save Frame...", SaveFrame),
                MenuItem::action("Export...", Export),
            ]),
            Menu::new("Edit").items([
                MenuItem::action("Undo", Undo),
                MenuItem::action("Redo", Redo),
                MenuItem::separator(),
                MenuItem::action("Cut", Cut),
                MenuItem::action("Copy", Copy),
                MenuItem::action("Paste", Paste),
                MenuItem::action("Duplicate", Duplicate),
                MenuItem::action("Delete", Delete),
                MenuItem::action("Select All", SelectAll),
                MenuItem::separator(),
                MenuItem::action("Split", Split),
                MenuItem::action("Join Clips", JoinClips),
                MenuItem::action("Add Marker", AddMarker),
                MenuItem::action("Write Graphic with AI...", WriteGraphic),
                MenuItem::action("Generate with ComfyUI...", Generate),
                MenuItem::action("Snapping", ToggleSnapping),
            ]),
            Menu::new("View").items([
                MenuItem::action("AI Chat", ToggleChat),
                MenuItem::action("Transcript", ToggleTranscript),
                MenuItem::action("Scenes", ToggleScenes),
                MenuItem::action("Zoom to Fit", ZoomToFit),
                MenuItem::separator(),
                MenuItem::action("Next Marker", NextMarker),
                MenuItem::action("Previous Marker", PreviousMarker),
            ]),
        ]);
        cx.on_window_closed(|cx, _| cx.quit()).detach();

        let options = WindowOptions {
            window_bounds: Some(WindowBounds::centered(
                None,
                size(px(1440.0), px(900.0)),
                cx,
            )),
            window_min_size: Some(size(px(800.0), px(500.0))),
            // Frames are drawn for this color space: see `ave_render::ScreenFrame`.
            use_display_p3: true,
            // Keep playing smoothly while another window is in front.
            inactive_frame_interval: None,
            ..TitleBar::window_options()
        };
        let session = cx.new(|_| {
            let mut session = Session::new(library, silent);
            // Undo steps that were dropped since the last time may have kept some.
            session.remove_unused_files();
            session
        });
        gpui_kit::open_window(options, cx, |window, cx| {
            cx.new(|cx| {
                let main = MainWindow::new(session, keys(), equipment(), window, cx);
                if let Some(feed) = updates::feed() {
                    main.look_for_updates(feed, window, cx);
                }
                main
            })
        })
        .detach();
    });
}

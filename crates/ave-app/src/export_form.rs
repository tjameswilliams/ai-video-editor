//! The export button, its form, and the progress shown in its place.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ave_core::edit::EditError;
use ave_core::model::Timeline;
use ave_export::ExportOptions;
use ave_media::Quality;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::progress::Progress;
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Context, Div, Entity, EventEmitter, SharedString, Subscription, Window, div, px, rgb,
};

use crate::exporter::{Exporter, State};
use crate::layout::short_clock;
use crate::project_form::SIZES;
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, choice, dialog};

const FORMATS: [(&str, &str); 4] = [
    ("MP4", "mp4"),
    ("MOV", "mov"),
    ("WebM", "webm"),
    ("MKV", "mkv"),
];
const QUALITIES: [(&str, Quality); 3] = [
    ("High", Quality::High),
    ("Medium", Quality::Medium),
    ("Low", Quality::Low),
];
/// The widest or tallest video that can be asked for.
const MAX_SIDE: u32 = 8192;

pub struct ExportForm {
    session: Entity<Session>,
    exporter: Entity<Exporter>,
    size: Size,
    custom: Entity<InputState>,
    format: &'static str,
    quality: Quality,
    /// Whether the project takes on the size too.
    keep_size: bool,
    problem: Option<String>,
    _subscription: Subscription,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Size {
    Project,
    Preset(u32, u32),
    Custom,
}

/// The form is finished with, whether or not an export was started.
pub struct Closed;

impl EventEmitter<Closed> for ExportForm {}

impl ExportForm {
    pub fn new(
        session: Entity<Session>,
        exporter: Entity<Exporter>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let custom = cx.new(|cx| InputState::new(window, cx).placeholder("1440x900"));
        let typed = cx.subscribe_in(&custom, window, |this, _, event, _, cx| {
            if matches!(event, InputEvent::PressEnter { .. }) {
                this.choose_file(cx);
            }
        });
        Self {
            session,
            exporter,
            size: Size::Project,
            custom,
            format: "mp4",
            quality: Quality::Medium,
            keep_size: false,
            problem: None,
            _subscription: typed,
        }
    }

    fn timeline(&self, cx: &App) -> Option<Arc<Timeline>> {
        Some(self.session.read(cx).open.as_ref()?.timeline.clone())
    }

    fn chosen_size(&self, timeline: &Timeline, cx: &App) -> Result<(u32, u32), String> {
        match self.size {
            Size::Project => Ok((timeline.width, timeline.height)),
            Size::Preset(width, height) => Ok((width, height)),
            Size::Custom => parse_size(&self.custom.read(cx).value()),
        }
    }

    /// Asks where the file goes, and then starts.
    fn choose_file(&mut self, cx: &mut Context<Self>) {
        cx.notify();
        let Some(timeline) = self.timeline(cx) else {
            return;
        };
        let size = match self.chosen_size(&timeline, cx) {
            Ok(size) => size,
            Err(problem) => {
                self.problem = Some(problem);
                return;
            }
        };
        self.problem = None;
        let last = self.exporter.read(cx).folder.clone();
        let folder = last.filter(|f| f.is_dir()).unwrap_or_else(movies);
        let name = &self.session.read(cx).open.as_ref().expect("checked").name;
        let name = format!("{}.{}", file_name(name), self.format);
        let chosen = cx.prompt_for_new_path(&folder, Some(&name));
        cx.spawn(async move |this, cx| {
            let answer = chosen.await;
            let _ = this.update(cx, |this, cx| match answer {
                Ok(Ok(Some(path))) => this.start(path, size, cx),
                Ok(Err(e)) => {
                    this.problem = Some(e.to_string());
                    cx.notify();
                }
                // Changing one's mind leads back to the form.
                Ok(Ok(None)) | Err(_) => {}
            });
        })
        .detach();
    }

    fn start(&mut self, path: PathBuf, size: (u32, u32), cx: &mut Context<Self>) {
        let output = with_format(&path, self.format);
        if output != path && output.exists() {
            // The system only asked about replacing the name that was typed.
            self.problem = Some(format!("{} already exists", output.display()));
            cx.notify();
            return;
        }
        if self.keep_size && self.size != Size::Project {
            self.session.update(cx, |s, cx| {
                let resize = |t: &mut Timeline| {
                    (t.width, t.height) = size;
                    Ok::<_, EditError>(())
                };
                s.edit("Change project size", resize, cx);
            });
        }
        let Some(timeline) = self.timeline(cx) else {
            return;
        };
        let options = ExportOptions {
            size: Some(size),
            quality: self.quality,
            // The form says what will be missing.
            allow_missing: true,
        };
        let media = self.session.read(cx).media_folder();
        self.exporter
            .update(cx, |e, cx| e.start(timeline, media, output, options, cx));
        cx.emit(Closed);
    }
}

impl Render for ExportForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(timeline) = self.timeline(cx) else {
            return div();
        };
        let own = (timeline.width, timeline.height);
        let size = |id: usize, label: String, size: Size| {
            choice(Button::new(("export-size", id)), self.size == size)
                .small()
                .label(label)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.size = size;
                    this.problem = None;
                    if size == Size::Custom {
                        this.custom.update(cx, |input, cx| input.focus(window, cx));
                    }
                    cx.notify();
                }))
        };
        let label = |(width, height): (u32, u32)| format!("{width} x {height}");
        let others = SIZES.iter().map(|&(_, w, h)| (w, h)).filter(|s| *s != own);
        let sizes = [size(0, format!("Project, {}", label(own)), Size::Project)]
            .into_iter()
            .chain(
                others
                    .enumerate()
                    .map(|(i, other)| size(i + 1, label(other), Size::Preset(other.0, other.1))),
            )
            .chain([size(99, "Custom".into(), Size::Custom)]);
        let sizes: Vec<_> = sizes.collect();
        let formats = FORMATS.iter().map(|&(name, format)| {
            choice(Button::new(format), self.format == format)
                .small()
                .label(name)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.format = format;
                    cx.notify();
                }))
        });
        let formats: Vec<_> = formats.collect();
        let qualities = QUALITIES.iter().map(|&(name, quality)| {
            choice(Button::new(name), self.quality == quality)
                .small()
                .label(name)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.quality = quality;
                    cx.notify();
                }))
        });
        let qualities: Vec<_> = qualities.collect();
        let open = self.session.read(cx).open.as_ref();
        let missing = open.map_or(vec![], |o| o.missing.clone());
        let note = |color: u32, text: String| {
            div()
                .text_xs()
                .text_color(rgb(color))
                .child(SharedString::from(text))
        };
        let buttons = div()
            .flex()
            .justify_end()
            .gap_2()
            .pt_1()
            .child(
                Button::new("cancel-export-form")
                    .ghost()
                    .small()
                    .label("Cancel")
                    .on_click(cx.listener(|_, _, _, cx| cx.emit(Closed))),
            )
            .child(
                Button::new("choose-export-file")
                    .success()
                    .small()
                    .label("Choose where to save...")
                    .on_click(cx.listener(|this, _, _, cx| this.choose_file(cx))),
            );
        dialog("Export", px(400.0), |panel| {
            panel
                .child(caption("Size"))
                .child(div().flex().flex_wrap().gap_1().children(sizes))
                .when(self.size == Size::Custom, |p| {
                    p.child(Input::new(&self.custom).small())
                })
                .when(self.size != Size::Project, |p| {
                    p.child(
                        Checkbox::new("keep-size")
                            .label("Also make this the size of the project")
                            .small()
                            .checked(self.keep_size)
                            .on_click(cx.listener(|this, keep: &bool, _, cx| {
                                this.keep_size = *keep;
                                cx.notify();
                            })),
                    )
                })
                .child(caption("Format"))
                .child(div().flex().gap_1().children(formats))
                .when(self.format == "webm", |p| {
                    p.child(note(
                        theme::FAINT,
                        "WebM takes much longer to export".into(),
                    ))
                })
                .child(caption("Quality"))
                .child(div().flex().gap_1().children(qualities))
                .when(!missing.is_empty(), |p| {
                    let text = format!("Left out of the video: {}", missing.join(", "));
                    p.child(note(theme::WARNING, text))
                })
                .children(self.problem.clone().map(|p| note(theme::PLAYHEAD, p)))
                .child(buttons)
        })
    }
}

/// The part of the title bar that is about exporting. `open` shows the form.
pub fn export_bar(
    exporter: &Entity<Exporter>,
    can_export: bool,
    open: impl Fn(&mut Window, &mut App) + 'static,
    cx: &App,
) -> Div {
    let bar = div().flex().flex_none().items_center().gap_2().text_xs();
    let name = |path: &Path| path.file_name().unwrap_or_default().display().to_string();
    let close = |exporter: &Entity<Exporter>| {
        let exporter = exporter.clone();
        Button::new("dismiss-export")
            .ghost()
            .xsmall()
            .icon(IconName::Close)
            .accessibility_label("Dismiss")
            .on_click(move |_, _, cx| exporter.update(cx, Exporter::dismiss))
    };
    let state = &exporter.read(cx).state;
    if let State::Running(running) = state {
        let percent = running.progress() * 100.0;
        let left = match running.time_left() {
            _ if running.is_stopping() => "Stopping".to_string(),
            Some(left) => format!("{percent:.0}%, {} left", short_clock(left.ceil())),
            None => format!("{percent:.0}%"),
        };
        let exporter = exporter.clone();
        return bar
            .child(
                div()
                    .max_w(px(220.0))
                    .truncate()
                    .child(format!("Exporting {}", name(&running.output))),
            )
            .child(
                div().w(px(110.0)).child(
                    Progress::new("export-progress")
                        .value(percent as f32)
                        .accessibility_label("Export progress"),
                ),
            )
            .child(div().w(px(90.0)).text_color(rgb(theme::MUTED)).child(left))
            .child(
                Button::new("cancel-export")
                    .ghost()
                    .xsmall()
                    .label("Cancel")
                    .accessibility_label("Cancel the export")
                    .disabled(running.is_stopping())
                    .on_click(move |_, _, cx| exporter.update(cx, Exporter::cancel)),
            );
    }
    let bar = match state {
        State::Done(path) => {
            let shown = path.clone();
            bar.child(
                div()
                    .max_w(px(260.0))
                    .truncate()
                    .child(format!("Exported {}", name(path))),
            )
            .child(
                Button::new("reveal-export")
                    .outline()
                    .xsmall()
                    .label(if cfg!(target_os = "macos") {
                        "Show in Finder"
                    } else {
                        "Show file"
                    })
                    .on_click(move |_, _, cx| cx.reveal_path(&shown)),
            )
            .child(close(exporter))
        }
        State::Failed(problem) => bar
            .child(
                div()
                    .max_w(px(420.0))
                    .truncate()
                    .text_color(rgb(theme::PLAYHEAD))
                    .child(format!("The export failed: {problem}")),
            )
            .child(close(exporter)),
        State::Idle | State::Running(_) => bar,
    };
    bar.child(
        Button::new("export")
            .success()
            .small()
            .label("Export")
            .disabled(!can_export)
            .on_click(move |_, window, cx| open(window, cx)),
    )
}

/// Reads a size like `1440x900`.
pub fn parse_size(text: &str) -> Result<(u32, u32), String> {
    let parts = text.trim().to_lowercase().replace('×', "x");
    let side = |text: &str| text.trim().parse::<u32>().ok();
    let size = parts
        .split_once('x')
        .and_then(|(w, h)| Some((side(w)?, side(h)?)));
    let Some((width, height)) = size else {
        return Err("Enter a size like 1440x900".into());
    };
    let fits = |side: u32| (16..=MAX_SIDE).contains(&side);
    if !fits(width) || !fits(height) {
        return Err(format!("Both sides must be between 16 and {MAX_SIDE}"));
    }
    if width % 2 == 1 || height % 2 == 1 {
        return Err("Both sides must be even numbers".into());
    }
    Ok((width, height))
}

/// Adds the ending for `format`, unless the name has that of another format.
fn with_format(path: &Path, format: &str) -> PathBuf {
    let ending = path.extension().and_then(|e| e.to_str());
    let known = ending.is_some_and(|e| FORMATS.iter().any(|(_, f)| f.eq_ignore_ascii_case(e)));
    if known {
        return path.into();
    }
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{format}"));
    path.with_file_name(name)
}

/// A project's name without what file names cannot have.
pub fn file_name(project: &str) -> String {
    let safe = project.replace(['/', ':', '\\'], "-");
    let safe = safe.trim().trim_start_matches('.');
    if safe.is_empty() { "Video" } else { safe }.into()
}

/// The user's folder for videos.
pub fn movies() -> PathBuf {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    let home = PathBuf::from(home.unwrap_or_default());
    let folders = ["Movies", "Videos"].map(|name| home.join(name));
    folders.into_iter().find(|f| f.is_dir()).unwrap_or(home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_are_read_and_checked() {
        assert_eq!(parse_size(" 1440 x 900 "), Ok((1440, 900)));
        assert_eq!(parse_size("640X360"), Ok((640, 360)));
        for bad in ["", "1440", "1440x", "axb", "1441x900", "0x900", "9000x900"] {
            assert!(parse_size(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn names_get_the_right_ending() {
        let named = |name: &str| with_format(Path::new(name), "mov").display().to_string();
        assert_eq!(named("/a/Film"), "/a/Film.mov");
        assert_eq!(named("/a/Film v1.2"), "/a/Film v1.2.mov");
        assert_eq!(named("/a/Film.mov"), "/a/Film.mov");
        assert_eq!(named("/a/Film.MP4"), "/a/Film.MP4");
        assert_eq!(file_name("Q1/Q2: plan"), "Q1-Q2- plan");
        assert_eq!(file_name(".."), "Video");
    }
}

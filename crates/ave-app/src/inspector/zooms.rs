//! The zooms and hotspots of a clip: what can be set, and the part of the panel
//! that shows it.

use ave_core::edit::EditError;
use ave_core::hotspots::{Hotspot, HotspotKind};
use ave_core::model::{Clip, Timeline};
use ave_core::settings::MAX_ZOOM;
use ave_core::zoom::{Zoom, to_shown, to_source_frame};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Div, SharedString, TestSupportExt, div, px, rgb};

use super::{HOUR, Inspector, Number, Style, Subject, options, section, style};
use crate::theme;
use crate::widgets::{caption, choice, note};
use crate::zoomer::{Job, Picking, State, Task};

/// The least the object of a zoom can fill of the frame, in percent.
const LEAST_FILL: f64 = 5.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomNumber {
    Start,
    End,
    RampIn,
    RampOut,
    Scale,
    X,
    Y,
    /// Of a zoom that follows an object.
    Fill,
    Smoothing,
}

impl ZoomNumber {
    pub const ALL: [Self; 9] = [
        Self::Start,
        Self::End,
        Self::RampIn,
        Self::RampOut,
        Self::Scale,
        Self::X,
        Self::Y,
        Self::Fill,
        Self::Smoothing,
    ];

    /// Nothing if the zoom has no such number.
    pub fn of(self, zoom: &Zoom) -> Option<f64> {
        let track = zoom.track.as_ref();
        Some(match self {
            Self::Start => zoom.start,
            Self::End => zoom.end,
            Self::RampIn => zoom.ramp_in,
            Self::RampOut => zoom.ramp_out,
            Self::Scale => zoom.scale,
            Self::X | Self::Y if track.is_some() => return None,
            Self::X => zoom.x,
            Self::Y => zoom.y,
            Self::Fill => track?.fill.unwrap_or(0.0),
            Self::Smoothing => track?.smoothing,
        })
    }

    pub fn set(self, zoom: &mut Zoom, value: f64) {
        match self {
            Self::Start => zoom.start = value,
            Self::End => zoom.end = value,
            Self::RampIn => zoom.ramp_in = value,
            Self::RampOut => zoom.ramp_out = value,
            Self::Scale => zoom.scale = value,
            Self::X => zoom.x = value,
            Self::Y => zoom.y = value,
            Self::Fill => {
                if let Some(track) = &mut zoom.track {
                    track.fill = (value > 0.0).then(|| value.max(LEAST_FILL));
                }
            }
            Self::Smoothing => {
                if let Some(track) = &mut zoom.track {
                    track.smoothing = value;
                }
            }
        }
    }

    pub fn style(self) -> Style {
        let percent = Some((0.0, 100.0, 1.0));
        match self {
            Self::Start => style("From", "s", 2, (0.0, HOUR), None),
            Self::End => style("To", "s", 2, (0.0, HOUR), None),
            Self::RampIn => style("Ease in", "s", 2, (0.0, HOUR), None),
            Self::RampOut => style("Ease out", "s", 2, (0.0, HOUR), None),
            Self::Scale => style("Zoom", "x", 2, (1.0, MAX_ZOOM), Some((1.0, 5.0, 0.1))),
            Self::X => style("Across", "%", 1, (0.0, 100.0), percent),
            Self::Y => style("Down", "%", 1, (0.0, 100.0), percent),
            Self::Fill => style("Fill", "%", 0, (0.0, 100.0), Some((0.0, 100.0, 5.0))),
            Self::Smoothing => style("Smooth", "s", 2, (0.0, 2.0), Some((0.0, 2.0, 0.05))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpotNumber {
    Time,
    Scale,
    Before,
    After,
    RampIn,
    RampOut,
    X,
    Y,
}

impl SpotNumber {
    pub const ALL: [Self; 8] = [
        Self::Time,
        Self::Scale,
        Self::Before,
        Self::After,
        Self::RampIn,
        Self::RampOut,
        Self::X,
        Self::Y,
    ];

    /// The time from the start of the clip, and the place as people see it.
    pub fn of(self, spot: &Hotspot, clip: &Clip) -> f64 {
        match self {
            Self::Time => clip.source_to_local(spot.time),
            Self::Scale => spot.scale,
            Self::Before => spot.before,
            Self::After => spot.after,
            Self::RampIn => spot.ramp_in,
            Self::RampOut => spot.ramp_out,
            Self::X => to_shown((spot.x, spot.y), clip).0,
            Self::Y => to_shown((spot.x, spot.y), clip).1,
        }
    }

    pub fn set(self, spot: &mut Hotspot, clip: &Clip, value: f64) {
        match self {
            Self::Time => spot.time = clip.local_to_source(value.min(clip.duration())),
            Self::Scale => spot.scale = value,
            Self::Before => spot.before = value,
            Self::After => spot.after = value,
            Self::RampIn => spot.ramp_in = value,
            Self::RampOut => spot.ramp_out = value,
            Self::X | Self::Y => {
                let (x, y) = to_shown((spot.x, spot.y), clip);
                let place = if self == Self::X {
                    (value, y)
                } else {
                    (x, value)
                };
                (spot.x, spot.y) = to_source_frame(place, clip);
            }
        }
    }

    pub fn style(self) -> Style {
        let percent = Some((0.0, 100.0, 1.0));
        match self {
            Self::Time => style("At", "s", 2, (0.0, HOUR), None),
            Self::Scale => style("Zoom", "x", 2, (1.0, MAX_ZOOM), Some((1.0, 5.0, 0.1))),
            Self::Before => style("Before", "s", 2, (0.0, HOUR), None),
            Self::After => style("After", "s", 2, (0.0, HOUR), None),
            Self::RampIn => style("Ease in", "s", 2, (0.0, HOUR), None),
            Self::RampOut => style("Ease out", "s", 2, (0.0, HOUR), None),
            Self::X => style("Across", "%", 1, (0.0, 100.0), percent),
            Self::Y => style("Down", "%", 1, (0.0, 100.0), percent),
        }
    }
}

/// Changes one number of a hotspot without moving it in the list, to see what
/// that does.
pub fn set_spot(
    timeline: &mut Timeline,
    id: &str,
    index: usize,
    part: SpotNumber,
    value: f64,
) -> Result<(), EditError> {
    let clip = timeline.clip(id).ok_or(EditError::ClipNotFound)?;
    let spot = clip.hotspots.get(index).ok_or(EditError::HotspotNotFound)?;
    let mut spot = spot.clone();
    part.set(&mut spot, clip, value);
    timeline.set_hotspot(id, index, spot).map(drop)
}

fn seconds(value: f64) -> String {
    Number::FadeIn.text(value)
}

/// A card in the list of zooms.
fn card() -> Div {
    div()
        .flex()
        .flex_col()
        .gap_1p5()
        .p_2()
        .rounded(px(4.0))
        .bg(rgb(theme::CANVAS))
}

impl Inspector {
    pub(super) fn zooms(&self, subject: &Subject, cx: &mut Context<Self>) -> Div {
        let picking = self.zoomer.read(cx).picking();
        let is_following = self.zoomer.read(cx).is_following();
        let clip = subject.clip;
        let mut cards = vec![];
        for (i, zoom) in clip.zooms.iter().enumerate() {
            let part = |part| Number::Zoom(i, part);
            let remove = Button::new(("remove-zoom", i))
                .ghost()
                .xsmall()
                .icon(IconName::Close)
                .tooltip("Remove the zoom")
                .accessibility_label(format!("Remove zoom {}", i + 1))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let remove = |t: &mut Timeline, id: &str| t.remove_zoom(id, i);
                    this.change("Remove zoom", remove, cx);
                }));
            let pick = |id: &'static str, label: &'static str, tip, what: Picking| {
                choice(Button::new((id, i)), picking == Some(what))
                    .xsmall()
                    .label(label)
                    .tooltip(tip)
                    .accessibility_label(format!("{label}, zoom {}", i + 1))
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle_picking(what, cx)))
            };
            let aim = zoom.track.is_none().then(|| {
                pick(
                    "aim-zoom",
                    "Aim",
                    "Click in the preview where it should go",
                    Picking::Target(i),
                )
            });
            let follow = match zoom.track {
                None => "Follow...",
                Some(_) => "Follow again...",
            };
            let follow = pick(
                "follow-zoom",
                follow,
                "Point at something in the preview that the zoom stays on",
                Picking::Object(Some(i)),
            );
            let name = match zoom.track {
                Some(_) => format!("Zoom {}, follows an object", i + 1),
                None => format!("Zoom {}", i + 1),
            };
            cards.push(
                card()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(caption(name))
                            .child(remove),
                    )
                    .child(self.pair(part(ZoomNumber::Start), part(ZoomNumber::End)))
                    .child(self.pair(part(ZoomNumber::RampIn), part(ZoomNumber::RampOut)))
                    .children(self.rows(&[
                        part(ZoomNumber::Scale),
                        part(ZoomNumber::X),
                        part(ZoomNumber::Y),
                        part(ZoomNumber::Fill),
                        part(ZoomNumber::Smoothing),
                    ]))
                    .child(
                        div()
                            .flex()
                            .gap_1()
                            .children(aim)
                            .child(follow.disabled(is_following)),
                    )
                    .children(self.sharpness(subject, zoom, i, cx)),
            );
        }
        for (i, made) in clip.hotspot_zooms().into_iter().enumerate() {
            let zoom = made.zoom;
            if zoom.end <= 0.0 || zoom.start >= clip.duration() {
                continue;
            }
            let from = match made.hotspots.as_slice() {
                [_] => "From a hotspot".to_string(),
                all => format!("From {} hotspots", all.len()),
            };
            let words = format!(
                "{from}: {} to {}, {}",
                seconds(zoom.start.max(0.0)),
                seconds(zoom.end.min(clip.duration())),
                Number::Speed.text(zoom.scale),
            );
            let number = clip.zooms.len() + i;
            cards.push(
                card()
                    .child(caption(words))
                    .children(self.sharpness(subject, &zoom, number, cx)),
            );
        }
        let add = Button::new("add-zoom")
            .outline()
            .xsmall()
            .icon(IconName::Plus)
            .label("Zoom at the playhead")
            .on_click(cx.listener(|this, _, _, cx| this.add_zoom(cx)));
        let object = Picking::Object(None);
        let follow = choice(Button::new("follow-object"), picking == Some(object))
            .xsmall()
            .label("Follow...")
            .accessibility_label("Follow an object")
            .tooltip("From the playhead on, stay on something that moves")
            .disabled(is_following)
            .on_click(cx.listener(move |this, _, _, cx| this.toggle_picking(object, cx)));
        section("Zooms")
            .children(cards)
            .child(div().flex().gap_1().child(add).child(follow))
            .children(self.jobs(subject, |task| *task == Task::Following, cx))
    }

    fn toggle_picking(&mut self, what: Picking, cx: &mut Context<Self>) {
        self.zoomer.update(cx, |z, cx| {
            if z.picking() == Some(what) {
                z.stop_picking(cx);
            } else {
                z.pick(what, cx);
            }
        });
    }

    fn add_zoom(&mut self, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let at = open.player.position();
        let add = |t: &mut Timeline, id: &str| {
            let clip = t.clip(id).ok_or(EditError::ClipNotFound)?;
            let zoom = Zoom::around(at - clip.start, clip);
            t.add_zoom(id, zoom).map(drop)
        };
        self.change("Add zoom", add, cx);
    }

    /// Whether a zoom was made sharper, and the buttons for that.
    fn sharpness(
        &self,
        subject: &Subject,
        zoom: &Zoom,
        number: usize,
        cx: &mut Context<Self>,
    ) -> Vec<Div> {
        if zoom.scale <= 1.0 {
            return vec![];
        }
        let is_this = |task: &Task| matches!(task, Task::Sharpening(z) if z == zoom);
        let is_working = self.has_job(subject, is_this, cx);
        let mut parts = vec![];
        let copy = subject.timeline.sharp_copy(&subject.clip.id, zoom);
        let wanted = zoom.clone();
        if copy.is_some() {
            let remove = Button::new(("unsharpen", number))
                .ghost()
                .xsmall()
                .label("Use the usual picture")
                .on_click(cx.listener(move |this, _, _, cx| {
                    let wanted = wanted.clone();
                    let remove = move |t: &mut Timeline, id: &str| t.remove_sharp_copy(id, &wanted);
                    this.change("Use the usual picture", remove, cx);
                }));
            parts.push(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(note(theme::GO_HOVER, "Made sharper"))
                    .child(remove),
            );
        } else if !is_working {
            let sharpen = Button::new(("sharpen", number))
                .outline()
                .xsmall()
                .label("Make sharper")
                .tooltip("SeedVR2 in ComfyUI adds detail. This takes minutes, so do it last")
                .on_click(cx.listener(move |this, _, _, cx| {
                    let wanted = wanted.clone();
                    this.zoomer.update(cx, |z, cx| z.sharpen(wanted, cx));
                }));
            parts.push(div().flex().child(sharpen));
        }
        parts.extend(self.jobs(subject, is_this, cx));
        parts
    }

    /// The jobs for the clip, as far as `is_wanted`.
    fn jobs_for<'a>(
        &'a self,
        subject: &Subject,
        is_wanted: impl Fn(&Task) -> bool,
        cx: &'a Context<Self>,
    ) -> Vec<&'a Job> {
        let open = self.session.read(cx).open.as_ref();
        let Some(project) = open.map(|o| &o.id) else {
            return vec![];
        };
        let jobs = self.zoomer.read(cx).jobs_of(project, &subject.clip.id);
        jobs.filter(|j| is_wanted(&j.task)).collect()
    }

    fn has_job(
        &self,
        subject: &Subject,
        is_wanted: impl Fn(&Task) -> bool,
        cx: &Context<Self>,
    ) -> bool {
        let jobs = self.jobs_for(subject, is_wanted, cx);
        jobs.into_iter().any(Job::is_working)
    }

    /// How far things are that take a while, and what came of them.
    fn jobs(
        &self,
        subject: &Subject,
        is_wanted: impl Fn(&Task) -> bool,
        cx: &Context<Self>,
    ) -> Vec<Div> {
        let jobs = self.jobs_for(subject, is_wanted, cx);
        let show = |job: &Job| {
            let number = job.number;
            let (color, label) = match job.state {
                State::Working(_) => (theme::MUTED, "Stop"),
                State::Failed(_) => (theme::PLAYHEAD, "Close"),
                State::Noted(_) => (theme::MUTED, "Close"),
            };
            let button = Button::new(("stop-zoom-job", number))
                .ghost()
                .xsmall()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.zoomer.update(cx, |z, cx| z.stop(number, cx));
                }));
            div()
                .flex()
                .items_center()
                .gap_2()
                .when(job.is_working(), |row| row.child(Spinner::new().xsmall()))
                .child(note(color, job.in_words()).flex_1().min_w_0())
                .child(button)
        };
        jobs.into_iter().map(show).collect()
    }

    pub(super) fn hotspots(&self, subject: &Subject, cx: &mut Context<Self>) -> Div {
        let clip = subject.clip;
        let (picking, chosen, next) = {
            let zoomer = self.zoomer.read(cx);
            (zoomer.picking(), zoomer.spot(&clip.id), zoomer.kind)
        };
        let plays = clip.hotspots.iter().enumerate();
        let plays = plays.filter(|(_, spot)| clip.plays_hotspot(spot));
        // In the order they are seen, also in a clip that plays backwards.
        let mut plays: Vec<_> = plays
            .map(|(i, spot)| (clip.source_to_local(spot.time), i, spot))
            .collect();
        plays.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut list = vec![];
        for (time, i, spot) in plays {
            let is_chosen = chosen == Some(i);
            list.push(self.spot_row(clip, spot, i, time, is_chosen, cx));
            if is_chosen {
                list.push(self.spot_editor(spot, i, cx));
            }
        }
        let is_placing = picking == Some(Picking::Hotspots);
        let place = choice(Button::new("place-hotspots"), is_placing)
            .xsmall()
            .label(if is_placing { "Done" } else { "Place..." })
            .accessibility_label("Place hotspots")
            .tooltip("Click in the preview where something happens")
            .on_click(cx.listener(|this, _, _, cx| this.toggle_picking(Picking::Hotspots, cx)));
        let finding = |task: &Task| *task == Task::Finding;
        let find = Button::new("find-hotspots")
            .outline()
            .xsmall()
            .label("Find in the recording")
            .tooltip("Finds clicks, typing and scrolling in a recording of a screen")
            .disabled(self.has_job(subject, finding, cx))
            .on_click(cx.listener(|this, _, _, cx| this.zoomer.update(cx, |z, cx| z.find(cx))));
        let kinds = is_placing.then(|| {
            options("Marks").children(self.kinds("new-kind", next, cx, |this, kind, cx| {
                this.zoomer.update(cx, |z, cx| {
                    z.kind = kind;
                    cx.notify();
                });
            }))
        });
        section("Hotspots")
            .when(clip.hotspots.is_empty(), |s| {
                s.child(caption(
                    "Mark where something happens, and zooms follow on their own",
                ))
            })
            .children(list)
            .child(div().flex().gap_1().child(place).child(find))
            .children(kinds)
            .children(self.jobs(subject, finding, cx))
    }

    /// A button for each kind of hotspot.
    fn kinds(
        &self,
        id: &'static str,
        now: HotspotKind,
        cx: &mut Context<Self>,
        choose: impl Fn(&mut Self, HotspotKind, &mut Context<Self>) + Copy + 'static,
    ) -> Vec<Button> {
        let kinds = HotspotKind::ALL.into_iter().enumerate();
        let button = |(i, kind): (usize, HotspotKind)| {
            choice(Button::new((id, i)), kind == now)
                .xsmall()
                .label(match kind {
                    HotspotKind::Scroll => "Scroll",
                    HotspotKind::Look => "Look",
                    _ => kind.name(),
                })
                .on_click(cx.listener(move |this, _, _, cx| choose(this, kind, cx)))
        };
        kinds.map(button).collect()
    }

    fn spot_row(
        &self,
        clip: &Clip,
        spot: &Hotspot,
        index: usize,
        time: f64,
        is_chosen: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let name = match spot.name.is_empty() {
            true => spot.kind.name(),
            false => spot.name.as_str(),
        };
        let words = format!("{name} at {}", seconds(time));
        let words = if spot.off { words + ", off" } else { words };
        let dot = div()
            .flex_none()
            .size(px(8.0))
            .rounded_full()
            .bg(rgb(theme::hotspot(spot.kind)));
        let (id, start) = (clip.id.clone(), clip.start);
        let row = div()
            .id(("hotspot", index))
            .role(gpui_kit::accesskit::Role::Button)
            .aria_label(SharedString::from(words.clone()))
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap_2()
            .px_2()
            .py_1()
            .rounded(px(4.0))
            .cursor_pointer()
            .when(is_chosen, |row| row.bg(rgb(theme::RAISED)))
            .hover(|row| row.bg(rgb(theme::RAISED)))
            .child(dot)
            .child(div().truncate().text_xs().child(words))
            .on_click(cx.listener(move |this, _, _, cx| {
                let chosen = (!is_chosen).then_some(index);
                this.zoomer
                    .update(cx, |z, cx| z.choose_spot(&id, chosen, cx));
                if chosen.is_some() {
                    this.session.update(cx, |s, cx| s.go_to(start + time, cx));
                }
            }))
            .test_support();
        let remove = Button::new(("remove-hotspot", index))
            .ghost()
            .xsmall()
            .icon(IconName::Close)
            .tooltip("Remove the hotspot")
            .accessibility_label(format!("Remove hotspot {}", index + 1))
            .on_click(cx.listener(move |this, _, _, cx| {
                let remove = |t: &mut Timeline, id: &str| t.remove_hotspot(id, index);
                this.change("Remove hotspot", remove, cx);
            }));
        div().flex().items_center().gap_1().child(row).child(remove)
    }

    fn spot_editor(&self, spot: &Hotspot, index: usize, cx: &mut Context<Self>) -> Div {
        let part = |part| Number::Spot(index, part);
        let kinds = self.kinds("spot-kind", spot.kind, cx, move |this, kind, cx| {
            this.change_spot(index, move |h, _| h.become_kind(kind), cx);
        });
        let zooms = Checkbox::new("spot-zooms")
            .label("Zoom here")
            .xsmall()
            .checked(!spot.off)
            .on_click(cx.listener(move |this, on: &bool, _, cx| {
                let off = !*on;
                this.change_spot(index, move |h, _| h.off = off, cx);
            }));
        card()
            .child(div().flex().gap_1().children(kinds))
            .children(self.rows(&[part(SpotNumber::Time), part(SpotNumber::Scale)]))
            .child(self.pair(part(SpotNumber::Before), part(SpotNumber::After)))
            .child(self.pair(part(SpotNumber::RampIn), part(SpotNumber::RampOut)))
            .children(self.rows(&[part(SpotNumber::X), part(SpotNumber::Y)]))
            .child(zooms)
    }

    fn change_spot(
        &mut self,
        index: usize,
        change: impl FnOnce(&mut Hotspot, &Clip),
        cx: &mut Context<Self>,
    ) {
        let Some(ave_core::effects::EffectOwner::Clip(id)) = self.target.clone() else {
            return;
        };
        self.zoomer.update(cx, |z, cx| {
            z.change_spot("Change hotspot", &id, index, change, cx);
        });
    }
}

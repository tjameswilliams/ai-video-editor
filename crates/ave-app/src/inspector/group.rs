//! The panel when several clips are selected: what they have in common, and
//! changes to all of them at once.

use ave_core::edit::EditError;
use ave_core::model::{Clip, Id, Placement, Timeline, TrackKind};
use ave_core::settings::ClipSetting;
use gpui_kit::component::button::Button;
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::{Disableable, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Div, FontWeight, div};

use super::{Inspector, Number, ROTATIONS, SPEEDS, Subject, options, section};
use crate::layout::clock;
use crate::menus::{cannot_join, fill_all, set_all};
use crate::session::OpenProject;
use crate::widgets::{caption, choice};

/// Shown for a number that is not the same for all of them.
pub const MIXED: f64 = f64::INFINITY;

/// The selected clips that can be changed, if several things are selected.
/// Locked sound is changed through its video.
pub fn group(open: &OpenProject) -> Vec<Id> {
    if open.selected.len() < 2 {
        return vec![];
    }
    let can = |id: &&Id| {
        let subject = Subject::find(&open.timeline, id);
        subject.is_some_and(|s| !s.track.locked && s.clip.leader().is_none())
    };
    open.selected.iter().filter(can).cloned().collect()
}

fn subjects<'a>(timeline: &'a Timeline, group: &[Id]) -> Vec<Subject<'a>> {
    let found = group.iter().filter_map(|id| Subject::find(timeline, id));
    found.collect()
}

/// The numbers that make sense for all the clips, with the value that they share.
pub fn numbers(open: &OpenProject, group: &[Id]) -> Vec<(Number, f64)> {
    const SHARED: [Number; 9] = [
        Number::Volume,
        Number::Speed,
        Number::RampIn,
        Number::RampOut,
        Number::FadeIn,
        Number::FadeOut,
        Number::Size,
        Number::X,
        Number::Y,
    ];
    let all = subjects(&open.timeline, group);
    let each: Vec<_> = all
        .iter()
        .map(|s| s.numbers(open.shape(s.clip), None))
        .collect();
    let shared = SHARED.into_iter().filter_map(|number| {
        let of = |numbers: &Vec<(Number, f64)>| {
            let found = numbers.iter().find(|(n, _)| *n == number);
            found.map(|(_, value)| *value)
        };
        let values: Option<Vec<f64>> = each.iter().map(of).collect();
        let values = values?;
        let first = *values.first()?;
        let is_same = values.iter().all(|v| (v - first).abs() < 1e-6);
        Some((number, if is_same { first } else { MIXED }))
    });
    shared.collect()
}

impl Inspector {
    fn set_group(&mut self, label: &str, setting: ClipSetting, cx: &mut Context<Self>) {
        self.change_group(label, |t, ids| set_all(t, ids, setting), cx);
    }

    fn change_group(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut Timeline, &[Id]) -> Result<(), EditError>,
        cx: &mut Context<Self>,
    ) {
        let group = self.group.clone();
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| change(t, &group), cx);
        });
    }

    pub(super) fn several(&self, open: &OpenProject, cx: &Context<Self>) -> Div {
        let page = div().p_3().flex().flex_col().gap_4();
        let timeline = &open.timeline;
        let all = subjects(timeline, &self.group);
        let count = open.selected.len();
        let length: f64 = all.iter().map(|s| s.clip.duration()).sum();
        let graphics = open.selected.iter();
        let graphics = graphics.filter(|id| timeline.overlay(id).is_some());
        let graphics = graphics.count();
        let title = match graphics {
            0 => format!("{count} clips"),
            n if n == count => format!("{n} graphics"),
            1 => format!("{} clips and 1 graphic", count - 1),
            n => format!("{} clips and {n} graphics", count - n),
        };
        let mut header = div()
            .flex()
            .flex_col()
            .gap_1()
            .child(div().font_weight(FontWeight::MEDIUM).child(title));
        if all.is_empty() {
            let hint = match graphics == count {
                true => "Select a single graphic to change its settings",
                false => "None of them can be changed here. Unlock the track first",
            };
            return page.child(header.child(caption(hint)));
        }
        header = header.child(caption(format!("{} in all", clock(length))));
        if all.len() + graphics < count {
            header = header.child(caption("Locked ones stay as they are"));
        }
        if all.len() > 1 && graphics == 0 {
            let problem = cannot_join(open, &open.selected);
            let is_free = !self.works.read(cx).has(&open.selected);
            let can = problem.is_none() && is_free;
            let tip = match problem {
                Some(problem) => problem.to_string(),
                None => "Make one clip out of them (Command J)".into(),
            };
            let of = open.selected.clone();
            header = header.child(
                div().flex().child(
                    Button::new("join-clips")
                        .outline()
                        .xsmall()
                        .label("Join clips")
                        .tooltip(tip)
                        .disabled(!can)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.works.update(cx, |w, cx| w.join(of.clone(), cx));
                        })),
                ),
            );
        }

        let has = |number: Number| self.fields.iter().any(|f| f.number == number);
        let value = |number: Number| {
            let field = self.fields.iter().find(|f| f.number == number);
            field.map(|f| f.value)
        };
        let presets: Vec<_> = SPEEDS
            .iter()
            .enumerate()
            .map(|(i, &speed)| {
                let is_now = value(Number::Speed) == Some(speed);
                choice(Button::new(("preset", i)), is_now)
                    .xsmall()
                    .label(Number::Speed.text(speed))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.set(Number::Speed, speed, window, cx);
                    }))
            })
            .collect();
        let are_videos = all.iter().all(|s| s.track.kind == TrackKind::Video);
        page.child(header)
            .when(has(Number::Volume), |p| {
                p.child(section("Sound").children(self.rows(&[Number::Volume])))
            })
            .when(has(Number::Speed), |p| {
                p.child(
                    section("Speed")
                        .children(self.rows(&[Number::Speed]))
                        .child(div().flex().gap_1().children(presets))
                        .children(self.rows(&[Number::RampIn, Number::RampOut])),
                )
            })
            .child(section("Fades").children(self.rows(&[Number::FadeIn, Number::FadeOut])))
            .when(are_videos, |p| p.child(self.pictures(&all, cx)))
    }

    /// What can be set about the pictures of several clips.
    fn pictures(&self, all: &[Subject], cx: &Context<Self>) -> Div {
        let every = |is: &dyn Fn(&Clip) -> bool| all.iter().all(|s| is(s.clip));
        let flips = [
            (
                "flip-h",
                "Horizontal",
                every(&|c| c.flip_h),
                ClipSetting::FlipH as fn(bool) -> ClipSetting,
            ),
            (
                "flip-v",
                "Vertical",
                every(&|c| c.flip_v),
                ClipSetting::FlipV,
            ),
        ];
        let flips = flips.map(|(id, label, on, setting)| {
            choice(Button::new(id), on)
                .xsmall()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_group("Flip", setting(!on), cx);
                }))
        });
        let turns: Vec<_> = ROTATIONS
            .iter()
            .enumerate()
            .map(|(i, &(label, rotation))| {
                choice(Button::new(("turn", i)), every(&|c| c.rotation == rotation))
                    .xsmall()
                    .label(label)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.set_group("Rotate", ClipSetting::Rotation(rotation), cx);
                    }))
            })
            .collect();
        let fit = choice(
            Button::new("fit-frame"),
            every(&|c| c.placement == Placement::FULL),
        )
        .xsmall()
        .label("Fit")
        .tooltip("Show the whole pictures")
        .on_click(cx.listener(|this, _, _, cx| {
            this.set_group("Change size", ClipSetting::Placement(Placement::FULL), cx);
        }));
        let fill = Button::new("fill-frame")
            .outline()
            .xsmall()
            .label("Fill")
            .tooltip("Cover the whole frame")
            .on_click(cx.listener(|this, _, _, cx| {
                let open = this.session.read(cx).open.as_ref();
                let media = open.map_or(vec![], |o| o.media.clone());
                this.change_group("Change size", |t, ids| fill_all(t, &media, ids), cx);
            }));
        section("Picture")
            .children(self.rows(&[Number::Size, Number::X, Number::Y]))
            .child(options("Frame").child(fit).child(fill))
            .child(options("Rotate").children(turns))
            .child(options("Flip").children(flips))
            .when(all.iter().all(Subject::plays), |s| {
                s.child(
                    Checkbox::new("reverse")
                        .label("Play backwards (sound stays forwards)")
                        .xsmall()
                        .checked(every(&|c| c.reverse))
                        .on_click(cx.listener(|this, on: &bool, _, cx| {
                            this.set_group("Reverse", ClipSetting::Reverse(*on), cx);
                        })),
                )
            })
    }
}

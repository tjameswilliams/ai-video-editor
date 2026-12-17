//! The panel for a track: its name, how loud it is, its place, what can be done
//! with everything on it, and its effects.

use ave_core::edit::EditError;
use ave_core::effects::EffectOwner;
use ave_core::model::{Id, Placement, Timeline, TrackKind};
use ave_core::settings::ClipSetting;
use ave_core::tracks::TrackSetting;
use ave_tools::Where;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{Context, Div, Entity, SharedString, Subscription, Window, div};

use super::{Event, Inspector, Number, options, section};
use crate::menus::{clips_of, fill_all, set_all};
use crate::widgets::caption;

/// The field with the name of a track.
pub struct NameField {
    track: Id,
    /// The name when the field was last brought up to date.
    name: String,
    input: Entity<InputState>,
    _subscriptions: [Subscription; 2],
}

impl Inspector {
    /// Makes the field show the name of the track whose settings are shown.
    pub(super) fn refresh_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let track = match (&self.target, open) {
            (Some(EffectOwner::Track(id)), Some(open)) => {
                let mut tracks = open.timeline.tracks.iter();
                tracks.find(|t| t.id == *id)
            }
            _ => None,
        };
        let Some((id, name)) = track.map(|t| (t.id.clone(), t.name.clone())) else {
            self.name = None;
            return;
        };
        match &mut self.name {
            Some(field) if field.track == id => {
                if field.name != name {
                    let text = SharedString::from(name.clone());
                    field.name = name;
                    field
                        .input
                        .update(cx, |i, cx| i.set_value(text, window, cx));
                }
            }
            _ => {
                let start = name.clone();
                let input = cx.new(|cx| InputState::new(window, cx).default_value(start));
                let typed = |this: &mut Self,
                             _: &Entity<InputState>,
                             event: &InputEvent,
                             window: &mut Window,
                             cx: &mut Context<Self>| match event {
                    InputEvent::PressEnter { .. } => {
                        this.commit_name(window, cx);
                        this.window_focus.focus(window, cx);
                    }
                    InputEvent::Blur => this.commit_name(window, cx),
                    _ => {}
                };
                self.name = Some(NameField {
                    track: id,
                    name,
                    _subscriptions: [
                        cx.subscribe_in(&input, window, typed),
                        cx.observe(&input, |_, _, cx| cx.notify()),
                    ],
                    input,
                });
            }
        }
    }

    /// Gives the track the name that was typed, or puts back the one it has.
    pub(super) fn commit_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(field) = &self.name else { return };
        let typed = field.input.read(cx).value().trim().to_string();
        if typed == field.name {
            return;
        }
        if typed.is_empty() {
            self.put_back_name(window, cx);
            return;
        }
        let id = field.track.clone();
        self.session.update(cx, |s, cx| {
            let rename = |t: &mut Timeline| t.set_track(&id, TrackSetting::Name(typed));
            s.edit("Rename track", rename, cx);
        });
    }

    pub(super) fn put_back_name(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(field) = &self.name {
            let name = SharedString::from(field.name.clone());
            field
                .input
                .update(cx, |i, cx| i.set_value(name, window, cx));
        }
    }

    /// Makes one change to the track whose settings are shown.
    fn change_track(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut Timeline, &str) -> Result<(), EditError>,
        cx: &mut Context<Self>,
    ) {
        let Some(EffectOwner::Track(id)) = self.target.clone() else {
            return;
        };
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| change(t, &id), cx);
        });
    }

    pub(super) fn track(&self, timeline: &Timeline, id: &str, cx: &mut Context<Self>) -> Div {
        let mut tracks = timeline.tracks.iter().enumerate();
        let Some((index, track)) = tracks.find(|(_, t)| t.id == *id) else {
            return div();
        };
        let can = !track.locked;
        let has_clips = can && !track.clips.is_empty();
        let step = |id: &'static str, icon: IconName, tip: &'static str, to: Option<usize>| {
            Button::new(id)
                .ghost()
                .xsmall()
                .icon(icon)
                .tooltip(tip)
                .accessibility_label(tip)
                .disabled(to.is_none())
                .on_click(cx.listener(move |this, _, _, cx| {
                    let to = to.unwrap_or_default();
                    this.change_track("Move track", |t, id| t.move_track(id, to), cx);
                }))
        };
        let down = Some(index + 1).filter(|to| *to < timeline.tracks.len());
        let name = self.name.as_ref().map(|field| {
            Input::new(&field.input)
                .id("track-name-field")
                .aria_label("Name of the track")
                .small()
        });
        let header = div()
            .flex()
            .flex_col()
            .gap_1()
            .child(caption(match track.kind {
                TrackKind::Video => "Video track",
                TrackKind::Audio => "Sound track",
                TrackKind::Graphics => "Graphics track",
            }))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_1()
                    .child(div().flex_1().min_w_0().children(name))
                    .child(step(
                        "track-up",
                        IconName::ChevronUp,
                        "Move the track up",
                        index.checked_sub(1),
                    ))
                    .child(step(
                        "track-down",
                        IconName::ChevronDown,
                        "Move the track down",
                        down,
                    )),
            );
        let button = |id: &'static str, label: &'static str, tip: &'static str, can: bool| {
            Button::new(id)
                .outline()
                .xsmall()
                .label(label)
                .tooltip(tip)
                .disabled(!can)
        };
        let all = button(
            "track-select",
            "Select all",
            "Select everything on the track",
            can && !(track.clips.is_empty() && track.overlays.is_empty()),
        )
        .on_click(cx.listener({
            let id = track.id.clone();
            move |this, _, _, cx| {
                this.session.update(cx, |s, cx| s.select_all(Some(&id), cx));
            }
        }));
        let delete = button(
            "track-delete",
            "Delete track",
            "Delete the track with everything on it",
            can,
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.change_track("Delete track", Timeline::delete_track, cx);
        }));
        let gaps = button(
            "track-gaps",
            "Close gaps",
            "Put the clips end to end from the start",
            has_clips,
        )
        .on_click(cx.listener(|this, _, _, cx| {
            this.change_track("Close gaps", |t, id| t.close_gaps(id, Some(0.0)), cx);
        }));
        let silence = button(
            "track-silence",
            "Remove silence...",
            "Take out pauses, and move all tracks along",
            has_clips,
        )
        .on_click(cx.listener({
            let id = track.id.clone();
            move |_, _, _, cx| cx.emit(Event::Silence(Where::Track(id.clone())))
        }));
        let clips = div().flex().flex_wrap().gap_1().child(all);
        let clips = match track.kind {
            TrackKind::Graphics => clips,
            _ => clips.child(gaps).child(silence),
        };

        let page = div()
            .p_3()
            .flex()
            .flex_col()
            .gap_4()
            .child(header)
            .when(track.kind != TrackKind::Graphics, |p| {
                p.child(section("Sound").children(self.rows(&[Number::Volume])))
            })
            .child(section("Everything on it").child(clips.child(delete)));
        if track.kind != TrackKind::Video {
            return page;
        }
        let (fit, fill) = (clips_of(track), clips_of(track));
        let pictures = options("Pictures")
            .child(
                button("track-fit", "Fit", "Show the whole pictures", has_clips).on_click(
                    cx.listener(move |this, _, _, cx| {
                        let whole = ClipSetting::Placement(Placement::FULL);
                        this.change_track("Fit pictures", |t, _| set_all(t, &fit, whole), cx);
                    }),
                ),
            )
            .child(
                button("track-fill", "Fill", "Cover the whole frame", has_clips).on_click(
                    cx.listener(move |this, _, _, cx| {
                        let open = this.session.read(cx).open.as_ref();
                        let media = open.map_or(vec![], |o| o.media.clone());
                        let change = |t: &mut Timeline, _: &str| fill_all(t, &media, &fill);
                        this.change_track("Fill the frame", change, cx);
                    }),
                ),
            );
        let page = page.child(pictures);
        if track.locked {
            return page.child(caption("Unlock the track to change its effects"));
        }
        page.child(
            div()
                .flex()
                .flex_col()
                .gap_3()
                .child(caption("These effects apply to every clip on the track"))
                .child(self.effects(timeline, &EffectOwner::Track(track.id.clone()), cx)),
        )
    }
}

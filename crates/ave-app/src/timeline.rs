//! The timeline panel: tracks, clips, the ruler and the playhead.

use std::sync::Arc;

use ave_core::edit::Edge;
use ave_core::effects::EffectKind;
use ave_core::markers::USUAL_COLOR;
use ave_core::model::{Clip, Id, Overlay, Timeline, Track, TrackKind};
use ave_core::scenes::{Scene, Scenes};
use ave_core::time::SpeedProfile;
use ave_graphics::graphic_of;
use ave_graphics::script::NAME;
use ave_tools::Where;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::menu::{ContextMenuExt, PopupMenu};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::{IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    Anchor, AnyElement, App, BorderStyle, Bounds, ContentMask, Context, Corners, CursorStyle,
    Entity, EventEmitter, FocusHandle, HitboxBehavior, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, PathBuilder, Pixels, Point, Rgba, ScrollEvent, SharedString, Subscription,
    TestSupportExt, TextAlign, TextRun, Window, anchored, canvas, deferred, div, fill, img, point,
    px, quad, rgb, size,
};

use crate::layout::{
    FLAG, Hit, NAMES, RULER, View, clock, row_height, short_clock, snap, snap_points,
};
use crate::marker_form::{self, MarkerForm, on_screen};
use crate::menus::{self, Hands};
use crate::previews::{Film, Previews, Wave};
use crate::session::{Session, frame_start};
use crate::theme::{self, faded};
use crate::viewer::Viewer;
use crate::works::Works;

/// Pixels the pointer must travel before a click becomes a drag.
const SLACK: f64 = 3.0;
/// Pixels within which a dragged clip jumps to something it can line up with.
const SNAP: f64 = 8.0;
/// Space for a clip's name above what is in it.
const TITLE: Pixels = px(15.0);
const ROUND: Pixels = px(4.0);
/// The largest height and width of the picture shown above the pointer.
const LOOK: Pixels = px(90.0);
const LOOK_WIDEST: Pixels = px(200.0);

pub enum Event {
    /// People want to take silence out of something.
    Silence(Where),
}

impl EventEmitter<Event> for TimelinePanel {}

pub struct TimelinePanel {
    session: Entity<Session>,
    works: Entity<Works>,
    viewer: Entity<Viewer>,
    pub previews: Entity<Previews>,
    view: View,
    /// Where the panel is in the window.
    origin: Point<Pixels>,
    pointer: Option<Hit>,
    /// Where the playhead was last drawn.
    position: f64,
    pointer_at: (f64, f64),
    drag: Option<Drag>,
    /// Changes one marker.
    form: Option<(Entity<MarkerForm>, Subscription)>,
    /// Where the keys go when the form is done.
    window_focus: FocusHandle,
    /// Whether dragged clips line up with others.
    pub snapping: bool,
    zoom: Entity<SliderState>,
    /// The project the view was last fitted to.
    fitted: Option<Id>,
    _subscriptions: Vec<Subscription>,
}

enum Drag {
    Playhead,
    Marker {
        id: Id,
        /// Where the pointer went down, from the left.
        from: f64,
        /// Where the marker would be if the pointer were let go now, and the
        /// timeline with that.
        to: Option<(f64, Arc<Timeline>)>,
        guide: Option<f64>,
    },
    Clip {
        id: Id,
        /// What else is selected and moves along.
        others: Vec<Id>,
        edge: Option<Edge>,
        /// Where the pointer went down.
        from: (f64, f64),
        /// Seconds between the pointer and what it holds.
        offset: f64,
        /// What the timeline would look like if the pointer were let go now.
        result: Option<Arc<Timeline>>,
        change: Option<Change>,
        /// The time that an edge is lined up with.
        guide: Option<f64>,
    },
}

#[derive(Clone)]
enum Change {
    Trim(Edge, f64),
    Move {
        to: f64,
        track: Option<Id>,
        ripple: bool,
    },
    /// Several at once, by so much.
    Together(Vec<Id>, f64),
}

impl Change {
    fn label(&self) -> &'static str {
        match self {
            Self::Trim(..) => "Trim",
            Self::Move { .. } | Self::Together(..) => "Move",
        }
    }

    fn apply(&self, id: &str, timeline: &mut Timeline) -> Result<f64, ave_core::edit::EditError> {
        let graphic = timeline.overlay(id).is_some();
        match self {
            Self::Together(ids, by) => timeline.move_together(ids, *by),
            Self::Trim(edge, to) if graphic => timeline.trim_overlay(id, *edge, *to),
            Self::Move { to, track, .. } if graphic => {
                timeline.move_overlay(id, *to, track.as_deref())
            }
            Self::Trim(edge, to) => timeline.trim(id, *edge, *to),
            Self::Move { to, track, ripple } => {
                timeline.move_clip(id, *to, track.as_deref(), *ripple)
            }
        }
    }
}

impl TimelinePanel {
    pub fn new(
        session: Entity<Session>,
        works: Entity<Works>,
        viewer: Entity<Viewer>,
        window_focus: FocusHandle,
        cx: &mut Context<Self>,
    ) -> Self {
        let zoom = cx.new(|_| {
            // Doublings, so that each step of the slider feels the same.
            SliderState::new()
                .min(-1.0)
                .max(9.2)
                .step(0.05)
                .default_value(5.6)
        });
        let previews = cx.new(|cx| Previews::new(session.clone(), cx));
        let subscriptions = vec![
            cx.observe(&session, |this, session, cx| {
                // Undo can take the marker away that is being changed.
                let open = session.read(cx).open.as_ref();
                this.form.take_if(|(form, _)| {
                    let marker = &form.read(cx).marker;
                    open.is_none_or(|o| o.timeline.marker(marker).is_none())
                });
                cx.notify();
            }),
            cx.observe(&previews, |_, _, cx| cx.notify()),
            cx.observe(&viewer, |_, _, cx| cx.notify()),
            cx.subscribe(&zoom, |this, _, event: &SliderEvent, cx| {
                if let SliderEvent::Change(value) = event {
                    let zoom = 2f64.powf(f64::from(value.start()));
                    this.zoom_around_playhead(zoom, cx);
                }
            }),
        ];
        Self {
            session,
            works,
            viewer,
            previews,
            view: View::default(),
            origin: Point::default(),
            pointer: None,
            position: 0.0,
            pointer_at: (0.0, 0.0),
            drag: None,
            form: None,
            window_focus,
            snapping: true,
            zoom,
            fitted: None,
            _subscriptions: subscriptions,
        }
    }

    pub fn fit(&mut self, cx: &mut Context<Self>) {
        if let Some(open) = &self.session.read(cx).open {
            self.view.fit(&open.timeline.clone());
            cx.notify();
        }
    }

    fn zoom_around_playhead(&mut self, zoom: f64, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let playhead = self.view.x_of(open.player.position());
        let middle = NAMES + (self.view.size.0 - NAMES) / 2.0;
        let seen = (NAMES..self.view.size.0).contains(&playhead);
        self.view
            .zoom_around(if seen { playhead } else { middle }, zoom);
        self.view.limit(&open.timeline.clone());
        cx.notify();
    }

    /// The zoom slider, for the bar above the panel.
    pub fn zoom_slider(&self) -> Slider {
        Slider::new(&self.zoom).accessibility_label("Timeline zoom")
    }

    fn inside(&self, at: Point<Pixels>) -> (f64, f64) {
        let at = at - self.origin;
        (f64::from(at.x), f64::from(at.y))
    }

    fn timeline(&self, cx: &App) -> Option<Arc<Timeline>> {
        if let Some(
            Drag::Clip {
                result: Some(result),
                ..
            }
            | Drag::Marker {
                to: Some((_, result)),
                ..
            },
        ) = &self.drag
        {
            return Some(result.clone());
        }
        Some(self.session.read(cx).open.as_ref()?.timeline.clone())
    }

    /// Marks the playhead's moment. If it has a marker, that can be changed.
    pub fn add_marker(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let time = frame_start(&open.timeline, open.player.position());
        let mut markers = open.timeline.markers.iter();
        let here = markers.find(|m| frame_start(&open.timeline, m.time) == time);
        if let Some(id) = here.map(|m| m.id.clone()) {
            self.show_marker(&id, window, cx);
            return;
        }
        self.session.update(cx, |s, cx| {
            s.edit("Add marker", |t| t.add_marker(time, "", USUAL_COLOR), cx);
        });
    }

    /// Goes to the next marker, or with `back` to the one before.
    pub fn go_to_marker(&mut self, back: bool, cx: &mut Context<Self>) {
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let timeline = &open.timeline;
        let now = frame_start(timeline, open.player.position());
        let mut times = timeline.markers.iter().map(|m| m.time);
        let start = |time: &f64| frame_start(timeline, *time);
        let found = match back {
            true => times.rfind(|t| start(t) < now),
            false => times.find(|t| start(t) > now),
        };
        if let Some(time) = found {
            self.session.update(cx, |s, cx| s.seek(time, cx));
        }
    }

    /// Shows the form to change a marker.
    fn show_marker(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let Some(marker) = open.and_then(|o| o.timeline.marker(id)).cloned() else {
            return;
        };
        self.drag = None;
        // A click would give the keys to the window after this.
        window.prevent_default();
        let session = self.session.clone();
        let form = cx.new(|cx| MarkerForm::new(session, &marker, window, cx));
        let closed = cx.subscribe_in(
            &form,
            window,
            |this, _, _: &marker_form::Closed, window, cx| {
                this.form = None;
                this.window_focus.focus(window, cx);
                cx.notify();
            },
        );
        self.form = Some((form, closed));
        cx.notify();
    }

    fn right_pressed(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(timeline) = self.timeline(cx) else {
            return;
        };
        if let Hit::Marker(id) = self.view.hit(&timeline, self.inside(event.position)) {
            self.show_marker(&id, window, cx);
        }
    }

    /// What is right-clicked. A clip that is not selected is selected first.
    fn menu_for(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) -> Hit {
        let Some(timeline) = self.timeline(cx) else {
            return Hit::Nothing;
        };
        let hit = self.view.hit(&timeline, self.inside(at));
        if let Hit::Clip { id, .. } = &hit {
            self.session.update(cx, |s, cx| {
                let open = s.open.as_ref();
                if !open.is_some_and(|o| o.selected.contains(id)) {
                    s.select(Some(id.clone()), false, cx);
                }
            });
        }
        hit
    }

    fn menu(
        this: &Entity<Self>,
        menu: PopupMenu,
        window: &mut Window,
        cx: &mut Context<PopupMenu>,
    ) -> PopupMenu {
        let at = window.mouse_position();
        let hit = this.update(cx, |this, cx| this.menu_for(at, cx));
        let hands = Hands {
            session: this.read(cx).session.clone(),
            works: this.read(cx).works.clone(),
        };
        let panel = this.clone();
        let silence = move |place: Where, _: &mut Window, cx: &mut App| {
            panel.update(cx, |_, cx| cx.emit(Event::Silence(place)));
        };
        match hit {
            Hit::Clip { .. } => menus::for_selection(&hands, menu, silence, window, cx),
            Hit::Name(index) => menus::for_track(&hands, menu, index, silence, window, cx),
            _ => menu,
        }
    }

    fn pressed(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(timeline) = self.timeline(cx) else {
            return;
        };
        let at = self.inside(event.position);
        let time = self.view.time_at(at.0);
        let also = event.modifiers.platform || event.modifiers.shift;
        match self.view.hit(&timeline, at) {
            Hit::Marker(id) if event.click_count > 1 => self.show_marker(&id, window, cx),
            Hit::Marker(id) => {
                self.drag = Some(Drag::Marker {
                    id,
                    from: at.0,
                    to: None,
                    guide: None,
                });
            }
            Hit::Ruler => {
                self.drag = Some(Drag::Playhead);
                self.session.update(cx, |s, cx| s.seek(time, cx));
            }
            Hit::Clip { id, edge, .. } => {
                let (start, end) = timeline.span_of(&id).expect("the pointer is on it");
                let held = match edge {
                    Some(Edge::End) => end,
                    _ => start,
                };
                // What is selected already stays so, to move all of it. If it is
                // not moved, letting go selects only this one.
                let open = self.session.read(cx).open.as_ref();
                let selected = open.map_or(&[][..], |o| &o.selected);
                let others = match edge.is_none() && selected.contains(&id) {
                    true => selected.iter().filter(|s| **s != id).cloned().collect(),
                    false => vec![],
                };
                let keeps = !also && !others.is_empty();
                self.drag = (!also).then(|| Drag::Clip {
                    id: id.clone(),
                    others,
                    edge,
                    from: at,
                    offset: time - held,
                    result: None,
                    change: None,
                    guide: None,
                });
                if !keeps {
                    self.session
                        .update(cx, |s, cx| s.select(Some(id), also, cx));
                }
            }
            Hit::Track(_) | Hit::Nothing => {
                self.session.update(cx, |s, cx| {
                    s.select(None, also, cx);
                    if at.0 >= NAMES {
                        s.seek(time, cx);
                    }
                });
                if at.0 >= NAMES {
                    self.drag = Some(Drag::Playhead);
                }
            }
            Hit::Name(_) => {}
        }
        cx.notify();
    }

    fn moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let at = self.inside(event.position);
        let time = self.view.time_at(at.0);
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let timeline = open.timeline.clone();
        let playhead = open.player.position();
        if event.pressed_button != Some(MouseButton::Left) {
            // The button can be let go where this window does not see it.
            self.drag = None;
        }
        match &mut self.drag {
            None => {
                let (width, height) = self.view.size;
                let inside = (0.0..width).contains(&at.0) && (0.0..height).contains(&at.1);
                let hit = inside.then(|| self.view.hit(&timeline, at));
                // The still that is shown changes along a clip.
                let along = at != self.pointer_at && matches!(hit, Some(Hit::Clip { .. }));
                if self.pointer != hit || along {
                    self.pointer = hit;
                    self.pointer_at = at;
                    cx.notify();
                }
            }
            Some(Drag::Playhead) => {
                self.session.update(cx, |s, cx| s.seek(time, cx));
            }
            Some(Drag::Marker {
                id,
                from,
                to,
                guide,
            }) => {
                if to.is_none() && (at.0 - *from).abs() < SLACK {
                    return;
                }
                let mut wanted = frame_start(&timeline, time);
                *guide = None;
                if self.snapping && !event.modifiers.platform {
                    let points = snap_points(&timeline, std::slice::from_ref(id), playhead);
                    if let Some(by) = snap(&points, &[time], SNAP / self.view.zoom) {
                        wanted = (time + by).max(0.0);
                        *guide = Some(wanted);
                    }
                }
                let mut after = (*timeline).clone();
                if after.change_marker(id, |m| m.time = wanted).is_ok() {
                    *to = Some((wanted, Arc::new(after)));
                }
                cx.notify();
            }
            Some(Drag::Clip {
                id,
                others,
                edge,
                from,
                offset,
                result,
                change,
                guide,
            }) => {
                let travelled = (at.0 - from.0).abs().max((at.1 - from.1).abs());
                if change.is_none() && travelled < SLACK {
                    return;
                }
                let mut to = (time - *offset).max(0.0);
                let mut points = vec![];
                if self.snapping && !event.modifiers.platform {
                    let Some((start, end)) = timeline.span_of(id) else {
                        return;
                    };
                    let mut moving = vec![id.clone()];
                    moving.extend(others.iter().cloned());
                    if edge.is_none() && others.is_empty() && event.modifiers.alt {
                        let later = timeline.track_of(id).into_iter().flat_map(|t| &t.clips);
                        let later = later.filter(|c| c.start > start);
                        moving.extend(later.map(|c| c.id.clone()));
                    }
                    points = snap_points(&timeline, &moving, playhead);
                    let mut edges = vec![to];
                    if edge.is_none() {
                        let spans = moving.iter().filter_map(|id| timeline.span_of(id));
                        let spans = spans.filter(|_| !others.is_empty()).chain([(start, end)]);
                        let by = to - start;
                        edges = spans.flat_map(|(a, b)| [a + by, b + by]).collect();
                    }
                    let by = snap(&points, &edges, SNAP / self.view.zoom);
                    to = (to + by.unwrap_or(0.0)).max(0.0);
                }
                let wanted = match edge {
                    Some(edge) => Change::Trim(*edge, to),
                    None if !others.is_empty() => {
                        let now = timeline.span_of(id).map_or(to, |(start, _)| start);
                        let all = others.iter().chain([&*id]).cloned();
                        Change::Together(all.collect(), to - now)
                    }
                    None => {
                        let over = self.view.track_at(&timeline, at.1);
                        let home = timeline.track_of(id).map(|home| &home.id);
                        let home = timeline.tracks.iter().position(|t| Some(&t.id) == home);
                        // Over a track that cannot take it, it stays on its own.
                        let takes = |t: &&Track| {
                            !t.locked && home.is_some_and(|h| timeline.tracks[h].kind == t.kind)
                        };
                        let over = over.filter(|o| Some(*o) != home);
                        let track = over.map(|o| &timeline.tracks[o]).filter(takes);
                        Change::Move {
                            to,
                            track: track.map(|t| t.id.clone()),
                            ripple: event.modifiers.alt,
                        }
                    }
                };
                let mut after = (*timeline).clone();
                if wanted.apply(id, &mut after).is_ok() {
                    // Only what really ended up there: footage can run out.
                    let spans = others
                        .iter()
                        .chain([&*id])
                        .filter_map(|id| after.span_of(id));
                    let edges = spans.flat_map(|(start, end)| match edge {
                        Some(Edge::Start) => vec![start],
                        Some(Edge::End) => vec![end],
                        None => vec![start, end],
                    });
                    let edges: Vec<f64> = edges.collect();
                    let on = |p: &&f64| edges.iter().any(|e| (e - **p).abs() < 1e-6);
                    *guide = points.iter().find(on).copied();
                    *result = Some(Arc::new(after));
                }
                // Kept even if it fails, so that letting go says why.
                *change = Some(wanted);
                cx.notify();
            }
        }
    }

    /// Shows the frame of a video clip that the pointer is at.
    fn closer_look(&self, timeline: &Timeline, cx: &App) -> Option<impl IntoElement + use<>> {
        // Looked up again, because the view can have moved under the pointer.
        self.pointer.as_ref()?;
        let Hit::Clip { id, track, .. } = self.view.hit(timeline, self.pointer_at) else {
            return None;
        };
        let clip = timeline.clip(&id)?;
        if timeline.tracks.get(track)?.kind != TrackKind::Video {
            return None;
        }
        let source = clip.local_to_source(self.view.time_at(self.pointer_at.0) - clip.start);
        let film = self.previews.read(cx).film(clip)?;
        let still = film.at(source, clip.media_duration)?.clone();
        let shape = still.size(0);
        let height = LOOK.min(LOOK_WIDEST * shape.height.0 as f32 / shape.width.0 as f32);
        let width = height * (shape.width.0 as f32 / shape.height.0 as f32);
        let scenes = &self.viewer.read(cx).scenes;
        let mut scenes = scenes.get(&clip.file).into_iter().flatten();
        let scene = scenes.find(|s| s.start <= source && source < s.end);
        let about = scene.filter(|s| s.is_described()).map(|s| s.about.clone());
        // Above the ruler, where it hides no other tracks.
        let middle = px(self.pointer_at.0 as f32);
        let above = point(middle - width / 2.0, px(-4.0));
        Some(deferred(
            anchored()
                .position(self.origin + above)
                .anchor(Anchor::BottomLeft)
                .snap_to_window_with_margin(px(4.0))
                .child(
                    div()
                        .p_0p5()
                        .rounded_sm()
                        .bg(rgb(theme::APP))
                        .border_1()
                        .border_color(rgb(theme::LINE_STRONG))
                        .child(img(still).w(width).h(height))
                        .child(
                            div()
                                .text_xs()
                                .text_center()
                                .text_color(rgb(theme::MUTED))
                                .child(clock(source)),
                        )
                        .children(about.map(|about| {
                            div()
                                .w(width)
                                .px_1()
                                .pb_1()
                                .text_xs()
                                .child(SharedString::from(about))
                        })),
                ),
        ))
    }

    /// Shows the name of the marker that the pointer is at.
    fn marker_look(&self, timeline: &Timeline) -> Option<impl IntoElement + use<>> {
        let id = match (&self.drag, &self.pointer) {
            (Some(Drag::Marker { id, .. }), _) => id.clone(),
            (None, Some(_)) => match self.view.hit(timeline, self.pointer_at) {
                Hit::Marker(id) => id,
                _ => return None,
            },
            _ => return None,
        };
        let marker = timeline.marker(&id)?;
        Some(
            self.above(
                marker.time,
                div()
                    .px_2()
                    .py_1()
                    .max_w(px(260.0))
                    .rounded_sm()
                    .bg(rgb(theme::APP))
                    .border_1()
                    .border_color(rgb(theme::LINE_STRONG))
                    .text_xs()
                    .child(SharedString::from(marker.name.clone()))
                    .child(
                        div()
                            .text_color(rgb(theme::MUTED))
                            .child(clock(marker.time)),
                    )
                    .into_any_element(),
            ),
        )
    }

    /// Puts something above the ruler at a time, where it hides no tracks.
    fn above(&self, time: f64, content: AnyElement) -> impl IntoElement + use<> {
        let x = self
            .view
            .x_of(time)
            .clamp(NAMES, self.view.size.0.max(NAMES));
        deferred(
            anchored()
                .position(self.origin + point(px(x as f32 - 6.0), px(-4.0)))
                .anchor(Anchor::BottomLeft)
                .snap_to_window_with_margin(px(4.0))
                .child(content),
        )
    }

    fn released(&mut self, cx: &mut Context<Self>) {
        match self.drag.take() {
            Some(Drag::Clip {
                id,
                change: Some(change),
                ..
            }) => {
                self.session.update(cx, |s, cx| {
                    s.edit(change.label(), |t| change.apply(&id, t), cx);
                });
            }
            // A click on one of several.
            Some(Drag::Clip { id, others, .. }) if !others.is_empty() => {
                self.session
                    .update(cx, |s, cx| s.select(Some(id), false, cx));
            }
            Some(Drag::Marker { id, to, .. }) => {
                self.session.update(cx, |s, cx| match to {
                    Some((time, _)) => {
                        let moved = |t: &mut Timeline| t.change_marker(&id, |m| m.time = time);
                        s.edit("Move marker", moved, cx);
                    }
                    None => {
                        let open = s.open.as_ref();
                        let marker = open.and_then(|o| o.timeline.marker(&id));
                        if let Some(time) = marker.map(|m| m.time) {
                            s.seek(time, cx);
                        }
                    }
                });
            }
            _ => {}
        }
        cx.notify();
    }

    fn scrolled(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        let Some(timeline) = self.timeline(cx) else {
            return;
        };
        let delta = event.delta.pixel_delta(px(20.0));
        let (dx, dy) = (f64::from(delta.x), f64::from(delta.y));
        if event.modifiers.platform || event.modifiers.control {
            let zoom = self.view.zoom * (dy * 0.01).exp();
            let x = self.inside(event.position).0.max(NAMES);
            self.view.zoom_around(x, zoom);
        } else if event.modifiers.shift && dx == 0.0 {
            self.view.scroll.0 -= dy;
        } else {
            self.view.scroll.0 -= dx;
            self.view.scroll.1 -= dy;
        }
        self.view.limit(&timeline);
        cx.notify();
    }

    fn toggle(&mut self, track: &str, what: Toggle, cx: &mut Context<Self>) {
        self.session.update(cx, |s, cx| {
            s.edit(
                what.label(),
                |timeline| {
                    let found = timeline.tracks.iter_mut().find(|t| t.id == track);
                    let track = found.ok_or(ave_core::edit::EditError::TrackNotFound)?;
                    let value = what.of(track);
                    *value = !*value;
                    Ok(())
                },
                cx,
            );
        });
    }

    fn name_row(
        &self,
        index: usize,
        track: &Track,
        top: f64,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let height = row_height(track.kind);
        let open = self.session.read(cx).open.as_ref();
        let shown = open.is_some_and(|o| o.track.as_ref() == Some(&track.id));
        let effects = (track.kind == TrackKind::Video).then(|| {
            let has = |kind: &EffectKind| track.effects.is_enabled(*kind);
            let any = EffectKind::ALL.iter().any(has);
            let id = track.id.clone();
            Button::new(("track-effects", index))
                .xsmall()
                .map(|b| if any { b.primary() } else { b.ghost() })
                .label("FX")
                .tooltip("Effects for the whole track")
                .accessibility_label(format!("Effects of {}", track.name))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.session.update(cx, |s, cx| s.show_track(&id, cx));
                }))
        });
        let toggles: &[Toggle] = match track.kind {
            TrackKind::Video => &[Toggle::Mute, Toggle::Solo, Toggle::Lock, Toggle::Hide],
            TrackKind::Audio => &[Toggle::Mute, Toggle::Solo, Toggle::Lock],
            TrackKind::Graphics => &[Toggle::Lock, Toggle::Hide],
        };
        let buttons = toggles.iter().map(|&what| {
            let on = *what.of(&mut track.clone());
            // Hiding is stored as being visible.
            let active = on != (what == Toggle::Hide);
            let id = track.id.clone();
            let button = Button::new(SharedString::from(format!("{what:?}-{index}")))
                .xsmall()
                .map(|b| if active { b.primary() } else { b.ghost() })
                .tooltip(what.tooltip(active))
                .accessibility_label(format!("{} {}", what.tooltip(active), track.name))
                .on_click(cx.listener(move |this, _, _, cx| this.toggle(&id, what, cx)));
            match what {
                Toggle::Mute => button.label("M"),
                Toggle::Solo => button.label("S"),
                Toggle::Lock => button.label("L"),
                Toggle::Hide if active => button.icon(IconName::EyeOff),
                Toggle::Hide => button.icon(IconName::Eye),
            }
        });
        div()
            .absolute()
            .top(px((top - RULER) as f32))
            .left_0()
            .w_full()
            .h(px(height as f32))
            .px_2()
            .flex()
            // Low rows have the buttons beside the name.
            .map(|row| match track.kind {
                TrackKind::Graphics => row.items_center().justify_between(),
                _ => row.flex_col().justify_center(),
            })
            .gap_0p5()
            .border_b_1()
            .border_color(rgb(theme::LINE))
            .when(shown, |row| row.bg(rgb(theme::RAISED)))
            .child(
                div()
                    .id(("track-name", index))
                    .role(gpui_kit::accesskit::Role::Button)
                    .aria_label(format!("Settings of {}", track.name))
                    .text_xs()
                    .text_color(rgb(theme::TEXT))
                    .truncate()
                    .cursor_pointer()
                    .child(SharedString::from(track.name.clone()))
                    .on_click(cx.listener({
                        let id = track.id.clone();
                        move |this, _, _, cx| {
                            this.session.update(cx, |s, cx| s.show_track(&id, cx));
                        }
                    }))
                    .test_support(),
            )
            .child(div().flex().gap_0p5().children(buttons).children(effects))
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Toggle {
    Mute,
    Solo,
    Lock,
    Hide,
}

impl Toggle {
    fn of(self, track: &mut Track) -> &mut bool {
        match self {
            Self::Mute => &mut track.muted,
            Self::Solo => &mut track.solo,
            Self::Lock => &mut track.locked,
            Self::Hide => &mut track.visible,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Mute => "Mute track",
            Self::Solo => "Solo track",
            Self::Lock => "Lock track",
            Self::Hide => "Hide track",
        }
    }

    fn tooltip(self, active: bool) -> &'static str {
        match (self, active) {
            (Self::Mute, false) => "Mute",
            (Self::Mute, true) => "Unmute",
            (Self::Solo, false) => "Solo",
            (Self::Solo, true) => "Stop solo",
            (Self::Lock, false) => "Lock",
            (Self::Lock, true) => "Unlock",
            (Self::Hide, false) => "Hide",
            (Self::Hide, true) => "Show",
        }
    }
}

impl Render for TimelinePanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let panel = div()
            .id("timeline")
            .relative()
            .size_full()
            .overflow_hidden()
            .bg(rgb(theme::APP));
        let Some(timeline) = self.timeline(cx) else {
            return panel.into_any_element();
        };
        let session = self.session.read(cx);
        let open = session.open.as_ref().expect("there is a timeline");
        let (position, playing) = (open.player.position(), open.player.is_playing());
        if self.fitted.as_ref() != Some(&open.id) && self.view.size.0 > 0.0 {
            self.fitted = Some(open.id.clone());
            self.view = View {
                size: self.view.size,
                ..View::default()
            };
            if timeline.duration() * self.view.zoom > self.view.size.0 - NAMES {
                self.view.fit(&timeline);
            }
        }
        if self.position != position && self.drag.is_none() {
            self.view.follow(position);
        }
        self.position = position;
        self.view.limit(&timeline);
        // The slider rounds to its steps, so only follow real changes.
        let level = self.view.zoom.log2() as f32;
        if (self.zoom.read(cx).value().start() - level).abs() > 0.05 {
            self.zoom.update(cx, |z, cx| z.set_value(level, window, cx));
        }

        let open = self.session.read(cx).open.as_ref().expect("still open");
        let dragging = matches!(
            &self.drag,
            Some(Drag::Clip {
                result: Some(_),
                ..
            })
        );
        let picture = Picture {
            view: self.view,
            previews: self.previews.clone(),
            scenes: self.viewer.read(cx).scenes.clone(),
            names: open
                .media
                .iter()
                .map(|m| (m.file.clone(), SharedString::from(m.details.name.clone())))
                .collect(),
            selected: open.selected.clone(),
            position,
            guide: match &self.drag {
                Some(Drag::Clip { guide, .. } | Drag::Marker { guide, .. }) => *guide,
                _ => None,
            },
            timeline: timeline.clone(),
            cursor: match (&self.drag, &self.pointer) {
                (Some(Drag::Clip { edge: Some(_), .. }), _)
                | (None, Some(Hit::Clip { edge: Some(_), .. })) => CursorStyle::ResizeLeftRight,
                (Some(Drag::Clip { .. }), _) if dragging => CursorStyle::ClosedHand,
                (Some(Drag::Marker { to: Some(_), .. }), _) => CursorStyle::ResizeLeftRight,
                (None, Some(Hit::Marker(_))) => CursorStyle::PointingHand,
                _ => CursorStyle::Arrow,
            },
        };
        let look = match self.drag {
            None if !playing => self.closer_look(&timeline, cx),
            _ => None,
        };
        let form = self.form.as_ref().and_then(|(form, _)| {
            let marker = timeline.marker(&form.read(cx).marker)?;
            Some(self.above(marker.time, form.clone().into_any_element()))
        });
        let marker = match form {
            None => self.marker_look(&timeline),
            Some(_) => None,
        };
        let rows: Vec<_> = self.view.rows(&timeline).collect();
        let names: Vec<_> = timeline
            .tracks
            .iter()
            .enumerate()
            .map(|(i, track)| self.name_row(i, track, rows[i].0, cx))
            .collect();
        let this = cx.entity();

        panel
            .on_mouse_down(MouseButton::Left, cx.listener(Self::pressed))
            .on_mouse_down(MouseButton::Right, cx.listener(Self::right_pressed))
            .on_scroll(cx.listener(Self::scrolled))
            .child(
                canvas(
                    {
                        let this = this.clone();
                        move |bounds, window, cx| {
                            this.update(cx, |this, cx| {
                                this.origin = bounds.origin;
                                let size =
                                    (f64::from(bounds.size.width), f64::from(bounds.size.height));
                                if this.view.size != size {
                                    this.view.size = size;
                                    cx.notify();
                                }
                            });
                            window.insert_hitbox(bounds, HitboxBehavior::Normal)
                        }
                    },
                    move |bounds, hitbox, window, cx| {
                        window.set_cursor_style(picture.cursor, &hitbox);
                        picture.paint(bounds, window, cx);
                        // Dragging goes on outside the panel, so listen to the
                        // whole window.
                        window.on_mouse_event({
                            let this = this.clone();
                            move |event: &MouseMoveEvent, phase, _, cx| {
                                if phase.bubble() {
                                    this.update(cx, |this, cx| this.moved(event, cx));
                                }
                            }
                        });
                        window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                            if phase.bubble() && event.button == MouseButton::Left {
                                this.update(cx, |this, cx| {
                                    if this.drag.is_some() {
                                        this.released(cx);
                                    }
                                });
                            }
                        });
                    },
                )
                .absolute()
                .size_full(),
            )
            .child(
                div()
                    .absolute()
                    .left_0()
                    .top(px(RULER as f32))
                    .bottom_0()
                    .w(px(NAMES as f32))
                    .overflow_hidden()
                    .bg(rgb(theme::PANEL))
                    .border_r_1()
                    .border_color(rgb(theme::LINE))
                    .children(names),
            )
            .children(look)
            .children(marker)
            .children(form)
            .when(timeline.tracks.is_empty(), |panel| {
                panel.child(
                    div()
                        .absolute()
                        .size_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_color(rgb(theme::FAINT))
                        .child(
                            "No tracks yet. Drop video, sound or picture files here to add them",
                        ),
                )
            })
            .context_menu({
                let this = cx.entity();
                move |menu, window, cx| Self::menu(&this, menu, window, cx)
            })
            .into_any_element()
    }
}

/// What a graphic is called: the words in it, or else what kind it is.
pub fn graphic_name(overlay: &Overlay) -> String {
    let Some(kind) = graphic_of(&overlay.component, &overlay.properties) else {
        // A script that does not work still has a name.
        let name = overlay.properties.get(NAME).and_then(|n| n.as_str());
        return name.unwrap_or(&overlay.component).into();
    };
    let words = kind.words(&overlay.properties);
    words.unwrap_or_else(|| kind.name.into())
}

/// What is special about how a clip plays.
fn label(clip: &Clip) -> Option<String> {
    let mut parts = vec![];
    if clip.freeze_at.is_some() {
        parts.push("Freeze".into());
    } else if (clip.speed - 1.0).abs() > 0.005 {
        let speed = format!("{:.2}", clip.speed);
        parts.push(format!(
            "{}x",
            speed.trim_end_matches('0').trim_end_matches('.')
        ));
    }
    if clip.reverse {
        parts.push("Reversed".into());
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// The part of a clip below its name.
struct Content<'a> {
    clip: &'a Clip,
    profile: SpeedProfile,
    /// Pixels in a second.
    zoom: f64,
    bounds: Bounds<Pixels>,
    /// What can be seen of the panel.
    visible: Bounds<Pixels>,
    dim: f32,
}

impl Content<'_> {
    /// Which of the parts of this width, counted from the clip's start, are in
    /// sight.
    fn parts(&self, width: f64) -> std::ops::Range<usize> {
        let left = self.bounds.left();
        let start = f64::from(self.visible.left().max(left) - left);
        let end = f64::from(self.visible.right().min(self.bounds.right()) - left);
        (start / width) as usize..(end / width).ceil().max(0.0) as usize
    }

    fn paint_film(&self, film: &Film, window: &mut Window) {
        let clip = self.clip;
        let still = |time: f64| film.at(time, clip.media_duration);
        // Any still tells the shape of them all.
        let Some(any) = still(clip.local_to_source(0.0)).or_else(|| film.first()) else {
            return;
        };
        let height = self.bounds.size.height;
        let shape = any.size(0);
        let width = f64::from(height) * f64::from(shape.width.0) / f64::from(shape.height.0);
        for i in self.parts(width) {
            let middle = (i as f64 + 0.5) * width / self.zoom;
            let middle = middle.min(clip.duration());
            let Some(still) = still(clip.local_to_source(middle)) else {
                continue;
            };
            let left = self.bounds.left() + px((i as f64 * width) as f32);
            let cell = Bounds {
                origin: point(left, self.bounds.top()),
                size: size(px(width as f32), height),
            };
            let shown = cell.intersect(&self.bounds);
            let mut corners = Corners::default();
            if shown.left() == self.bounds.left() {
                corners.bottom_left = ROUND;
            }
            if shown.right() >= self.bounds.right() {
                corners.bottom_right = ROUND;
            }
            // A picture that cannot be drawn leaves the clip's color.
            let _ = window.paint_image(shown, cell, corners, still.clone(), 0, false);
        }
        let shade = fill(self.bounds, faded(theme::APP, 0.2 + 0.5 * (1.0 - self.dim)));
        window.paint_quad(shade.corner_radii(Corners {
            bottom_left: ROUND,
            bottom_right: ROUND,
            ..Corners::default()
        }));
    }

    /// Bars standing on the clip's lower edge, as loud as they will be heard.
    /// Quiet sound is drawn taller than it is, or speech would hardly show.
    fn paint_wave(&self, wave: &Wave, height: Pixels, window: &mut Window) {
        let clip = self.clip;
        let source = |local: f64| clip.trim_start + self.profile.to_source(local);
        let color = faded(0xffffff, 0.65 * self.dim);
        let floor = self.bounds.bottom() - px(1.0);
        for i in self.parts(1.0) {
            let (from, to) = (i as f64 / self.zoom, (i as f64 + 1.0) / self.zoom);
            let loud = wave.loudest(source(from), source(to)) * clip.gain_at(from);
            let tall = (height - px(2.0)) * loud.clamp(0.0, 1.0).sqrt() as f32;
            if tall >= px(0.5) {
                let origin = point(self.bounds.left() + px(i as f32), floor - tall);
                window.paint_quad(fill(
                    Bounds {
                        origin,
                        size: size(px(1.0), tall),
                    },
                    color,
                ));
            }
        }
    }

    /// Marks the hotspots above the pictures.
    fn paint_hotspots(&self, window: &mut Window) {
        let clip = self.clip;
        for spot in clip.hotspots.iter().filter(|h| clip.plays_hotspot(h)) {
            let x = self.bounds.left() + px((clip.source_to_local(spot.time) * self.zoom) as f32);
            if x < self.visible.left() || x > self.visible.right() {
                continue;
            }
            let strength = if spot.off { 0.4 } else { 1.0 } * self.dim;
            let tick = Bounds {
                origin: point(x - px(1.5), self.bounds.top()),
                size: size(px(3.0), px(9.0).min(self.bounds.size.height)),
            };
            // A dark edge, so that it can be seen on any picture.
            let edge = fill(tick.dilate(px(1.0)), faded(theme::APP, 0.6 * self.dim));
            window.paint_quad(edge.corner_radii(px(2.0)));
            let tick = fill(tick, faded(theme::hotspot(spot.kind), strength));
            window.paint_quad(tick.corner_radii(px(1.5)));
        }
    }

    /// Marks where the picture in the clip cuts to something else.
    fn paint_cuts(&self, scenes: &[Scene], window: &mut Window) {
        /// Closer together, they would only hide the pictures.
        const APART: f32 = 8.0;
        let shown = scenes.iter().filter_map(|s| self.clip.shows(s));
        let mut cuts: Vec<f64> = shown.map(|(start, _)| start - self.clip.start).collect();
        cuts.sort_by(f64::total_cmp);
        let left = self.bounds.left();
        let mut last = left;
        for cut in cuts {
            let x = left + px((cut * self.zoom) as f32);
            if x - last < px(APART) || x > self.visible.right() {
                continue;
            }
            last = x;
            if x < self.visible.left() {
                continue;
            }
            let line = Bounds {
                origin: point(x, self.bounds.top()),
                size: size(px(1.0), self.bounds.size.height),
            };
            window.paint_quad(fill(line, faded(0xffffff, 0.6 * self.dim)));
        }
    }

    /// Darkens what fades in and out.
    fn paint_fades(&self, window: &mut Window) {
        let Bounds { origin, size } = self.bounds;
        let (top, bottom) = (origin.y, origin.y + size.height);
        let mut corner = |from: Pixels, length: f64| {
            let length = px((length.min(self.clip.duration()) * self.zoom) as f32);
            if length < px(1.0) {
                return;
            }
            let inwards = if from == origin.x { length } else { -length };
            let mut path = PathBuilder::fill();
            path.move_to(point(from, top));
            path.line_to(point(from + inwards, top));
            path.line_to(point(from, bottom));
            path.close();
            if let Ok(path) = path.build() {
                window.paint_path(path, faded(theme::APP, 0.6));
            }
        };
        corner(origin.x, self.clip.fade_in);
        corner(origin.x + size.width, self.clip.fade_out);
    }
}

/// Everything needed to paint one state of the timeline.
struct Picture {
    view: View,
    previews: Entity<Previews>,
    scenes: Arc<Scenes>,
    timeline: Arc<Timeline>,
    /// What to call each file.
    names: std::collections::HashMap<String, SharedString>,
    selected: Vec<Id>,
    position: f64,
    /// A time to draw a line at, because a dragged clip is lined up with it.
    guide: Option<f64>,
    cursor: CursorStyle,
}

impl Picture {
    fn paint(&self, panel: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
        let view = &self.view;
        let area = |x: f64, y: f64, width: f64, height: f64| Bounds {
            origin: panel.origin + point(px(x as f32), px(y as f32)),
            size: size(px(width.max(0.0) as f32), px(height.max(0.0) as f32)),
        };
        let (width, height) = view.size;

        let rows = area(NAMES, RULER, width - NAMES, height - RULER);
        window.with_content_mask(Some(ContentMask { bounds: rows }), |window| {
            for (track, (top, tall)) in self.timeline.tracks.iter().zip(view.rows(&self.timeline)) {
                let line = area(NAMES, top + tall - 1.0, width - NAMES, 1.0);
                window.paint_quad(fill(line, rgb(theme::LINE)));
                self.paint_track(track, top, tall, &area, window, cx);
            }
        });

        let markers = || {
            let places = self.timeline.markers.iter();
            let places = places.map(|m| (view.x_of(m.time).round(), on_screen(m.color)));
            places.filter(|(x, _)| *x >= NAMES && *x < width)
        };
        for (x, color) in markers() {
            let line = area(x, RULER, 1.0, height - RULER);
            window.paint_quad(fill(line, faded(color, 0.35)));
        }

        if let Some(x) = self.guide.map(|time| view.x_of(time).round())
            && x >= NAMES
        {
            let line = area(x, RULER, 1.0, height - RULER);
            window.paint_quad(fill(line, rgb(theme::WARNING)));
        }

        let ruler = area(0.0, 0.0, width, RULER);
        window.paint_quad(fill(ruler, rgb(theme::PANEL)));
        let marks = area(NAMES, 0.0, width - NAMES, RULER);
        window.with_content_mask(Some(ContentMask { bounds: marks }), |window| {
            let (step, per_label) = view.marks();
            let first = (view.time_at(NAMES) / step).floor() as u64;
            let last = (view.time_at(width) / step).ceil() as u64;
            for mark in first..=last {
                let time = mark as f64 * step;
                let labelled = mark.is_multiple_of(u64::from(per_label));
                let (tall, color) = if labelled {
                    (12.0, theme::FAINT)
                } else {
                    (6.0, theme::LINE_STRONG)
                };
                let x = view.x_of(time).round();
                window.paint_quad(fill(area(x, RULER - tall, 1.0, tall), rgb(color)));
                if labelled {
                    let at = area(x + 4.0, 3.0, 0.0, 0.0).origin;
                    text(
                        short_clock(time).into(),
                        10.0,
                        rgb(theme::FAINT),
                        at,
                        window,
                        cx,
                    );
                }
            }
        });
        window.paint_quad(fill(area(0.0, RULER - 1.0, width, 1.0), rgb(theme::LINE)));
        for (x, color) in markers() {
            let stem = area(x, FLAG - 1.0, 1.0, RULER - FLAG + 1.0);
            window.paint_quad(fill(stem, rgb(color)));
            let mut flag = PathBuilder::fill();
            let corner = |dx: f64, y: f64| area(x + 0.5 + dx, y, 0.0, 0.0).origin;
            flag.move_to(corner(-4.5, 1.0));
            flag.line_to(corner(4.5, 1.0));
            flag.line_to(corner(4.5, FLAG - 4.0));
            flag.line_to(corner(0.0, FLAG));
            flag.line_to(corner(-4.5, FLAG - 4.0));
            flag.close();
            if let Ok(flag) = flag.build() {
                window.paint_path(flag, rgb(color));
            }
        }

        let x = view.x_of(self.position).round();
        if x >= NAMES - 1.0 {
            let line = area(x, RULER - 6.0, 1.0, height);
            window.paint_quad(fill(line, rgb(theme::PLAYHEAD)));
            let mut head = PathBuilder::fill();
            let corner = |dx: f64, y: f64| area(x + 0.5 + dx, y, 0.0, 0.0).origin;
            head.move_to(corner(-6.0, 10.0));
            head.line_to(corner(6.0, 10.0));
            head.line_to(corner(0.0, RULER - 4.0));
            head.close();
            if let Ok(head) = head.build() {
                window.paint_path(head, rgb(theme::PLAYHEAD));
            }
        }
    }

    fn paint_track(
        &self,
        track: &Track,
        top: f64,
        tall: f64,
        area: &dyn Fn(f64, f64, f64, f64) -> Bounds<Pixels>,
        window: &mut Window,
        cx: &mut App,
    ) {
        let view = &self.view;
        let in_sight =
            |start: f64, end: f64| view.x_of(end) > NAMES && view.x_of(start) < view.size.0;
        let dim = if track.visible && !track.muted {
            1.0
        } else {
            0.45
        };
        let color = match track.kind {
            TrackKind::Video => theme::VIDEO,
            TrackKind::Audio => theme::AUDIO,
            TrackKind::Graphics => theme::GRAPHICS,
        };
        let block = |start: f64, end: f64| {
            let (left, right) = (view.x_of(start), view.x_of(end));
            area(left, top + 3.0, (right - left - 1.0).max(2.0), tall - 7.0)
        };
        let visible = area(NAMES, 0.0, view.size.0 - NAMES, view.size.1);
        let plain = |bounds: Bounds<Pixels>, window: &mut Window| {
            window.paint_quad(fill(bounds, faded(color, dim)).corner_radii(ROUND));
        };
        let finish = |bounds: Bounds<Pixels>,
                      name: SharedString,
                      selected: bool,
                      window: &mut Window,
                      cx: &mut App| {
            let (edge, border) = if selected {
                (px(2.0), rgb(0xffffff))
            } else {
                (px(1.0), faded(0xffffff, 0.15))
            };
            let clear = faded(0, 0.0);
            let style = BorderStyle::Solid;
            window.paint_quad(quad(bounds, ROUND, clear, edge, border, style));
            // Names stay readable when the clip starts off the left side.
            let left = bounds.left().max(visible.left());
            if bounds.right() - left > px(30.0) {
                let inner = Bounds::from_corners(
                    point(left + px(6.0), bounds.top()),
                    point(bounds.right() - px(6.0), bounds.bottom()),
                );
                window.with_content_mask(Some(ContentMask { bounds: inner }), |window| {
                    let at = inner.origin + point(px(0.0), px(1.5));
                    text(name, 11.0, faded(0xffffff, 0.9 * dim), at, window, cx);
                });
            }
        };

        let mut clips: Vec<&Clip> = track
            .clips
            .iter()
            .filter(|c| in_sight(c.start, c.end()))
            .collect();
        clips.sort_by(|a, b| a.start.total_cmp(&b.start));
        for clip in clips {
            let bounds = block(clip.start, clip.end());
            plain(bounds, window);
            let inside = Content {
                clip,
                profile: clip.speed_profile(),
                zoom: view.zoom,
                bounds: Bounds::from_corners(
                    bounds.origin + point(px(0.0), TITLE),
                    bounds.bottom_right(),
                ),
                visible,
                dim,
            };
            let previews = self.previews.read(cx);
            let wave = previews.wave(clip).filter(|w| !w.is_silent());
            // Held frames have no sound.
            let wave = wave.filter(|_| !clip.audio_muted && clip.freeze_at.is_none());
            if track.kind == TrackKind::Video {
                if let Some(film) = previews.film(clip) {
                    inside.paint_film(film, window);
                }
                if let Some(scenes) = self.scenes.get(&clip.file) {
                    inside.paint_cuts(scenes, window);
                }
                if let Some(wave) = wave {
                    let height = inside.bounds.size.height * 0.4;
                    inside.paint_wave(wave, height, window);
                }
            } else if let Some(wave) = wave {
                inside.paint_wave(wave, inside.bounds.size.height, window);
            }
            inside.paint_fades(window);
            if clip.freeze_at.is_none() {
                inside.paint_hotspots(window);
            }
            let name = match self.names.get(&clip.file) {
                Some(name) => name.clone(),
                None => clip.file.clone().into(),
            };
            let name = match label(clip) {
                Some(label) => format!("{label}  {name}").into(),
                None => name,
            };
            finish(bounds, name, self.selected.contains(&clip.id), window, cx);
        }
        for overlay in &track.overlays {
            if in_sight(overlay.start, overlay.end) {
                let bounds = block(overlay.start, overlay.end);
                plain(bounds, window);
                let selected = self.selected.contains(&overlay.id);
                finish(bounds, graphic_name(overlay).into(), selected, window, cx);
                for keyframe in &overlay.keyframes {
                    let time = overlay.origin() + keyframe.time;
                    if overlay.start <= time && time <= overlay.end {
                        let x = block(time, time).left();
                        let inside = px(5.0).min(bounds.size.width / 2.0);
                        let x = x.max(bounds.left() + inside).min(bounds.right() - inside);
                        let at = point(x, bounds.bottom() - px(6.0));
                        paint_diamond(at, faded(0xffffff, 0.9 * dim), window);
                    }
                }
            }
        }
        for transition in &track.transitions {
            if let Some((start, end)) = transition.span(track)
                && in_sight(start, end)
            {
                window.paint_quad(fill(block(start, end), faded(0xffffff, 0.25)));
            }
        }
    }
}

/// The usual mark for a keyframe.
fn paint_diamond(center: Point<Pixels>, color: Rgba, window: &mut Window) {
    let reach = px(3.5);
    let mut path = PathBuilder::fill();
    path.move_to(center - point(px(0.0), reach));
    path.line_to(center + point(reach, px(0.0)));
    path.line_to(center + point(px(0.0), reach));
    path.line_to(center - point(reach, px(0.0)));
    path.close();
    if let Ok(path) = path.build() {
        window.paint_path(path, color);
    }
}

fn text(
    text: SharedString,
    height: f32,
    color: Rgba,
    at: Point<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let style = window.text_style();
    let run = TextRun {
        len: text.len(),
        font: style.font(),
        color: color.into(),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let text = SharedString::from(text.replace('\n', " "));
    let line = window
        .text_system()
        .shape_line(text, px(height), &[run], None);
    // A letter missing from every font is no reason to stop drawing.
    let _ = line.paint(at, px(height * 1.3), TextAlign::Left, None, window, cx);
}

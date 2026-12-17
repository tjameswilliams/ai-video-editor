//! Pointing at things in the preview: where a zoom goes to, the object it
//! follows, and the hotspots.

use ave_connect::Target;
use ave_core::hotspots::Hotspot;
use ave_core::model::{Clip, Id};
use ave_core::plan::PreparedTimeline;
use ave_core::zoom::to_shown;
use ave_render::PictureMap;
use gpui_kit::prelude::*;
use gpui_kit::{
    App, BorderStyle, Bounds, ContentMask, Context, CursorStyle, Entity, HitboxBehavior,
    MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, Subscription, Window,
    canvas, div, fill, point, px, quad, rgb, size,
};

use crate::session::{OpenProject, Session};
use crate::theme::{self, faded};
use crate::window::frame_place;
use crate::zoomer::{Picking, Zoomer, subject};

/// The size of the dot of a hotspot.
const DOT: Pixels = px(14.0);
/// Hotspots are shown this many seconds around their moment.
const NEAR: f64 = 0.5;
/// Less than this is a click and not a drag.
const STILL: f64 = 4.0;

pub struct Aim {
    session: Entity<Session>,
    zoomer: Entity<Zoomer>,
    /// Where the frame was last drawn.
    pub place: Bounds<Pixels>,
    drag: Option<Drag>,
    _subscriptions: [Subscription; 2],
}

struct Drag {
    clip: Clip,
    /// Where the picture was at the start. A zoom that moves along with its
    /// hotspot would pull it away from under the pointer.
    map: PictureMap,
    from: Point<Pixels>,
    now: Point<Pixels>,
    /// The hotspot that is moved. Without one, a box is drawn around an object.
    spot: Option<usize>,
}

impl Drag {
    fn has_moved(&self) -> bool {
        let by = self.now - self.from;
        f64::from(by.x).hypot(by.y.into()) >= STILL
    }
}

/// A hotspot on the screen.
#[derive(Clone)]
struct Dot {
    index: usize,
    at: (f64, f64),
    color: u32,
    is_chosen: bool,
    is_off: bool,
}

/// The place of the selected clip's picture in the frame. Nothing while the
/// playhead is elsewhere.
fn picture_of(open: &OpenProject, clip: &Id) -> Option<PictureMap> {
    let timeline = &open.played;
    let plan = PreparedTimeline::new(timeline).frame_at(open.player.position());
    let mut pictures = plan.layers.iter().flat_map(|layer| layer.pictures());
    let picture = pictures.find(|p| p.clip.id == *clip)?;
    let frame = (timeline.width, timeline.height);
    Some(PictureMap::new(picture, open.shape(picture.clip), frame))
}

/// A point on the screen in percent of the file's picture.
fn in_picture(map: &PictureMap, place: Bounds<Pixels>, at: Point<Pixels>) -> (f64, f64) {
    let share = |v: Pixels, length: Pixels| f64::from(v) / f64::from(length).max(1.0);
    let at = at - place.origin;
    let at = (
        share(at.x, place.size.width),
        share(at.y, place.size.height),
    );
    let (x, y) = map.frame_to_picture(at);
    (x * 100.0, y * 100.0)
}

fn is_inside((x, y): (f64, f64)) -> bool {
    let percent = |v: f64| (0.0..=100.0).contains(&v);
    percent(x) && percent(y)
}

/// The nearest place that is inside the picture.
fn inside((x, y): (f64, f64)) -> (f64, f64) {
    let tenths = |v: f64| (v.clamp(0.0, 100.0) * 10.0).round() / 10.0;
    (tenths(x), tenths(y))
}

impl Aim {
    pub fn new(session: Entity<Session>, zoomer: Entity<Zoomer>, cx: &mut Context<Self>) -> Self {
        Self {
            _subscriptions: [
                cx.observe(&session, |_, _, cx| cx.notify()),
                cx.observe(&zoomer, |_, _, cx| cx.notify()),
            ],
            session,
            zoomer,
            place: Bounds::default(),
            drag: None,
        }
    }

    /// The hotspots around the playhead, with their places in the frame.
    fn dots(&self, cx: &App) -> Vec<Dot> {
        let Some(open) = &self.session.read(cx).open else {
            return vec![];
        };
        let Some(clip) = subject(open).filter(|c| !c.hotspots.is_empty()) else {
            return vec![];
        };
        if open.player.is_playing() {
            return vec![];
        }
        let now = open.player.position() - clip.start;
        let is_near = |h: &Hotspot| {
            clip.plays_hotspot(h) && (clip.source_to_local(h.time) - now).abs() <= NEAR
        };
        let near = clip.hotspots.iter().enumerate();
        let near: Vec<_> = near.filter(|(_, h)| is_near(h)).collect();
        if near.is_empty() {
            return vec![];
        }
        let Some(map) = picture_of(open, &clip.id) else {
            return vec![];
        };
        let chosen = self.zoomer.read(cx).spot(&clip.id);
        let dot = |(index, spot): (usize, &Hotspot)| Dot {
            index,
            at: map.picture_to_frame((spot.x / 100.0, spot.y / 100.0)),
            color: theme::hotspot(spot.kind),
            is_chosen: chosen == Some(index),
            is_off: spot.off,
        };
        near.into_iter().map(dot).collect()
    }

    fn pressed(&mut self, at: Point<Pixels>, spot: Option<usize>, cx: &mut Context<Self>) {
        let picking = self.zoomer.read(cx).picking();
        let Some(open) = &self.session.read(cx).open else {
            return;
        };
        let Some(clip) = subject(open).cloned() else {
            return;
        };
        let Some(map) = picture_of(open, &clip.id) else {
            return;
        };
        let source = in_picture(&map, self.place, at);
        match (picking, spot) {
            (_, Some(index)) => {
                self.zoomer
                    .update(cx, |z, cx| z.choose_spot(&clip.id, Some(index), cx));
            }
            (Some(Picking::Object(_)), None) => {}
            (Some(_), None) => {
                if is_inside(source) {
                    let source = inside(source);
                    let (x, y) = to_shown(source, &clip);
                    let target = Target::Point { x, y };
                    self.zoomer.update(cx, |z, cx| z.picked(target, source, cx));
                }
                return;
            }
            (None, None) => return,
        }
        self.drag = Some(Drag {
            clip,
            map,
            from: at,
            now: at,
            spot,
        });
        cx.notify();
    }

    fn moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(drag) = &mut self.drag else { return };
        drag.now = event.position;
        cx.notify();
        if event.pressed_button != Some(MouseButton::Left) {
            // Let go where this window does not see it.
            self.released(cx);
        }
    }

    fn released(&mut self, cx: &mut Context<Self>) {
        let Some(drag) = self.drag.take() else { return };
        cx.notify();
        let place = self.place;
        let source = |at| in_picture(&drag.map, place, at);
        if let Some(index) = drag.spot {
            if drag.has_moved() {
                let to = inside(source(drag.now));
                let id = drag.clip.id.clone();
                self.zoomer.update(cx, |z, cx| {
                    let set = |h: &mut Hotspot, _: &Clip| (h.x, h.y) = to;
                    z.change_spot("Move hotspot", &id, index, set, cx);
                });
            }
            return;
        }
        let start = source(drag.from);
        if !drag.has_moved() {
            // Beside the picture, there is nothing to follow.
            if !is_inside(start) {
                return;
            }
            let (x, y) = to_shown(inside(start), &drag.clip);
            self.zoomer.update(cx, |z, cx| {
                z.picked(Target::Point { x, y }, start, cx);
            });
            return;
        }
        let a = to_shown(inside(start), &drag.clip);
        let b = to_shown(inside(source(drag.now)), &drag.clip);
        let target = Target::Box {
            x: a.0.min(b.0),
            y: a.1.min(b.1),
            width: (a.0 - b.0).abs(),
            height: (a.1 - b.1).abs(),
        };
        if (a.0 - b.0).abs() >= 0.5 && (a.1 - b.1).abs() >= 0.5 {
            self.zoomer.update(cx, |z, cx| z.picked(target, start, cx));
        }
    }

    /// What to do now, while something is picked.
    fn hint(&self, cx: &App) -> Option<&'static str> {
        let zoomer = self.zoomer.read(cx);
        let picking = zoomer.picking()?;
        let open = self.session.read(cx).open.as_ref()?;
        let clip = subject(open)?;
        let at = open.player.position();
        if at < clip.start || at >= clip.end() {
            return Some("Move the playhead over the clip");
        }
        Some(match picking {
            Picking::Target(_) => "Click where the zoom should go",
            Picking::Hotspots => {
                "Click each place where something happens, at the moment it happens. Press Esc when done"
            }
            Picking::Object(_) => "Click the object to follow, or drag a box around it",
        })
    }
}

impl Render for Aim {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let layer = div().absolute().inset_0();
        let hint = self.hint(cx);
        let dots = self.dots(cx);
        let Some(open) = &self.session.read(cx).open else {
            return layer;
        };
        if hint.is_none() && dots.is_empty() && self.drag.is_none() {
            return layer;
        }
        let shape = (open.timeline.width, open.timeline.height);
        let this = cx.entity();
        let is_picking = hint.is_some();
        let drag = self.drag.as_ref().map(|d| (d.spot, d.from, d.now));
        let hint = hint.map(|words| {
            let words = div()
                .px_3()
                .py_1()
                .rounded(px(4.0))
                .bg(faded(theme::APP, 0.85))
                .text_color(rgb(theme::TEXT))
                .text_xs()
                .child(words);
            let row = div().absolute().top_2().left_0().right_0();
            row.flex().justify_center().child(words)
        });
        let picture = canvas(
            {
                let this = this.clone();
                move |bounds, window, cx| {
                    let (place, _) = frame_place(bounds, shape, window.scale_factor());
                    this.update(cx, |this, _| this.place = place);
                    let everywhere =
                        is_picking.then(|| window.insert_hitbox(place, HitboxBehavior::BlockMouse));
                    let dots = dots.into_iter().map(|dot| {
                        let along = |start: Pixels, length: Pixels, share: f64| {
                            start + length * share as f32
                        };
                        let at = match drag {
                            Some((Some(index), _, now)) if index == dot.index => now,
                            _ => point(
                                along(place.left(), place.size.width, dot.at.0),
                                along(place.top(), place.size.height, dot.at.1),
                            ),
                        };
                        let area = Bounds::centered_at(at, size(DOT, DOT));
                        let grip = area.dilate(px(3.0));
                        let hitbox = window.insert_hitbox(grip, HitboxBehavior::BlockMouse);
                        (dot, area, hitbox)
                    });
                    let dots: Vec<_> = dots.collect();
                    (everywhere, dots)
                }
            },
            move |bounds, (everywhere, dots), window, _| {
                window.with_content_mask(Some(ContentMask { bounds }), |window| {
                    for (dot, area, _) in &dots {
                        let strength = if dot.is_off { 0.35 } else { 1.0 };
                        let (line, edge) = match dot.is_chosen {
                            true => (rgb(0xffffff), px(2.5)),
                            false => (faded(0xffffff, 0.8 * strength), px(1.5)),
                        };
                        // So that the white line can be seen on white.
                        let around = fill(area.dilate(px(1.5)), faded(theme::APP, 0.5 * strength));
                        window.paint_quad(around.corner_radii(DOT / 2.0 + px(1.5)));
                        window.paint_quad(quad(
                            *area,
                            DOT / 2.0,
                            faded(dot.color, 0.85 * strength),
                            edge,
                            line,
                            BorderStyle::Solid,
                        ));
                    }
                    if let Some((None, from, now)) = drag {
                        let corner = point(from.x.min(now.x), from.y.min(now.y));
                        let other = point(from.x.max(now.x), from.y.max(now.y));
                        let area = Bounds::from_corners(corner, other);
                        window.paint_quad(fill(area, faded(theme::ACCENT, 0.15)));
                        window.paint_quad(quad(
                            area,
                            px(0.0),
                            faded(0, 0.0),
                            px(1.5),
                            rgb(theme::ACCENT_HOVER),
                            BorderStyle::Solid,
                        ));
                    }
                });
                if let Some(everywhere) = &everywhere {
                    window.set_cursor_style(CursorStyle::Crosshair, everywhere);
                }
                for (_, _, hitbox) in &dots {
                    window.set_cursor_style(CursorStyle::PointingHand, hitbox);
                }
                window.on_mouse_event({
                    let this = this.clone();
                    move |event: &MouseDownEvent, phase, window, cx| {
                        if !phase.bubble() || event.button != MouseButton::Left {
                            return;
                        }
                        // The last one is on top.
                        let dot = dots.iter().rev().find(|(_, _, h)| h.is_hovered(window));
                        let dot = dot.map(|(dot, ..)| dot.index);
                        let on_frame = everywhere.as_ref().is_some_and(|h| h.is_hovered(window));
                        if dot.is_some() || on_frame {
                            this.update(cx, |this, cx| this.pressed(event.position, dot, cx));
                        }
                    }
                });
                // Dragging goes on outside the frame.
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
                        this.update(cx, |this, cx| this.released(cx));
                    }
                });
            },
        );
        layer.child(picture.size_full()).children(hint)
    }
}

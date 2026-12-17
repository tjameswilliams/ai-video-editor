//! Picking, moving and resizing graphics and clips on the preview.

use ave_core::edit::EditError;
use ave_core::keyframes::Spot;
use ave_core::model::{Clip, Id, Overlay, Placement, Timeline, Track, TrackKind};
use ave_core::settings::{ClipSetting, fitted};
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Bounds, ContentMask, Context, CursorStyle, Entity, HitboxBehavior, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, PathBuilder, Pixels, Point, SharedString,
    Subscription, Window, canvas, div, fill, point, px, rgb, size,
};

use crate::region::{has_region, region_at};
use crate::session::{OpenProject, Session, frame_start};
use crate::theme;
use crate::timeline::graphic_name;
use crate::window::frame_place;

/// The side of a handle, and how far from its middle it can be grabbed.
const HANDLE: Pixels = px(8.0);
const REACH: f64 = 8.0;
/// How near to the middle or the sides of the frame a graphic lines up with
/// them, in percent.
const SNAP: f64 = 1.0;
/// The least width and height, in percent of the frame.
const LEAST: f64 = 1.0;
/// The corners and the middles of the sides, each as its direction from the
/// middle of the graphic.
const GRIPS: [(i8, i8); 8] = [
    (-1, -1),
    (1, -1),
    (1, 1),
    (-1, 1),
    (0, -1),
    (1, 0),
    (0, 1),
    (-1, 0),
];

type Vector = (f64, f64);

pub struct Handles {
    session: Entity<Session>,
    /// Where the frame was last drawn.
    pub place: Bounds<Pixels>,
    hover: Option<Over>,
    drag: Option<Drag>,
    _subscription: Subscription,
}

/// What the pointer is at.
#[derive(Debug, Clone, PartialEq)]
enum Over {
    Grip((i8, i8)),
    Item(Id),
}

struct Drag {
    shape: Shape,
    /// For a clip, the share of the frame's width that its picture takes up when
    /// it just fits.
    wide: Option<f64>,
    /// Nothing while moving the whole graphic.
    grip: Option<(i8, i8)>,
    id: Id,
    /// Where the pointer went down, in project pixels.
    from: Vector,
    /// Where the playhead is.
    now: f64,
    /// Where the graphic would go if the pointer were let go now.
    to: Option<Placement>,
}

/// Something in the frame.
#[derive(Clone, Copy)]
enum Item<'a> {
    Graphic(&'a Overlay),
    Clip(&'a Clip),
}

impl Item<'_> {
    fn id(&self) -> &Id {
        match self {
            Self::Graphic(overlay) => &overlay.id,
            Self::Clip(clip) => &clip.id,
        }
    }

    fn shape(&self, open: &OpenProject) -> Shape {
        match self {
            Self::Graphic(overlay) => {
                let spot = overlay.spot_at(open.player.position());
                Shape::new(&spot, &open.timeline)
            }
            Self::Clip(clip) => Shape::of_clip(clip, open.shape(clip), &open.timeline),
        }
    }
}

/// Puts something somewhere else in the frame. Only at the playhead, if it has
/// keyframes.
fn put(timeline: &mut Timeline, id: &str, now: f64, to: Placement) -> Result<(), EditError> {
    match timeline.clip(id) {
        Some(_) => timeline.set_clip(id, ClipSetting::Placement(to)),
        None => timeline.change_spot(id, now, |spot| spot.placement = to),
    }
}

/// A turned box in a frame. Everything is in project pixels.
#[derive(Debug, Clone, Copy)]
struct Shape {
    frame: Vector,
    center: Vector,
    size: Vector,
    /// Sine and cosine of the rotation.
    turn: Vector,
}

impl Shape {
    fn new(spot: &Spot, timeline: &Timeline) -> Self {
        let frame = (f64::from(timeline.width), f64::from(timeline.height));
        let Placement {
            x,
            y,
            width,
            height,
        } = spot.placement;
        let part = |percent: f64, whole: f64| whole * percent / 100.0;
        Self {
            frame,
            center: (part(x, frame.0), part(y, frame.1)),
            size: (part(width, frame.0), part(height, frame.1)),
            turn: spot.rotation.to_radians().sin_cos(),
        }
    }

    /// The picture of a clip without its zooms. `picture` is its size before it
    /// is turned.
    fn of_clip(clip: &Clip, picture: Vector, timeline: &Timeline) -> Self {
        let frame = (f64::from(timeline.width), f64::from(timeline.height));
        let picture = clip.rotation.turn(picture);
        let sides = (timeline.width, timeline.height);
        let (wide, tall) = fitted(picture, sides);
        let scale = clip.placement.scale(picture, sides) / 100.0;
        Self {
            frame,
            center: (
                clip.placement.x / 100.0 * frame.0,
                clip.placement.y / 100.0 * frame.1,
            ),
            size: (wide * scale * frame.0, tall * scale * frame.1),
            turn: (0.0, 1.0),
        }
    }

    /// Turns a direction along with the graphic.
    fn turned(&self, (x, y): Vector) -> Vector {
        let (sin, cos) = self.turn;
        (x * cos - y * sin, x * sin + y * cos)
    }

    fn unturned(&self, (x, y): Vector) -> Vector {
        let (sin, cos) = self.turn;
        (x * cos + y * sin, y * cos - x * sin)
    }

    /// From the middle, 1 being at the edge.
    fn at(&self, (x, y): (i8, i8)) -> Vector {
        let (width, height) = self.size;
        let by = self.turned((f64::from(x) * width / 2.0, f64::from(y) * height / 2.0));
        (self.center.0 + by.0, self.center.1 + by.1)
    }

    fn contains(&self, at: Vector) -> bool {
        let (x, y) = self.unturned((at.0 - self.center.0, at.1 - self.center.1));
        x.abs() <= self.size.0 / 2.0 && y.abs() <= self.size.1 / 2.0
    }

    /// Where it goes when moved. With `snap` it lines up with the frame.
    fn moved(&self, by: Vector, snap: bool) -> Placement {
        let along = |center: f64, by: f64, size: f64, frame: f64| {
            let center = (center + by) * 100.0 / frame;
            let half = size * 50.0 / frame;
            let mut spots = vec![50.0 - center];
            if self.turn.0 == 0.0 {
                spots.extend([half - center, 100.0 - half - center]);
            }
            let near = spots.into_iter().filter(|s| snap && s.abs() <= SNAP);
            let nearest = near.min_by(|a, b| a.abs().total_cmp(&b.abs()));
            match nearest {
                Some(by) => center + by,
                None => rounded(center),
            }
        };
        let (cx, cy) = self.center;
        let ((w, h), (fw, fh)) = (self.size, self.frame);
        Placement {
            x: along(cx, by.0, w, fw),
            y: along(cy, by.1, h, fh),
            width: w * 100.0 / fw,
            height: h * 100.0 / fh,
        }
    }

    /// Where it goes when one of its corners or sides is moved. The opposite one
    /// stays in place. With `keep` it keeps its proportions.
    fn resized(&self, grip: (i8, i8), by: Vector, keep: bool) -> Placement {
        let (dx, dy) = self.unturned(by);
        let (fw, fh) = self.frame;
        let (gx, gy) = (f64::from(grip.0), f64::from(grip.1));
        let side = |length: f64, by: f64, whole: f64| {
            (rounded((length + by) * 100.0 / whole)).max(LEAST) * whole / 100.0
        };
        let mut width = if grip.0 == 0 {
            self.size.0
        } else {
            side(self.size.0, gx * dx, fw)
        };
        let mut height = if grip.1 == 0 {
            self.size.1
        } else {
            side(self.size.1, gy * dy, fh)
        };
        if keep {
            let (across, down) = (width / self.size.0, height / self.size.1);
            let times = match grip {
                (0, _) => down,
                (_, 0) => across,
                _ => across.max(down),
            };
            (width, height) = (self.size.0 * times, self.size.1 * times);
        }
        let fixed = self.at((-grip.0, -grip.1));
        let middle = self.turned((gx * width / 2.0, gy * height / 2.0));
        Placement {
            x: (fixed.0 + middle.0) * 100.0 / fw,
            y: (fixed.1 + middle.1) * 100.0 / fh,
            width: width * 100.0 / fw,
            height: height * 100.0 / fh,
        }
    }

    /// The cursor for a handle, as it is turned.
    fn cursor(&self, (x, y): (i8, i8)) -> CursorStyle {
        let (x, y) = self.turned((f64::from(x), f64::from(y)));
        // Opposite directions have the same cursor.
        let angle = y.atan2(x).to_degrees().rem_euclid(180.0);
        match ((angle / 45.0).round() as i32) % 4 {
            0 => CursorStyle::ResizeLeftRight,
            1 => CursorStyle::ResizeUpLeftDownRight,
            2 => CursorStyle::ResizeUpDown,
            _ => CursorStyle::ResizeUpRightDownLeft,
        }
    }
}

/// To a tenth of a percent.
fn rounded(percent: f64) -> f64 {
    (percent * 10.0).round() / 10.0
}

/// What is in the frame under the playhead and can be changed, the frontmost
/// first.
fn visible(open: &OpenProject) -> impl Iterator<Item = Item<'_>> {
    let at = open.player.position();
    let playing = open.player.is_playing();
    let tracks = open.timeline.tracks.iter();
    let tracks = tracks.filter(move |t| !playing && t.visible && !t.locked);
    // Half a millisecond, as times are not exact.
    let is_now = move |start: f64, end: f64| start <= at + 5e-4 && at < end - 5e-4;
    // While people point at something in a picture, it stays where it is.
    let picks = open.plain.is_some();
    tracks.flat_map(move |track: &Track| {
        let overlays = track.overlays.iter().rev();
        let overlays = overlays.filter(move |o| is_now(o.start, o.end));
        let has_pictures = track.kind == TrackKind::Video && !picks;
        let clips = track.clips.iter().filter(move |_| has_pictures);
        let clips = clips.filter(move |c| is_now(c.start, c.end()));
        // In a transition, the later clip comes in over the other.
        let mut clips: Vec<&Clip> = clips.collect();
        clips.sort_by(|a, b| b.start.total_cmp(&a.start));
        overlays
            .map(Item::Graphic)
            .chain(clips.into_iter().map(Item::Clip))
    })
}

impl Handles {
    pub fn new(session: Entity<Session>, cx: &mut Context<Self>) -> Self {
        Self {
            _subscription: cx.observe(&session, |_, _, cx| cx.notify()),
            session,
            place: Bounds::default(),
            hover: None,
            drag: None,
        }
    }

    /// The only thing that is selected, if it is in the frame. A clip stays where
    /// it is while a part of it is being placed.
    fn selected(&self, cx: &App) -> Option<(Id, Shape)> {
        let open = self.session.read(cx).open.as_ref()?;
        let [id] = open.selected.as_slice() else {
            return None;
        };
        let item = visible(open).find(|item| item.id() == id)?;
        let is_held = matches!(item, Item::Clip(_)) && has_region(open);
        (!is_held).then(|| (id.clone(), item.shape(open)))
    }

    /// Everything at a place in the window with what to call it, the frontmost
    /// first.
    pub fn here(&self, at: Point<Pixels>, cx: &App) -> Vec<(Id, SharedString)> {
        let Some(open) = &self.session.read(cx).open else {
            return vec![];
        };
        let (width, height) = (open.timeline.width, open.timeline.height);
        let at = self.pointer(at, (f64::from(width), f64::from(height)));
        let under = visible(open).filter(|item| item.shape(open).contains(at));
        let name = |item: &Item| match item {
            Item::Graphic(overlay) => graphic_name(overlay),
            Item::Clip(clip) => {
                let file = open.media.iter().find(|m| m.file == clip.file);
                file.map_or(clip.file.clone(), |m| m.details.name.clone())
            }
        };
        under
            .map(|item| (item.id().clone(), name(&item).into()))
            .collect()
    }

    /// A place on the screen in project pixels.
    fn pointer(&self, at: Point<Pixels>, frame: Vector) -> Vector {
        let share = |v: Pixels, length: Pixels| f64::from(v) / f64::from(length).max(1.0);
        let at = at - self.place.origin;
        (
            share(at.x, self.place.size.width) * frame.0,
            share(at.y, self.place.size.height) * frame.1,
        )
    }

    fn over(&self, at: Point<Pixels>, cx: &App) -> Option<Over> {
        let open = self.session.read(cx).open.as_ref()?;
        let frame = (
            f64::from(open.timeline.width),
            f64::from(open.timeline.height),
        );
        let pointer = self.pointer(at, frame);
        let selected = self.selected(cx);
        if let Some((_, shape)) = &selected {
            let scale = frame.0 / f64::from(self.place.size.width).max(1.0);
            let reach = REACH * scale;
            // Corners come first where a small graphic has them close together.
            let near = |grip: &&(i8, i8)| {
                let (x, y) = shape.at(**grip);
                (x - pointer.0).abs() <= reach && (y - pointer.1).abs() <= reach
            };
            if let Some(grip) = GRIPS.iter().find(near) {
                return Some(Over::Grip(*grip));
            }
        }
        // A selected graphic can be moved even when it is behind another. Clips
        // often fill the frame, so they would keep everything else from being
        // selected.
        let holds = |shape: &Shape| shape.contains(pointer);
        let selected = selected.filter(|(_, shape)| holds(shape));
        if let Some((id, _)) = selected.filter(|_| open.graphic().is_some()) {
            return Some(Over::Item(id));
        }
        let under = visible(open).find(|item| holds(&item.shape(open)));
        under.map(|item| Over::Item(item.id().clone()))
    }

    fn pressed(&mut self, at: Point<Pixels>, cx: &mut Context<Self>) -> bool {
        let Some(over) = self.over(at, cx) else {
            return false;
        };
        let Some(open) = &self.session.read(cx).open else {
            return false;
        };
        if let Over::Item(id) = &over {
            let was_selected = open.selected.as_slice() == std::slice::from_ref(id);
            let is_clip = open.timeline.clip(id).is_some();
            // The box of a blur has its own handles.
            if is_clip && region_at(open, self.place, at) {
                return false;
            }
            let id = id.clone();
            self.session
                .update(cx, |s, cx| s.select(Some(id), false, cx));
            // Clips often fill the frame, so a click must not move one by
            // accident.
            if is_clip && !was_selected {
                cx.notify();
                return true;
            }
        }
        let Some((id, shape)) = self.selected(cx) else {
            return false;
        };
        let open = self.session.read(cx).open.as_ref().expect("checked above");
        let clip = open.timeline.clip(&id);
        let wide = clip.map(|clip| {
            let picture = clip.rotation.turn(open.shape(clip));
            fitted(picture, (open.timeline.width, open.timeline.height)).0
        });
        self.drag = Some(Drag {
            now: frame_start(&open.timeline, open.player.position()),
            from: self.pointer(at, shape.frame),
            grip: match over {
                Over::Grip(grip) => Some(grip),
                Over::Item(_) => None,
            },
            wide,
            id,
            shape,
            to: None,
        });
        cx.notify();
        true
    }

    fn pointer_moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        if self.drag.is_none() {
            let inside = self.place.dilate(HANDLE).contains(&event.position);
            let over = if inside && event.pressed_button.is_none() {
                self.over(event.position, cx)
            } else {
                None
            };
            if over != self.hover {
                self.hover = over;
                cx.notify();
            }
            return;
        }
        if event.pressed_button != Some(MouseButton::Left) {
            // Let go where this window does not see it.
            self.released(cx);
            return;
        }
        let frame = self.drag.as_ref().expect("checked above").shape.frame;
        let at = self.pointer(event.position, frame);
        let drag = self.drag.as_mut().expect("checked above");
        let by = (at.0 - drag.from.0, at.1 - drag.from.1);
        if drag.to.is_none() && by == (0.0, 0.0) {
            return;
        }
        let to = match drag.grip {
            // Pictures are never stretched.
            Some(grip) => {
                let keep = event.modifiers.shift || drag.wide.is_some();
                drag.shape.resized(grip, by, keep)
            }
            None => drag.shape.moved(by, !event.modifiers.platform),
        };
        let to = match drag.wide {
            Some(wide) => to.scaled(to.width / wide),
            None => to,
        };
        drag.to = Some(to);
        let (id, now) = (drag.id.clone(), drag.now);
        self.session.update(cx, |s, cx| {
            s.preview(|t| put(t, &id, now, to), cx);
        });
    }

    fn released(&mut self, cx: &mut Context<Self>) {
        if let Some(Drag {
            id,
            grip,
            wide,
            now,
            to: Some(to),
            ..
        }) = self.drag.take()
        {
            let label = match (grip, wide) {
                (Some(_), None) => "Resize graphic",
                (None, None) => "Move graphic",
                (Some(_), Some(_)) => "Change size",
                (None, Some(_)) => "Change position",
            };
            self.session.update(cx, |s, cx| {
                s.edit(label, |t| put(t, &id, now, to), cx);
            });
        }
        cx.notify();
    }
}

impl Render for Handles {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let layer = div().absolute().inset_0();
        let Some(open) = &self.session.read(cx).open else {
            return layer;
        };
        let frame = (open.timeline.width, open.timeline.height);
        // A clip has to be selected first.
        let selected = self.selected(cx);
        let can_move = |id: &Id| {
            let is_selected = selected.as_ref().is_some_and(|(s, _)| s == id);
            is_selected || open.timeline.clip(id).is_none()
        };
        let shown = selected.as_ref().map(|(_, shape)| *shape);
        let cursor = match (&self.drag, &self.hover, &shown) {
            (Some(Drag { grip: None, .. }), ..) => Some(CursorStyle::ClosedHand),
            (
                Some(Drag {
                    grip: Some(grip),
                    shape,
                    ..
                }),
                ..,
            ) => Some(shape.cursor(*grip)),
            (None, Some(Over::Grip(grip)), Some(shape)) => Some(shape.cursor(*grip)),
            (None, Some(Over::Item(id)), _) if can_move(id) => Some(CursorStyle::OpenHand),
            _ => None,
        };
        let dragging = self.drag.is_some();
        let this = cx.entity();
        layer.child(
            canvas(
                {
                    let this = this.clone();
                    move |bounds, window, cx| {
                        let (place, _) = frame_place(bounds, frame, window.scale_factor());
                        this.update(cx, |this, _| this.place = place);
                        // The handles of what fills the frame stick out of it.
                        let reach = bounds.dilate(HANDLE);
                        (place, window.insert_hitbox(reach, HitboxBehavior::Normal))
                    }
                },
                move |bounds, (place, hitbox), window, _| {
                    if let Some(shape) = shown {
                        // What sticks out of the preview must not cover other panels.
                        let bounds = bounds.dilate(HANDLE);
                        window.with_content_mask(Some(ContentMask { bounds }), |window| {
                            paint(&shape, place, window);
                        });
                    }
                    match cursor {
                        Some(cursor) if dragging => window.set_window_cursor_style(cursor),
                        Some(cursor) => window.set_cursor_style(cursor, &hitbox),
                        None => {}
                    }
                    window.on_mouse_event({
                        let this = this.clone();
                        move |event: &MouseDownEvent, phase, window, cx| {
                            let here = event.button == MouseButton::Left;
                            if phase.bubble() && here && hitbox.is_hovered(window) {
                                this.update(cx, |this, cx| this.pressed(event.position, cx));
                            }
                        }
                    });
                    // Dragging goes on outside the preview.
                    window.on_mouse_event({
                        let this = this.clone();
                        move |event: &MouseMoveEvent, phase, _, cx| {
                            if phase.bubble() {
                                this.update(cx, |this, cx| this.pointer_moved(event, cx));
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
            .size_full(),
        )
    }
}

fn paint(shape: &Shape, place: Bounds<Pixels>, window: &mut Window) {
    let on_screen = |(x, y): Vector| {
        let along = |start: Pixels, length: Pixels, share: f64| start + length * share as f32;
        point(
            along(place.left(), place.size.width, x / shape.frame.0),
            along(place.top(), place.size.height, y / shape.frame.1),
        )
    };
    let color = rgb(theme::ACCENT_HOVER);
    let mut outline = PathBuilder::stroke(px(1.5));
    let corners: Vec<_> = GRIPS[..4].iter().map(|c| on_screen(shape.at(*c))).collect();
    outline.add_polygon(&corners, true);
    if let Ok(outline) = outline.build() {
        window.paint_path(outline, color);
    }
    for grip in GRIPS {
        let middle = on_screen(shape.at(grip));
        let handle = Bounds::centered_at(middle, size(HANDLE, HANDLE));
        window.paint_quad(fill(handle, color).corner_radii(px(2.0)));
        let inner = Bounds::centered_at(middle, size(HANDLE - px(3.0), HANDLE - px(3.0)));
        window.paint_quad(fill(inner, rgb(0xffffff)).corner_radii(px(1.0)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(rotation: f64) -> Shape {
        let spot = Spot {
            rotation,
            placement: Placement {
                x: 30.0,
                y: 40.0,
                width: 20.0,
                height: 10.0,
            },
            ..Spot::default()
        };
        // 100 project pixels are 10% across and 20% down.
        let timeline = Timeline {
            width: 1000,
            height: 500,
            ..Timeline::default()
        };
        Shape::new(&spot, &timeline)
    }

    #[track_caller]
    fn near(p: Placement, expected: [f64; 4]) {
        let found = [p.x, p.y, p.width, p.height];
        let close = found
            .iter()
            .zip(expected)
            .all(|(a, b)| (a - b).abs() < 1e-6);
        assert!(close, "{found:?} is not {expected:?}");
    }

    #[test]
    fn moving_lines_up_with_the_frame() {
        let s = shape(0.0);
        near(s.moved((10.0, 10.0), true), [31.0, 42.0, 20.0, 10.0]);
        // Close to the middle across, and to the top.
        near(s.moved((195.0, -172.0), true), [50.0, 5.0, 20.0, 10.0]);
        near(s.moved((195.0, -172.0), false), [49.5, 5.6, 20.0, 10.0]);
        // The edges of a turned box line up with nothing.
        near(
            shape(30.0).moved((0.0, -172.0), true),
            [30.0, 5.6, 20.0, 10.0],
        );
    }

    #[test]
    fn resizing_keeps_the_opposite_side_in_place() {
        let s = shape(0.0);
        let corner = s.resized((1, 1), (100.0, 50.0), false);
        near(corner, [35.0, 45.0, 30.0, 20.0]);
        let side = s.resized((-1, 0), (100.0, 50.0), false);
        near(side, [35.0, 40.0, 10.0, 10.0]);
        let alike = s.resized((1, 1), (100.0, 0.0), true);
        near(alike, [35.0, 42.5, 30.0, 15.0]);
        // Never turned inside out.
        let least = s.resized((1, 1), (-900.0, -900.0), false);
        near(least, [20.5, 35.5, 1.0, 1.0]);
    }

    #[test]
    fn clips_have_the_box_of_their_picture() {
        let timeline = Timeline {
            width: 1000,
            height: 500,
            ..Timeline::default()
        };
        // Upright, as it is turned, and half as large as fits.
        let clip = Clip {
            rotation: ave_core::model::Rotation::Clockwise90,
            placement: Placement::FULL.scaled(50.0),
            ..Clip::default()
        };
        let s = Shape::of_clip(&clip, (400.0, 200.0), &timeline);
        assert_eq!((s.center, s.size), ((500.0, 250.0), (125.0, 250.0)));
        let wide = fitted((200.0, 400.0), (1000, 500)).0;
        // Twice as large, from its corner.
        let to = s.resized((1, 1), (125.0, 0.0), true);
        near(to.scaled(to.width / wide), [56.25, 75.0, 100.0, 100.0]);
    }

    #[test]
    fn turned_graphics_resize_along_their_own_sides() {
        // Its right side now faces down.
        let s = shape(90.0);
        assert!(s.contains((300.0, 290.0)) && !s.contains((390.0, 200.0)));
        let longer = s.resized((1, 0), (30.0, 100.0), false);
        near(longer, [30.0, 50.0, 30.0, 10.0]);
        assert_eq!(s.cursor((1, 0)), CursorStyle::ResizeUpDown);
        assert_eq!(s.cursor((1, 1)), CursorStyle::ResizeUpRightDownLeft);
    }
}

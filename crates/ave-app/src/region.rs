//! The box over the preview that shows which part of the picture is blurred, and
//! places it.

use ave_core::effects::{EffectKind, EffectOwner, Effects, Region};
use ave_core::plan::PreparedTimeline;
use ave_render::PictureMap;
use gpui_kit::prelude::*;
use gpui_kit::{
    App, BorderStyle, Bounds, Context, CursorStyle, Entity, HitboxBehavior, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels, Point, Subscription, Window, canvas, div,
    fill, point, px, quad, rgb, size, transparent_black,
};

use crate::session::{OpenProject, Session};
use crate::theme;
use crate::window::frame_place;

/// The side of the corner that changes the size.
const CORNER: Pixels = px(10.0);

pub struct RegionBox {
    session: Entity<Session>,
    drag: Option<Drag>,
    /// Where the frame was last drawn.
    pub place: Bounds<Pixels>,
    _subscription: Subscription,
}

struct Drag {
    shown: Shown,
    /// Where the pointer went down, in percent of the picture.
    from: (f64, f64),
    resize: bool,
    /// Where the region would go if the pointer were let go now.
    to: Option<Region>,
}

/// A region on the screen.
#[derive(Clone)]
struct Shown {
    owner: EffectOwner,
    region: Region,
    /// Belongs to what is selected. A track's region is shown for its clips,
    /// but is only changed on the track.
    own: bool,
    map: PictureMap,
}

impl Shown {
    fn find(open: &OpenProject) -> Option<Self> {
        if open.player.is_playing() {
            return None;
        }
        let owner = open.target()?;
        let timeline = &open.timeline;
        let (effects, _) = owner.of(timeline)?;
        let own = effects.is_enabled(EffectKind::Region);
        let plan = PreparedTimeline::new(timeline).frame_at(open.player.position());
        let on_track = |id: &str| {
            let track = timeline.tracks.iter().find(|t| t.clip(id).is_some());
            track.map(|t| (t.id.clone(), t.locked))
        };
        let mut pictures = plan.layers.iter().flat_map(|layer| layer.pictures());
        let picture = pictures.find(|p| match &owner {
            EffectOwner::Clip(id) => p.clip.id == *id,
            // A clip with a region of its own does not show the track's.
            EffectOwner::Track(id) => {
                let clip = &p.clip.effects;
                on_track(&p.clip.id).is_some_and(|(track, _)| track == *id)
                    && !clip.is_enabled(EffectKind::Region)
            }
        })?;
        if !picture.effects.is_enabled(EffectKind::Region) {
            return None;
        }
        let locked = on_track(&picture.clip.id).is_some_and(|(_, locked)| locked);
        let frame = (timeline.width, timeline.height);
        Some(Self {
            region: picture.effects.region.params,
            own: own && !locked,
            map: PictureMap::new(picture, open.shape(picture.clip), frame),
            owner,
        })
    }

    fn at(&self, place: Bounds<Pixels>, x: f32, y: f32) -> Point<Pixels> {
        let at = (f64::from(x) / 100.0, f64::from(y) / 100.0);
        let (x, y) = self.map.picture_to_frame(at);
        let along = |start: Pixels, length: Pixels, share: f64| start + length * share as f32;
        point(
            along(place.left(), place.size.width, x),
            along(place.top(), place.size.height, y),
        )
    }

    /// The pointer in percent of the picture.
    fn pointer(&self, place: Bounds<Pixels>, at: Point<Pixels>) -> (f64, f64) {
        let share = |v: Pixels, length: Pixels| f64::from(v) / f64::from(length).max(1.0);
        let at = at - place.origin;
        let at = (
            share(at.x, place.size.width),
            share(at.y, place.size.height),
        );
        let (x, y) = self.map.frame_to_picture(at);
        (x * 100.0, y * 100.0)
    }

    /// The box and its free corner on the screen. The picture may be turned or
    /// flipped, so any corner can be the free one.
    fn outline(&self, place: Bounds<Pixels>) -> (Bounds<Pixels>, Point<Pixels>) {
        let r = &self.region;
        let a = self.at(place, r.x, r.y);
        let b = self.at(place, r.x + r.width, r.y + r.height);
        let origin = point(a.x.min(b.x), a.y.min(b.y));
        let far = point(a.x.max(b.x), a.y.max(b.y));
        (Bounds::from_corners(origin, far), b)
    }
}

fn own_region(open: &OpenProject) -> Option<Shown> {
    Shown::find(open).filter(|shown| shown.own)
}

/// Whether there is a box of a region that can be moved.
pub fn has_region(open: &OpenProject) -> bool {
    own_region(open).is_some()
}

/// Whether the box of a region that can be moved is at a place in the window.
/// The frame is at `place`.
pub fn region_at(open: &OpenProject, place: Bounds<Pixels>, at: Point<Pixels>) -> bool {
    own_region(open).is_some_and(|shown| {
        let (outline, corner) = shown.outline(place);
        let handle = Bounds::centered_at(corner, size(CORNER, CORNER)).dilate(px(4.0));
        outline.contains(&at) || handle.contains(&at)
    })
}

/// Where a region goes when the pointer moves by some percent of the picture.
/// It stays inside the picture.
fn dragged(region: Region, (dx, dy): (f64, f64), resize: bool) -> Region {
    let place = |start: f32, by: f64, low: f32, high: f32| {
        let to = ((f64::from(start) + by) * 10.0).round() / 10.0;
        (to as f32).clamp(low, high.max(low))
    };
    let Region {
        x,
        y,
        width,
        height,
        ..
    } = region;
    if resize {
        Region {
            width: place(width, dx, 1.0, 100.0 - x),
            height: place(height, dy, 1.0, 100.0 - y),
            ..region
        }
    } else {
        Region {
            x: place(x, dx, 0.0, 100.0 - width),
            y: place(y, dy, 0.0, 100.0 - height),
            ..region
        }
    }
}

impl RegionBox {
    pub fn new(session: Entity<Session>, cx: &mut Context<Self>) -> Self {
        Self {
            _subscription: cx.observe(&session, |_, _, cx| cx.notify()),
            session,
            drag: None,
            place: Bounds::default(),
        }
    }

    fn shown(&self, cx: &App) -> Option<Shown> {
        Shown::find(self.session.read(cx).open.as_ref()?)
    }

    fn pressed(&mut self, at: Point<Pixels>, resize: bool, cx: &mut Context<Self>) {
        self.drag = self.shown(cx).map(|shown| Drag {
            from: shown.pointer(self.place, at),
            shown,
            resize,
            to: None,
        });
        cx.notify();
    }

    fn moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let Some(drag) = &mut self.drag else { return };
        if event.pressed_button != Some(MouseButton::Left) {
            // Let go where this window does not see it.
            self.released(cx);
            return;
        }
        let at = drag.shown.pointer(self.place, event.position);
        let by = (at.0 - drag.from.0, at.1 - drag.from.1);
        let to = dragged(drag.shown.region, by, drag.resize);
        drag.to = (to != drag.shown.region).then_some(to);
        let owner = drag.shown.owner.clone();
        self.session.update(cx, |s, cx| {
            let set = |e: &mut Effects| e.region.params = to;
            s.preview(|t| t.set_effects(&owner, set), cx);
        });
    }

    fn released(&mut self, cx: &mut Context<Self>) {
        if let Some(Drag {
            shown,
            to: Some(to),
            ..
        }) = self.drag.take()
        {
            self.session.update(cx, |s, cx| {
                let set = |e: &mut Effects| e.region.params = to;
                s.edit("Move region", |t| t.set_effects(&shown.owner, set), cx);
            });
        }
        cx.notify();
    }
}

impl Render for RegionBox {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let layer = div().absolute().inset_0();
        let Some(shown) = self.shown(cx) else {
            return layer;
        };
        let open = self.session.read(cx).open.as_ref();
        let shape = open.map_or((1, 1), |o| (o.timeline.width, o.timeline.height));
        let this = cx.entity();
        let held = self.drag.as_ref().map(|d| d.resize);
        layer.child(
            canvas(
                {
                    let this = this.clone();
                    move |bounds, window, cx| {
                        let (place, _) = frame_place(bounds, shape, window.scale_factor());
                        this.update(cx, |this, _| this.place = place);
                        let (outline, corner) = shown.outline(place);
                        let handle = Bounds::centered_at(corner, size(CORNER, CORNER));
                        let hitboxes = shown.own.then(|| {
                            let inside = window.insert_hitbox(outline, HitboxBehavior::Normal);
                            let grip = handle.dilate(px(4.0));
                            (
                                inside,
                                window.insert_hitbox(grip, HitboxBehavior::BlockMouse),
                            )
                        });
                        (outline, handle, hitboxes, shown)
                    }
                },
                move |bounds, (outline, handle, hitboxes, shown), window, _| {
                    // What sticks out of the preview must not cover other panels.
                    window.with_content_mask(Some(gpui_kit::ContentMask { bounds }), |window| {
                        let style = match shown.own {
                            true => BorderStyle::Solid,
                            false => BorderStyle::Dashed,
                        };
                        let line = rgb(theme::WARNING);
                        window.paint_quad(quad(
                            outline,
                            px(0.0),
                            transparent_black(),
                            px(1.5),
                            line,
                            style,
                        ));
                        if shown.own {
                            window.paint_quad(fill(handle, line));
                        }
                    });
                    let Some((inside, grip)) = hitboxes else {
                        return;
                    };
                    let resize = match shown.flipped() {
                        true => CursorStyle::ResizeUpRightDownLeft,
                        false => CursorStyle::ResizeUpLeftDownRight,
                    };
                    match held {
                        Some(true) => window.set_window_cursor_style(resize),
                        Some(false) => window.set_window_cursor_style(CursorStyle::ClosedHand),
                        None => {
                            window.set_cursor_style(CursorStyle::OpenHand, &inside);
                            window.set_cursor_style(resize, &grip);
                        }
                    }
                    window.on_mouse_event({
                        let this = this.clone();
                        move |event: &MouseDownEvent, phase, window, cx| {
                            let over_grip = grip.is_hovered(window);
                            let over = over_grip || inside.is_hovered(window);
                            if phase.bubble() && event.button == MouseButton::Left && over {
                                this.update(cx, |this, cx| {
                                    this.pressed(event.position, over_grip, cx);
                                });
                            }
                        }
                    });
                    // Dragging goes on outside the box.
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
            .size_full(),
        )
    }
}

impl Shown {
    /// Whether the free corner is at the top right or bottom left.
    fn flipped(&self) -> bool {
        let origin = self.map.picture_to_frame((0.0, 0.0));
        let corner = self.map.picture_to_frame((1.0, 1.0));
        (corner.0 > origin.0) != (corner.1 > origin.1)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regions_stay_inside_the_picture() {
        let region = Region {
            x: 10.0,
            y: 60.0,
            width: 30.0,
            height: 20.0,
            ..Region::default()
        };
        let at = |r: Region| (r.x, r.y, r.width, r.height);
        let moved = dragged(region, (5.04, -10.0), false);
        assert_eq!(at(moved), (15.0, 50.0, 30.0, 20.0));
        let moved = dragged(region, (500.0, 500.0), false);
        assert_eq!(at(moved), (70.0, 80.0, 30.0, 20.0));
        let sized = dragged(region, (-90.0, 90.0), true);
        assert_eq!(at(sized), (10.0, 60.0, 1.0, 40.0));
    }
}

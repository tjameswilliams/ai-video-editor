//! Where things are on the timeline, and what is under the pointer.
//!
//! Positions are logical pixels from the top left of the timeline panel.

use ave_core::edit::Edge;
use ave_core::model::{Clip, Id, Marker, Timeline, Track, TrackKind};

/// Width of the track names on the left.
pub const NAMES: f64 = 160.0;
/// Height of the time ruler on top.
pub const RULER: f64 = 24.0;
/// Height of the flags of markers, at the top of the ruler. The playhead is held
/// below them.
pub const FLAG: f64 = 11.0;
/// How far from its middle a flag is held.
const FLAG_REACH: f64 = 6.0;
/// How close to a clip's edge the pointer trims instead of moves.
const GRIP: f64 = 6.0;
/// Pixels per second.
pub const ZOOM: std::ops::RangeInclusive<f64> = 0.5..=600.0;
/// Empty time kept after the end, in pixels.
const SPARE: f64 = 200.0;

/// Which part of the timeline the panel shows.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct View {
    /// Pixels per second.
    pub zoom: f64,
    /// Pixels scrolled off the left and the top.
    pub scroll: (f64, f64),
    pub size: (f64, f64),
}

/// What is under the pointer.
#[derive(Debug, Clone, PartialEq)]
pub enum Hit {
    Ruler,
    /// The flag of a marker.
    Marker(Id),
    /// The name of a track.
    Name(usize),
    /// A clip or a graphic.
    Clip {
        id: Id,
        track: usize,
        /// Set when the pointer is at one end.
        edge: Option<Edge>,
    },
    /// An empty stretch of a track.
    Track(usize),
    Nothing,
}

pub fn row_height(kind: TrackKind) -> f64 {
    match kind {
        TrackKind::Video => 56.0,
        TrackKind::Audio => 44.0,
        TrackKind::Graphics => 36.0,
    }
}

impl Default for View {
    fn default() -> Self {
        Self {
            zoom: 50.0,
            scroll: (0.0, 0.0),
            size: (0.0, 0.0),
        }
    }
}

impl View {
    pub fn x_of(&self, time: f64) -> f64 {
        NAMES + time * self.zoom - self.scroll.0
    }

    /// The time under a pixel, never before the start.
    pub fn time_at(&self, x: f64) -> f64 {
        ((x - NAMES + self.scroll.0) / self.zoom).max(0.0)
    }

    /// Top and height of each track.
    pub fn rows<'a>(&self, timeline: &'a Timeline) -> impl Iterator<Item = (f64, f64)> + 'a {
        let mut top = RULER - self.scroll.1;
        timeline.tracks.iter().map(move |track| {
            let height = row_height(track.kind);
            top += height;
            (top - height, height)
        })
    }

    pub fn track_at(&self, timeline: &Timeline, y: f64) -> Option<usize> {
        self.rows(timeline)
            .position(|(top, height)| y >= top.max(RULER) && y < top + height)
    }

    pub fn hit(&self, timeline: &Timeline, (x, y): (f64, f64)) -> Hit {
        if y < RULER {
            if x < NAMES {
                return Hit::Nothing;
            }
            let away = |m: &&Marker| (self.x_of(m.time) - x).abs();
            let near = timeline.markers.iter().filter(|m| away(m) <= FLAG_REACH);
            let near = near.min_by(|a, b| away(a).total_cmp(&away(b)));
            return match near.filter(|_| y < FLAG) {
                Some(marker) => Hit::Marker(marker.id.clone()),
                None => Hit::Ruler,
            };
        }
        let Some(track) = self.track_at(timeline, y) else {
            return Hit::Nothing;
        };
        if x < NAMES {
            return Hit::Name(track);
        }
        // Where clips overlap, the later one is drawn on top. Of graphics it is
        // the last in the list.
        let Track {
            clips, overlays, ..
        } = &timeline.tracks[track];
        let under = |start: f64, end: f64| {
            let (left, right) = (self.x_of(start), self.x_of(end));
            (x >= left && x < right).then_some((left, right))
        };
        let overlay = overlays
            .iter()
            .rev()
            .find_map(|o| Some((&o.id, under(o.start, o.end)?)));
        let clip = clips
            .iter()
            .filter_map(|c| Some((c, under(c.start, c.end())?)))
            .max_by(|(a, _), (b, _)| a.start.total_cmp(&b.start))
            .map(|(clip, span)| (&clip.id, span));
        let Some((id, (left, right))) = overlay.or(clip) else {
            return Hit::Track(track);
        };
        // Short clips keep a middle to move them by.
        let grip = GRIP.min((right - left) / 4.0);
        let edge = if x < left + grip {
            Some(Edge::Start)
        } else if x >= right - grip {
            Some(Edge::End)
        } else {
            None
        };
        Hit::Clip {
            id: id.clone(),
            track,
            edge,
        }
    }

    /// Keeps the scroll position within the timeline.
    pub fn limit(&mut self, timeline: &Timeline) {
        self.zoom = self.zoom.clamp(*ZOOM.start(), *ZOOM.end());
        let last = timeline.markers.last().map_or(0.0, |m| m.time);
        let wide = timeline.duration().max(last) * self.zoom + SPARE - (self.size.0 - NAMES);
        let tall: f64 = timeline.tracks.iter().map(|t| row_height(t.kind)).sum();
        let tall = tall - (self.size.1 - RULER);
        self.scroll.0 = self.scroll.0.clamp(0.0, wide.max(0.0));
        self.scroll.1 = self.scroll.1.clamp(0.0, tall.max(0.0));
    }

    /// Changes the zoom while the time at `x` stays where it is.
    pub fn zoom_around(&mut self, x: f64, zoom: f64) {
        let time = self.time_at(x);
        self.zoom = zoom.clamp(*ZOOM.start(), *ZOOM.end());
        self.scroll.0 = (time * self.zoom + NAMES - x).max(0.0);
    }

    /// Shows the whole timeline.
    pub fn fit(&mut self, timeline: &Timeline) {
        let duration = timeline.duration();
        if duration > 0.0 {
            let room = (self.size.0 - NAMES) * 0.95;
            self.zoom = (room / duration).clamp(*ZOOM.start(), *ZOOM.end());
            self.scroll.0 = 0.0;
        }
    }

    /// Turns to the next page when the playhead leaves this one.
    pub fn follow(&mut self, time: f64) {
        let x = self.x_of(time);
        if x < NAMES || x > self.size.0 - 20.0 {
            self.scroll.0 = (time * self.zoom - 20.0).max(0.0);
        }
    }

    /// Seconds between marks on the ruler, and how many marks to a label.
    pub fn marks(&self) -> (f64, u32) {
        const STEPS: [(f64, u32); 9] = [
            (0.1, 10),
            (0.5, 10),
            (1.0, 5),
            (2.0, 5),
            (5.0, 6),
            (10.0, 6),
            (30.0, 4),
            (60.0, 5),
            (300.0, 4),
        ];
        let fits = |(step, _): &&(f64, u32)| step * self.zoom >= 8.0;
        *STEPS.iter().find(fits).unwrap_or(&STEPS[8])
    }
}

/// Times that what is dragged lines up with: where everything that stays put starts
/// and ends, the playhead, and the markers.
pub fn snap_points(timeline: &Timeline, moving: &[Id], playhead: f64) -> Vec<f64> {
    let stays = |c: &&Clip| {
        let moves = |id: &Id| moving.contains(id);
        !moves(&c.id) && !c.leader().is_some_and(moves)
    };
    let clips = timeline.tracks.iter().flat_map(|t| &t.clips).filter(stays);
    let overlays = timeline.tracks.iter().flat_map(|t| &t.overlays);
    let overlays = overlays.filter(|o| !moving.contains(&o.id));
    let spans = clips.map(|c| [c.start, c.end()]);
    let spans = spans.chain(overlays.map(|o| [o.start, o.end])).flatten();
    let markers = timeline.markers.iter();
    let markers = markers.filter(|m| !moving.contains(&m.id));
    let markers = markers.map(|m| m.time);
    spans.chain(markers).chain([0.0, playhead]).collect()
}

/// How far to move so that one of `edges` is exactly on a point, if one is
/// within `reach`. The nearest wins.
pub fn snap(points: &[f64], edges: &[f64], reach: f64) -> Option<f64> {
    let moves = edges.iter().flat_map(|e| points.iter().map(move |p| p - e));
    let near = moves.filter(|by| by.abs() <= reach);
    near.min_by(|a, b| a.abs().total_cmp(&b.abs()))
}

/// Minutes, seconds and hundredths.
pub fn clock(seconds: f64) -> String {
    // Less than a thousandth short of the next hundredth is only rounding.
    let hundredths = (seconds.max(0.0) * 100.0 + 0.1).floor() as u64;
    let (minutes, rest) = (hundredths / 6000, hundredths % 6000);
    format!("{minutes:02}:{:02}.{:02}", rest / 100, rest % 100)
}

/// For the ruler: `12s`, `1:05`, `2m`.
pub fn short_clock(seconds: f64) -> String {
    let whole = seconds.round() as u64;
    match (whole / 60, whole % 60) {
        (0, s) => format!("{s}s"),
        (m, 0) => format!("{m}m"),
        (m, s) => format!("{m}:{s:02}"),
    }
}

/// The largest area of a shape that fits in a space, centered and on whole
/// pixels with even sides: left, top, width and height.
pub fn fit_inside(space: (f64, f64), shape: (u32, u32)) -> (f64, f64, u32, u32) {
    let (width, height) = (f64::from(shape.0.max(1)), f64::from(shape.1.max(1)));
    let scale = (space.0 / width).min(space.1 / height).max(0.0);
    let even = |length: f64| ((length * scale / 2.0).floor() as u32 * 2).max(2);
    let (w, h) = (even(width), even(height));
    let left = ((space.0 - f64::from(w)) / 2.0).floor();
    let top = ((space.1 - f64::from(h)) / 2.0).floor();
    (left, top, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ave_core::model::Overlay;

    fn timeline() -> Timeline {
        let clip = |id: &str, start: f64, length: f64| Clip {
            id: id.into(),
            start,
            trim_end: length,
            media_duration: length,
            ..Clip::default()
        };
        let track = |kind, clips| Track {
            kind,
            clips,
            ..Track::default()
        };
        Timeline {
            tracks: vec![
                track(
                    TrackKind::Video,
                    vec![clip("a", 1.0, 3.0), clip("b", 3.5, 2.0)],
                ),
                track(TrackKind::Audio, vec![clip("c", 0.0, 10.0)]),
            ],
            ..Timeline::default()
        }
    }

    fn view() -> View {
        View {
            zoom: 100.0,
            scroll: (0.0, 0.0),
            size: (1160.0, 124.0),
        }
    }

    fn clip_hit(id: &str, track: usize, edge: Option<Edge>) -> Hit {
        let id = id.into();
        Hit::Clip { id, track, edge }
    }

    #[test]
    fn the_pointer_finds_clips_edges_and_tracks() {
        let (t, v) = (timeline(), view());
        assert_eq!(v.hit(&t, (300.0, 10.0)), Hit::Ruler);
        assert_eq!(v.hit(&t, (20.0, 10.0)), Hit::Nothing);
        assert_eq!(v.hit(&t, (20.0, 30.0)), Hit::Name(0));
        assert_eq!(v.hit(&t, (20.0, 90.0)), Hit::Name(1));
        assert_eq!(v.hit(&t, (200.0, 30.0)), Hit::Track(0));
        assert_eq!(v.hit(&t, (400.0, 30.0)), clip_hit("a", 0, None));
        assert_eq!(
            v.hit(&t, (262.0, 30.0)),
            clip_hit("a", 0, Some(Edge::Start))
        );
        assert_eq!(v.hit(&t, (708.0, 30.0)), clip_hit("b", 0, Some(Edge::End)));
        assert_eq!(v.hit(&t, (400.0, 90.0)), clip_hit("c", 1, None));
        assert_eq!(v.hit(&t, (400.0, 400.0)), Hit::Nothing);
        // From 3.5 s both clips are there, and b is on top.
        assert_eq!(v.hit(&t, (530.0, 30.0)), clip_hit("b", 0, None));

        let mut with_graphics = t.clone();
        let overlay = |id: &str, start, end| Overlay {
            id: id.into(),
            start,
            end,
            ..Overlay::default()
        };
        with_graphics.tracks.insert(
            0,
            Track {
                kind: TrackKind::Graphics,
                overlays: vec![overlay("x", 1.0, 4.0), overlay("y", 0.5, 2.0)],
                ..Track::default()
            },
        );
        let hit = |x| v.hit(&with_graphics, (NAMES + x, 30.0));
        assert_eq!(hit(150.0), clip_hit("y", 0, None));
        assert_eq!(hit(199.0), clip_hit("y", 0, Some(Edge::End)));
        assert_eq!(hit(250.0), clip_hit("x", 0, None));
        assert_eq!(hit(450.0), Hit::Track(0));
    }

    #[test]
    fn scrolled_tracks_hide_behind_the_ruler() {
        let t = timeline();
        let v = View {
            scroll: (200.0, 30.0),
            ..view()
        };
        assert_eq!(v.hit(&t, (170.0, 10.0)), Hit::Ruler);
        assert_eq!(v.hit(&t, (170.0, 26.0)), clip_hit("a", 0, None));
        assert_eq!(v.hit(&t, (170.0, 55.0)), clip_hit("c", 1, None));
        assert_eq!(v.time_at(v.x_of(4.2)), 4.2);
        assert_eq!(v.time_at(-500.0), 0.0);
    }

    #[test]
    fn short_clips_can_still_be_moved() {
        let mut t = timeline();
        t.tracks[0].clips[0].trim_end = 0.08;
        assert_eq!(view().hit(&t, (264.0, 30.0)), clip_hit("a", 0, None));
    }

    #[test]
    fn zooming_keeps_the_time_under_the_pointer() {
        let mut v = view();
        let time = v.time_at(700.0);
        v.zoom_around(700.0, 250.0);
        assert!((v.time_at(700.0) - time).abs() < 1e-9);
        v.zoom_around(700.0, 1e9);
        assert_eq!(v.zoom, *ZOOM.end());
    }

    #[test]
    fn scrolling_stops_at_the_ends() {
        let t = timeline();
        let mut v = View {
            scroll: (1e6, 1e6),
            ..view()
        };
        v.limit(&t);
        // 10 s at 100 pixels, the spare room, and 1000 pixels of space.
        assert_eq!(v.scroll, (200.0, 0.0));
        v.scroll = (-5.0, -5.0);
        v.limit(&t);
        assert_eq!(v.scroll, (0.0, 0.0));
    }

    #[test]
    fn fitting_and_following_keep_things_in_sight() {
        let t = timeline();
        let mut v = view();
        v.scroll.0 = 400.0;
        v.fit(&t);
        assert_eq!((v.zoom, v.scroll.0), (95.0, 0.0));
        v.zoom = 500.0;
        v.follow(1.0);
        assert_eq!(v.scroll.0, 0.0);
        v.follow(5.0);
        assert!((NAMES..v.size.0).contains(&v.x_of(5.0)));
        v.follow(0.0);
        assert_eq!(v.scroll.0, 0.0);
    }

    #[test]
    fn flags_are_held_above_the_playhead() {
        let mut t = timeline();
        let color = ave_core::markers::USUAL_COLOR;
        let id = t.add_marker(2.0, "", color).unwrap();
        let v = View::default();
        let x = v.x_of(2.0);
        assert_eq!(v.hit(&t, (x - 5.0, 3.0)), Hit::Marker(id));
        assert_eq!(v.hit(&t, (x, FLAG + 1.0)), Hit::Ruler);
        assert_eq!(v.hit(&t, (x + 8.0, 3.0)), Hit::Ruler);
    }

    #[test]
    fn dragged_clips_line_up_with_what_stays() {
        let mut t = timeline();
        t.markers.push(Marker {
            id: "m".into(),
            time: 7.0,
            name: String::new(),
            color: ave_core::markers::USUAL_COLOR,
        });
        // Sound that moves along is nothing to line up with.
        t.tracks[1].clips[0].linked_clip = Some("a".into());
        t.tracks[1].clips[0].locked = true;
        let points = snap_points(&t, &["a".into()], 6.2);
        assert_eq!(points, [3.5, 5.5, 7.0, 0.0, 6.2]);
        // A marker does not line up with itself.
        assert!(!snap_points(&t, &["m".into()], 6.2).contains(&7.0));
        // The end of a clip from 3.95 to 6.95 is nearest to the marker.
        let by = snap(&points, &[3.95, 6.95], 0.1).unwrap();
        assert!((by - 0.05).abs() < 1e-9);
        assert_eq!(snap(&points, &[4.5], 0.1), None);
    }

    #[test]
    fn ruler_marks_never_crowd() {
        for zoom in [0.5, 3.0, 20.0, 50.0, 300.0, 600.0] {
            let v = View { zoom, ..view() };
            let (step, per_label) = v.marks();
            assert!(step * zoom >= 8.0);
            assert!(step * zoom * f64::from(per_label) >= 40.0, "{zoom}");
        }
    }

    #[test]
    fn times_read_well() {
        assert_eq!(clock(0.0), "00:00.00");
        assert_eq!(clock(65.25), "01:05.25");
        // 59 frames at 30 a second, a hair below in floating point.
        assert_eq!(clock(0.29), "00:00.29");
        assert_eq!(clock(59.999_999), "01:00.00");
        assert_eq!(short_clock(12.0), "12s");
        assert_eq!(short_clock(120.0), "2m");
        assert_eq!(short_clock(65.0), "1:05");
    }

    #[test]
    fn the_picture_fits_its_space() {
        assert_eq!(
            fit_inside((1000.0, 1000.0), (1920, 1080)),
            (0.0, 219.0, 1000, 562)
        );
        assert_eq!(
            fit_inside((1000.0, 500.0), (1080, 1920)),
            (360.0, 0.0, 280, 500)
        );
        assert_eq!(fit_inside((0.0, 0.0), (1920, 1080)).2, 2);
    }
}

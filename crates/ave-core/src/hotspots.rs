//! Hotspots: places where something happens, such as a click in a screen
//! recording. Zooms follow from them.

use serde::{Deserialize, Serialize};

use crate::easing::Easing;
use crate::edit::EditError;
use crate::model::{Clip, Timeline, TrackKind};
use crate::settings::MAX_ZOOM;
use crate::zoom::{Zoom, to_shown};

/// Zooms this close together, in seconds, become one if they fit. Going out and
/// in again at once is hard to watch.
const MERGE_GAP: f64 = 2.5;
/// They fit if this much of the closeness is left. A zoom that shows everything
/// shows nothing well.
const MOSTLY: f64 = 0.75;
/// How long a zoom stays at least before the next one takes over.
const STAY: f64 = 1.5;
/// Room around the targets of a zoom that shows several, in percent.
const AROUND: f64 = 8.0;
/// What is left of a zoom next to another one has to last this long.
const LEAST: f64 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HotspotKind {
    #[default]
    Click,
    Typing,
    Scroll,
    /// Something to look at.
    Look,
}

impl HotspotKind {
    pub const ALL: [Self; 4] = [Self::Click, Self::Typing, Self::Scroll, Self::Look];

    pub fn name(self) -> &'static str {
        match self {
            Self::Click => "Click",
            Self::Typing => "Typing",
            Self::Scroll => "Scrolling",
            Self::Look => "Look here",
        }
    }
}

/// A place on the source file, so trims, speed and turning never move it off
/// what it marks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hotspot {
    /// Seconds in the source file.
    pub time: f64,
    /// In percent of the source picture, before flips and rotation.
    pub x: f64,
    pub y: f64,
    pub kind: HotspotKind,
    pub scale: f64,
    /// How many seconds the zoom begins before it and ends after it.
    pub before: f64,
    pub after: f64,
    pub ramp_in: f64,
    pub ramp_out: f64,
    #[serde(default)]
    pub easing: Easing,
    /// Does not zoom for now.
    #[serde(default)]
    pub off: bool,
    #[serde(default)]
    pub name: String,
}

impl Hotspot {
    pub fn new(kind: HotspotKind, time: f64, (x, y): (f64, f64)) -> Self {
        let mut hotspot = Self {
            time,
            x,
            y,
            kind,
            scale: 1.0,
            before: 0.0,
            after: 0.0,
            ramp_in: 0.3,
            ramp_out: 0.55,
            easing: Easing::default(),
            off: false,
            name: String::new(),
        };
        hotspot.become_kind(kind);
        hotspot
    }

    /// Changes the kind, and takes over how close and long that usually zooms.
    /// What follows a click often takes longer than the click.
    pub fn become_kind(&mut self, kind: HotspotKind) {
        self.kind = kind;
        (self.scale, self.before, self.after) = match kind {
            HotspotKind::Click => (2.3, 0.5, 3.0),
            HotspotKind::Typing => (1.8, 0.5, 4.0),
            HotspotKind::Scroll => (1.4, 0.4, 2.5),
            HotspotKind::Look => (1.5, 0.3, 3.0),
        };
    }

    fn is_valid(&self) -> bool {
        let length = |v: f64| v.is_finite() && v >= 0.0;
        let percent = |v: f64| (0.0..=100.0).contains(&v);
        let lengths = [self.before, self.after, self.ramp_in, self.ramp_out];
        percent(self.x)
            && percent(self.y)
            && (1.0..=MAX_ZOOM).contains(&self.scale)
            && length(self.time)
            && lengths.into_iter().all(length)
            && self.before + self.after >= LEAST
    }
}

/// A zoom, and which of the clip's hotspots it is for.
#[derive(Debug, Clone, PartialEq)]
pub struct HotspotZoom {
    pub zoom: Zoom,
    pub hotspots: Vec<usize>,
}

impl Clip {
    /// The zooms that follow from the hotspots, in order of time. They give way
    /// to zooms that were placed by hand.
    ///
    /// Those outside the trim count too, so that cutting a clip in two changes
    /// nothing about how it looks.
    pub fn hotspot_zooms(&self) -> Vec<HotspotZoom> {
        if self.freeze_at.is_some() {
            return vec![];
        }
        let on = self.hotspots.iter().enumerate().filter(|(_, h)| !h.off);
        let mut spots: Vec<_> = on
            .map(|(i, h)| (i, h, self.footage_to_local(h.time)))
            .collect();
        spots.sort_by(|a, b| a.2.total_cmp(&b.2));

        let mut groups: Vec<(HotspotZoom, Reach)> = vec![];
        for (index, spot, time) in spots {
            let (x, y) = to_shown((spot.x, spot.y), self);
            let (mut start, mut end) = (time - spot.before, time + spot.after);
            if let Some((group, reach)) = groups.last_mut()
                && start - group.zoom.end <= MERGE_GAP
                && reach.with(x, y, spot.scale).fits()
            {
                let zoom = &mut group.zoom;
                zoom.start = zoom.start.min(start);
                zoom.end = zoom.end.max(end);
                zoom.ramp_in = zoom.ramp_in.max(spot.ramp_in);
                zoom.ramp_out = zoom.ramp_out.max(spot.ramp_out);
                *reach = reach.with(x, y, spot.scale);
                (zoom.x, zoom.y) = reach.middle();
                zoom.scale = reach.scale.min(reach.most_scale());
                group.hotspots.push(index);
                continue;
            }
            if let Some((HotspotZoom { zoom, .. }, _)) = groups.last_mut()
                && start < zoom.end
            {
                zoom.end = zoom.end.min(start.max(zoom.start + STAY));
                start = start.max(zoom.end);
                end = end.max(start + STAY);
            }
            let zoom = Zoom {
                start,
                end,
                ramp_in: spot.ramp_in,
                ramp_out: spot.ramp_out,
                x,
                y,
                scale: spot.scale,
                easing: spot.easing,
                track: None,
            };
            let hotspots = vec![index];
            groups.push((HotspotZoom { zoom, hotspots }, Reach::at(x, y, spot.scale)));
        }
        let groups = groups.into_iter().map(|(group, _)| group);
        groups.filter_map(|g| self.beside_own_zooms(g)).collect()
    }

    /// Every zoom of the clip in order of time.
    pub fn all_zooms(&self) -> Vec<Zoom> {
        let mut all = self.zooms.clone();
        all.extend(self.hotspot_zooms().into_iter().map(|z| z.zoom));
        all.sort_by(|a, b| a.start.total_cmp(&b.start));
        all
    }

    /// The longest stretch of it that no zoom placed by hand takes.
    fn beside_own_zooms(&self, mut group: HotspotZoom) -> Option<HotspotZoom> {
        let mut free = vec![(group.zoom.start, group.zoom.end)];
        for own in &self.zooms {
            let around = |(from, to): (f64, f64)| {
                let before = (from, to.min(own.start));
                let after = (from.max(own.end), to);
                let is_apart = own.end <= from || own.start >= to;
                let left = if is_apart {
                    vec![(from, to)]
                } else {
                    vec![before, after]
                };
                left.into_iter().filter(|(from, to)| to > from)
            };
            free = free.into_iter().flat_map(around).collect();
        }
        let length = |(from, to): &(f64, f64)| to - from;
        let longest = free
            .into_iter()
            .max_by(|a, b| length(a).total_cmp(&length(b)))?;
        (group.zoom.start, group.zoom.end) = longest;
        (length(&longest) >= LEAST).then_some(group)
    }

    /// Like [`Clip::source_to_local`], but goes on at the same speed outside of
    /// the trim.
    fn footage_to_local(&self, source: f64) -> f64 {
        let length = self.trim_end - self.trim_start;
        let played = if self.reverse {
            self.trim_end - source
        } else {
            source - self.trim_start
        };
        let speed = |ramp: f64| if ramp > 0.0 { 1.0 } else { self.speed };
        if played < 0.0 {
            played / speed(self.speed_ramp_in)
        } else if played > length {
            self.duration() + (played - length) / speed(self.speed_ramp_out)
        } else {
            self.source_to_local(source)
        }
    }

    /// Whether what a hotspot marks is in the part that plays.
    pub fn plays_hotspot(&self, hotspot: &Hotspot) -> bool {
        (self.trim_start..=self.trim_end).contains(&hotspot.time)
    }
}

/// How the picture changed between two looks at a clip, a [`LOOK_EVERY`] apart.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Change {
    /// The middle of what changed, in percent of the source picture.
    pub x: f64,
    pub y: f64,
    /// Which share of the picture changed, from 0 to 1.
    pub share: f64,
    /// Which share of the rows changed in more than a spot.
    pub rows: f64,
    /// The size of the box around all that changed, in percent.
    pub width: f64,
    pub height: f64,
}

/// Seconds on the timeline between two looks.
pub const LOOK_EVERY: f64 = 0.5;

/// Less than this is noise, a blinking cursor or the pointer. On its own, at
/// least: letters of the usual size are smaller too, but follow each other.
const SPOT: f64 = 0.0008;
/// Less than this is not even a letter.
const LETTER: f64 = 0.0001;
/// The height of a line of text, and how far it goes on in one look, at most.
const LINE: f64 = 5.0;
const ONWARD: f64 = 12.0;
/// How many looks with new letters make typing, and how far they get.
const TYPED: usize = 4;
const PROGRESS: f64 = 2.0;
/// More than this is another page.
const PAGE: f64 = 0.18;
/// When this many rows move, the page scrolls.
const SCROLLS: f64 = 0.45;
/// How far what happens at one place may wander, in percent.
const WANDER: f64 = 14.0;
/// Changes that go on for longer than this come from typing, not from a click.
const CLICK: f64 = 1.2;
/// Looks in which nothing has to happen before something is over.
const PAUSE: usize = 3;
/// Nobody scrolls for longer. That is a film.
const LONGEST_SCROLL: f64 = 15.0;
/// How long to stay after something happened.
const LINGER: f64 = 1.5;

impl Clip {
    /// Seconds in the source file to look at for [`Clip::find_hotspots`], each a
    /// [`LOOK_EVERY`] after the one before.
    pub fn looks(&self) -> Vec<f64> {
        let count = (self.duration() / LOOK_EVERY).floor() as usize;
        let last = (self.trim_end - 0.01).max(self.trim_start);
        let at = |i: usize| self.local_to_source(i as f64 * LOOK_EVERY).min(last);
        (0..=count).map(at).collect()
    }

    /// Finds clicks, typing and scrolling in a screen recording by how the
    /// picture changes from one of the [`Clip::looks`] to the next. In other
    /// videos everything moves all the time, so there is nothing to find.
    pub fn find_hotspots(&self, changes: &[Change]) -> Vec<Hotspot> {
        let scrolls = |c: &Change| c.rows > SCROLLS;
        let is_spot = |c: &Change| !scrolls(c) && c.share > SPOT && c.share < PAGE;
        let moving = changes.iter().filter(|c| scrolls(c) || c.share >= PAGE);
        if moving.count() * 2 > changes.len() {
            return vec![];
        }
        let mut found = vec![];
        let mut first = 0;
        while first < changes.len() {
            if let Some((last, place)) = typing(&changes[first..]) {
                let mut spot = self.spot_at(HotspotKind::Typing, first, place);
                spot.after = spot
                    .after
                    .max(last as f64 * LOOK_EVERY + LOOK_EVERY + LINGER);
                found.extend(self.is_worth(first).then_some(spot));
                first += last + 1;
                continue;
            }
            let scrolls_first = scrolls(&changes[first]);
            let mut parts = vec![changes[first]];
            let mut last = first;
            if scrolls_first || is_spot(&changes[first]) {
                let goes_on = |c: &Change, (x, y): (f64, f64)| match scrolls_first {
                    true => scrolls(c),
                    false => is_spot(c) && (c.x - x).hypot(c.y - y) <= WANDER,
                };
                // Nobody types or scrolls without a pause.
                while let Some(next) = (last + 1..changes.len())
                    .take(PAUSE)
                    .find(|i| changes[*i].share > SPOT)
                    .filter(|i| goes_on(&changes[*i], average(&parts)))
                {
                    last = next;
                    parts.push(changes[next]);
                }
            }
            let lasts = (last - first) as f64 * LOOK_EVERY;
            let kind = if scrolls_first {
                // Once is another page, where nothing is worth a closer look.
                (last > first && lasts < LONGEST_SCROLL).then_some(HotspotKind::Scroll)
            } else if is_spot(&changes[first]) {
                Some(match lasts > CLICK {
                    true => HotspotKind::Typing,
                    false => HotspotKind::Click,
                })
            } else {
                None
            };
            if let Some(kind) = kind {
                let mut spot = self.spot_at(kind, first, average(&parts));
                spot.after = spot.after.max(lasts + LOOK_EVERY + LINGER);
                found.extend(self.is_worth(first).then_some(spot));
            }
            first = last + 1;
        }
        found
    }

    fn spot_at(&self, kind: HotspotKind, look: usize, place: (f64, f64)) -> Hotspot {
        Hotspot::new(kind, self.local_to_source(look as f64 * LOOK_EVERY), place)
    }

    /// A zoom just before the end is only in the way.
    fn is_worth(&self, look: usize) -> bool {
        look as f64 * LOOK_EVERY + LINGER <= self.duration()
    }

    /// Whether one of the hotspots marks about the same moment.
    pub fn has_hotspot_near(&self, hotspot: &Hotspot) -> bool {
        let time = self.footage_to_local(hotspot.time);
        let apart = |h: &Hotspot| (self.footage_to_local(h.time) - time).abs();
        self.hotspots.iter().any(|h| apart(h) < LINGER)
    }
}

/// Letters that follow each other on a line from the first change on. Returns
/// the last change with any, and the middle of the text.
fn typing(changes: &[Change]) -> Option<(usize, (f64, f64))> {
    let is_text =
        |c: &Change| (LETTER..PAGE).contains(&c.share) && c.height <= LINE && c.width <= ONWARD;
    let start = changes.first().filter(|c| is_text(c))?;
    let (mut last, mut count) = (0, 1);
    let mut farthest = start.x;
    // Nobody types without a pause.
    while let Some(next) = (last + 1..changes.len())
        .take(PAUSE)
        .find(|i| changes[*i].share >= LETTER)
        .filter(|i| {
            let (now, before) = (&changes[*i], &changes[last]);
            // Letters are taken back now and then.
            let on = now.x - before.x;
            is_text(now) && (now.y - start.y).abs() <= LINE / 2.0 && on.abs() <= ONWARD
        })
    {
        last = next;
        count += 1;
        farthest = farthest.max(changes[next].x);
    }
    let is_typing = count >= TYPED && farthest - start.x >= PROGRESS;
    is_typing.then_some((last, ((start.x + farthest) / 2.0, start.y)))
}

fn average(changes: &[Change]) -> (f64, f64) {
    let count = changes.len() as f64;
    let sum = |of: fn(&Change) -> f64| changes.iter().map(of).sum::<f64>();
    (sum(|c| c.x) / count, sum(|c| c.y) / count)
}

/// The box around the targets of a zoom.
#[derive(Clone, Copy)]
struct Reach {
    low: (f64, f64),
    high: (f64, f64),
    /// How close they want to be, at most.
    scale: f64,
}

impl Reach {
    fn at(x: f64, y: f64, scale: f64) -> Self {
        Self {
            low: (x, y),
            high: (x, y),
            scale,
        }
    }

    fn with(self, x: f64, y: f64, scale: f64) -> Self {
        Self {
            low: (self.low.0.min(x), self.low.1.min(y)),
            high: (self.high.0.max(x), self.high.1.max(y)),
            scale: self.scale.min(scale),
        }
    }

    fn fits(&self) -> bool {
        self.most_scale() >= MOSTLY * self.scale
    }

    fn middle(&self) -> (f64, f64) {
        let (low, high) = (self.low, self.high);
        ((low.0 + high.0) / 2.0, (low.1 + high.1) / 2.0)
    }

    /// The closest zoom that still shows all of it.
    fn most_scale(&self) -> f64 {
        let wide = (self.high.0 - self.low.0).max(self.high.1 - self.low.1);
        if wide <= 0.0 {
            return MAX_ZOOM;
        }
        (100.0 / (wide + 2.0 * AROUND)).clamp(1.0, MAX_ZOOM)
    }
}

impl Timeline {
    /// Adds a hotspot, keeping them in order of time in the file. Returns its
    /// place.
    pub fn add_hotspot(&mut self, clip: &str, hotspot: Hotspot) -> Result<usize, EditError> {
        self.check_hotspot(clip, &hotspot, None)?;
        let all = &mut self.clip_mut(clip).expect("just checked").hotspots;
        let at = all.partition_point(|h| h.time <= hotspot.time);
        all.insert(at, hotspot);
        Ok(at)
    }

    /// Replaces the hotspot at `index`. Returns its new place.
    pub fn set_hotspot(
        &mut self,
        clip: &str,
        index: usize,
        hotspot: Hotspot,
    ) -> Result<usize, EditError> {
        self.check_hotspot(clip, &hotspot, Some(index))?;
        self.remove_hotspot(clip, index)?;
        self.add_hotspot(clip, hotspot)
    }

    pub fn remove_hotspot(&mut self, clip: &str, index: usize) -> Result<(), EditError> {
        self.editable(clip)?;
        let all = &mut self.clip_mut(clip).expect("just found").hotspots;
        if index >= all.len() {
            return Err(EditError::HotspotNotFound);
        }
        all.remove(index);
        Ok(())
    }

    fn check_hotspot(
        &self,
        id: &str,
        hotspot: &Hotspot,
        replaces: Option<usize>,
    ) -> Result<(), EditError> {
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if replaces.is_some_and(|i| i >= clip.hotspots.len()) {
            return Err(EditError::HotspotNotFound);
        }
        if !hotspot.is_valid() || clip.freeze_at.is_some() {
            return Err(EditError::InvalidValue);
        }
        if !clip.plays_hotspot(hotspot) {
            return Err(EditError::OutsideClip);
        }
        Ok(())
    }
}

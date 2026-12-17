//! Sharper copies of zooms. A close zoom has fewer pixels than the frame, so a
//! model can make a copy of that part with more of them. The copy then takes
//! the place of the footage while the zoom plays.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::edit::{EditError, SAME_TIME};
use crate::effects::EffectKind;
use crate::model::{Clip, Id, Placement, Timeline, Track, TrackKind};
use crate::zoom::Zoom;

/// Effects that sit at a place in the whole picture. A copy shows only a part
/// of that, so these are drawn into it. All others are drawn on the copy.
const IN_COPY: [EffectKind; 2] = [EffectKind::Region, EffectKind::Letterbox];

/// What a zoom shows, made sharper.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharpCopy {
    /// Files that play one after the other, with how long each lasts.
    pub files: Vec<SharpFile>,
    /// When the first of them begins, in seconds after the zoom. Frames of the
    /// project rarely start with the zoom, and this keeps the two in step.
    #[serde(default)]
    pub delay: f64,
    /// The shape of the picture. That of the files may be off by some pixels.
    pub width: u32,
    pub height: u32,
    /// Stands for everything that the copy was made from. It is only used as
    /// long as that is the same.
    pub of: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharpFile {
    pub file: String,
    pub duration: f64,
}

/// What a sharper copy is made from.
#[derive(Debug, Clone, PartialEq)]
pub struct ZoomedPart {
    /// Only the time that the zoom plays, with the zoom itself and what else
    /// has to be in the copy. It starts at 0 and fills the frame.
    pub clip: Clip,
    /// See [`SharpCopy::of`].
    pub key: String,
}

/// A clip that is drawn in place of another for a while.
#[derive(Debug, Clone, PartialEq)]
pub struct StandIn {
    pub clip: Clip,
    /// Width and height of the picture it replaces.
    pub shape: (f64, f64),
}

impl Track {
    /// Clips that show the sharper copies of a clip's zooms, in order of time.
    pub(crate) fn stand_ins(&self, clip: &Clip) -> Vec<StandIn> {
        if clip.sharp.is_empty() {
            return vec![];
        }
        let zooms = clip.all_zooms();
        let copies = zooms.iter().filter_map(|zoom| {
            let key = self.zoomed_part(clip, zoom)?.key;
            let copy = clip.sharp.iter().find(|c| c.of == key)?;
            Some(copy.clips(clip, zoom))
        });
        copies.flatten().collect()
    }

    /// What to make a copy of for one of the zooms in [`Clip::all_zooms`].
    /// Nothing if it does not play, or its speed changes on the way.
    pub fn zoomed_part(&self, clip: &Clip, zoom: &Zoom) -> Option<ZoomedPart> {
        let (from, to) = (zoom.start.max(0.0), zoom.end.min(clip.duration()));
        let has_ramps = clip.speed_ramp_in > 0.0 || clip.speed_ramp_out > 0.0;
        if to - from <= SAME_TIME || clip.freeze_at.is_some() || has_ramps {
            return None;
        }
        let mut part = clip.slice(from, to);
        let mut zoom = zoom.clone();
        (zoom.start, zoom.end) = (zoom.start - from, zoom.end - from);
        part.zooms = vec![zoom];
        part.start = 0.0;
        part.id = Id::new();
        part.media_duration = 0.0;
        part.placement = Placement::FULL;
        (part.fade_in, part.fade_out, part.volume) = (0.0, 0.0, 1.0);
        (part.audio_muted, part.locked, part.linked_clip) = (true, false, None);
        (part.hotspots, part.sharp) = (vec![], vec![]);

        let all = self.effects.inherited_by(&clip.effects);
        part.effects = all.only(&IN_COPY);
        part.effect_windows
            .retain(|w| IN_COPY.contains(&w.effect) && clip.effects.is_enabled(w.effect));
        let shift = clip.start + from;
        for window in &self.effect_windows {
            if IN_COPY.contains(&window.effect) && !clip.effects.is_enabled(window.effect) {
                let mut window = window.clone();
                (window.start, window.end) = (window.start - shift, window.end - shift);
                part.effect_windows.push(window);
            }
        }
        // One that never shows in this part would only make the copy depend on it.
        let plays = |kind: EffectKind| {
            let of_kind = part.effect_windows.iter().filter(|w| w.effect == kind);
            let mut of_kind = of_kind.peekable();
            of_kind.peek().is_none() || of_kind.any(|w| w.start < to - from && w.end > 0.0)
        };
        let shown: Vec<_> = IN_COPY.into_iter().filter(|kind| plays(*kind)).collect();
        part.effects = part.effects.only(&shown);
        part.effect_windows
            .retain(|w| shown.contains(&w.effect) && part.effects.is_on(w.effect));
        let key = key(&part);
        Some(ZoomedPart { clip: part, key })
    }
}

impl Timeline {
    /// Plays a copy of a file in place of the file, wherever it is and can be
    /// changed. The copy shows the same at every moment, so nothing else
    /// changes. Returns in how many clips.
    pub fn use_copy(&mut self, old: &str, new: &str, seconds: f64) -> usize {
        let mut count = 0;
        for track in self.tracks.iter_mut().filter(|t| !t.locked) {
            let has_it = |clip: &&Clip| clip.file == old;
            let ids: Vec<Id> = track
                .clips
                .iter()
                .filter(has_it)
                .map(|c| c.id.clone())
                .collect();
            count += ids.len();
            for id in ids {
                let clip = track.clip(&id).expect("just found").clone();
                let mut changed = clip.clone();
                changed.file = new.into();
                // The copy can be a frame shorter.
                changed.media_duration = seconds.max(clip.trim_end);
                for zoom in clip.all_zooms() {
                    let key = |clip: &Clip| track.zoomed_part(clip, &zoom).map(|part| part.key);
                    let (before, after) = (key(&clip), key(&changed));
                    let copies = changed.sharp.iter_mut();
                    for copy in copies.filter(|c| Some(&c.of) == before.as_ref()) {
                        copy.of = after.clone().unwrap_or_default();
                    }
                }
                let place = track.clips.iter_mut().find(|c| c.id == id);
                *place.expect("just found") = changed;
            }
        }
        count
    }
}

impl SharpCopy {
    /// Stands in for `clip` while a zoom plays: for each file, a clip that shows
    /// it at that time.
    fn clips(&self, clip: &Clip, zoom: &Zoom) -> Vec<StandIn> {
        let mut start = clip.start + zoom.start.max(0.0) + self.delay;
        let end = clip.start + zoom.end.min(clip.duration());
        let mut clips = vec![];
        for (i, file) in self.files.iter().enumerate() {
            let is_last = i + 1 == self.files.len();
            // The end of a zoom can be a little later than the last frame.
            let length = if is_last { end - start } else { file.duration };
            let shape = (f64::from(self.width), f64::from(self.height));
            let clip = Clip {
                // The same copy can be in two clips on screen at once.
                id: format!("{} {}", clip.id, file.file),
                file: file.file.clone(),
                start,
                media_duration: file.duration.max(length),
                trim_end: length.max(0.0),
                placement: clip.placement,
                ..Clip::default()
            };
            clips.push(StandIn { clip, shape });
            start += length;
        }
        clips
    }

    /// Effects that are in the copy already.
    pub(crate) fn holds(kind: EffectKind) -> bool {
        IN_COPY.contains(&kind)
    }
}

/// The same text for parts that look the same, whatever rounding did to times.
fn key(part: &Clip) -> String {
    fn round(value: &mut Value) {
        match value {
            Value::Number(n) => {
                // Numbers that people use are never close to where this jumps.
                let rounded = (n.as_f64().unwrap_or_default() * 1e3 + 0.1234).round() as i64;
                *value = rounded.into();
            }
            Value::Array(all) => all.iter_mut().for_each(round),
            Value::Object(all) => all.values_mut().for_each(round),
            _ => {}
        }
    }
    let mut value = serde_json::to_value(part).expect("clips are plain data");
    round(&mut value);
    // FNV-1a: short, and the same in every version of the app.
    let text = value.to_string();
    let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{hash:016x}")
}

impl Timeline {
    /// The track and what to make a copy of for a zoom of a clip.
    pub fn zoomed_part(&self, clip: &str, zoom: &Zoom) -> Option<ZoomedPart> {
        let track = self.tracks.iter().find(|t| t.clip(clip).is_some())?;
        track.zoomed_part(track.clip(clip)?, zoom)
    }

    /// The copy that is used for a zoom.
    pub fn sharp_copy(&self, clip: &str, zoom: &Zoom) -> Option<&SharpCopy> {
        let copies = &self.clip(clip)?.sharp;
        if copies.is_empty() {
            return None;
        }
        let part = self.zoomed_part(clip, zoom)?;
        copies.iter().find(|c| c.of == part.key)
    }

    /// Adds a copy to a clip. Copies of zooms that are not there any more go.
    pub fn add_sharp_copy(&mut self, id: &str, copy: SharpCopy) -> Result<(), EditError> {
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        let zooms = clip.all_zooms();
        let parts = zooms.iter().filter_map(|z| track.zoomed_part(clip, z));
        let keys: Vec<String> = parts.map(|p| p.key).collect();
        if !keys.contains(&copy.of) {
            return Err(EditError::ZoomNotFound);
        }
        let sharp = &mut self.clip_mut(id).expect("just found").sharp;
        sharp.retain(|c| c.of != copy.of && keys.contains(&c.of));
        sharp.push(copy);
        Ok(())
    }

    /// Goes back to the footage for a zoom.
    pub fn remove_sharp_copy(&mut self, id: &str, zoom: &Zoom) -> Result<(), EditError> {
        let (track, clip) = self.editable(id)?;
        let part = track
            .zoomed_part(clip, zoom)
            .ok_or(EditError::ZoomNotFound)?;
        let sharp = &mut self.clip_mut(id).expect("just found").sharp;
        sharp.retain(|c| c.of != part.key);
        Ok(())
    }
}

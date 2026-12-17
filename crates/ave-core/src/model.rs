//! What a project contains. Times are seconds; positions and sizes are percent
//! of the frame, so a project can be exported at any resolution.

use serde::{Deserialize, Serialize};

use crate::easing::Easing;
use crate::effects::{EffectWindow, Effects, Rgb};
use crate::hotspots::Hotspot;
use crate::keyframes::Keyframe;
use crate::overlays::Motion;
use crate::sharp::SharpCopy;
use crate::time::SpeedProfile;
use crate::zoom::Zoom;

pub type Id = String;

pub fn new_id() -> Id {
    uuid::Uuid::new_v4().to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Timeline {
    pub width: u32,
    pub height: u32,
    pub frame_rate: f64,
    /// Top of the timeline first. The first track is drawn in front.
    pub tracks: Vec<Track>,
    /// The earliest first.
    pub markers: Vec<Marker>,
}

impl Default for Timeline {
    fn default() -> Self {
        Self {
            width: 1920,
            height: 1080,
            frame_rate: 30.0,
            tracks: vec![],
            markers: vec![],
        }
    }
}

impl Timeline {
    pub fn duration(&self) -> f64 {
        self.tracks.iter().map(Track::end).fold(0.0, f64::max)
    }

    /// Tracks that should be heard. Any solo silences every track without one.
    pub fn audible_tracks(&self) -> impl Iterator<Item = &Track> {
        let has_sound = |t: &&Track| t.kind != TrackKind::Graphics;
        let any_solo = self.tracks.iter().filter(has_sound).any(|t| t.solo);
        self.tracks
            .iter()
            .filter(has_sound)
            .filter(move |t| !t.muted && (!any_solo || t.solo))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    pub id: Id,
    pub time: f64,
    pub name: String,
    #[serde(default = "usual_color")]
    pub color: Rgb,
}

fn usual_color() -> Rgb {
    crate::markers::USUAL_COLOR
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrackKind {
    #[default]
    Video,
    Audio,
    Graphics,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Track {
    pub id: Id,
    pub name: String,
    pub kind: TrackKind,
    pub volume: f64,
    pub muted: bool,
    pub solo: bool,
    pub locked: bool,
    pub visible: bool,
    pub clips: Vec<Clip>,
    pub transitions: Vec<Transition>,
    /// Later overlays are drawn in front.
    pub overlays: Vec<Overlay>,
    pub effects: Effects,
    /// In timeline seconds.
    pub effect_windows: Vec<EffectWindow>,
}

impl Default for Track {
    fn default() -> Self {
        Self {
            id: Id::new(),
            name: String::new(),
            kind: TrackKind::Video,
            volume: 1.0,
            muted: false,
            solo: false,
            locked: false,
            visible: true,
            clips: vec![],
            transitions: vec![],
            overlays: vec![],
            effects: Effects::default(),
            effect_windows: vec![],
        }
    }
}

impl Track {
    pub fn clip(&self, id: &str) -> Option<&Clip> {
        self.clips.iter().find(|c| c.id == id)
    }

    pub fn end(&self) -> f64 {
        let clips = self.clips.iter().map(Clip::end);
        clips
            .chain(self.overlays.iter().map(|o| o.end))
            .fold(0.0, f64::max)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum Rotation {
    #[default]
    None,
    Clockwise90,
    Half,
    Clockwise270,
}

impl Rotation {
    pub fn is_sideways(self) -> bool {
        matches!(self, Rotation::Clockwise90 | Rotation::Clockwise270)
    }

    /// The width and height of something after turning it.
    pub fn turn<T>(self, (width, height): (T, T)) -> (T, T) {
        if self.is_sideways() {
            (height, width)
        } else {
            (width, height)
        }
    }
}

/// A box in percent of the frame, positioned by its center.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Placement {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Placement {
    pub const FULL: Self = Self {
        x: 50.0,
        y: 50.0,
        width: 100.0,
        height: 100.0,
    };
}

impl Default for Placement {
    fn default() -> Self {
        Self::FULL
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Clip {
    pub id: Id,
    /// Media file, relative to the library.
    pub file: String,
    /// Where the clip starts on the timeline.
    pub start: f64,
    /// Length of the whole source file, the limit for extending a trim.
    pub media_duration: f64,
    /// The part of the source file that plays.
    pub trim_start: f64,
    pub trim_end: f64,
    pub speed: f64,
    pub speed_ramp_in: f64,
    pub speed_ramp_out: f64,
    pub preserve_pitch: bool,
    /// Plays the picture backwards. Sound keeps playing forwards.
    pub reverse: bool,
    /// Holds the frame at this source time for the whole clip.
    pub freeze_at: Option<f64>,
    pub flip_h: bool,
    pub flip_v: bool,
    pub rotation: Rotation,
    pub placement: Placement,
    pub volume: f64,
    pub audio_muted: bool,
    pub fade_in: f64,
    pub fade_out: f64,
    /// The video clip this sound was extracted from.
    pub linked_clip: Option<Id>,
    /// With a linked clip: edits to that clip apply here too. Without one: a
    /// segment whose timing must not change, such as a synced reaction.
    pub locked: bool,
    /// Placed by hand. See [`Clip::all_zooms`].
    pub zooms: Vec<Zoom>,
    /// The earliest in the file first.
    pub hotspots: Vec<Hotspot>,
    pub sharp: Vec<SharpCopy>,
    pub effects: Effects,
    /// In seconds from the clip's start.
    pub effect_windows: Vec<EffectWindow>,
}

impl Default for Clip {
    fn default() -> Self {
        Self {
            id: Id::new(),
            file: String::new(),
            start: 0.0,
            media_duration: 0.0,
            trim_start: 0.0,
            trim_end: 0.0,
            speed: 1.0,
            speed_ramp_in: 0.0,
            speed_ramp_out: 0.0,
            preserve_pitch: true,
            reverse: false,
            freeze_at: None,
            flip_h: false,
            flip_v: false,
            rotation: Rotation::None,
            placement: Placement::FULL,
            volume: 1.0,
            audio_muted: false,
            fade_in: 0.0,
            fade_out: 0.0,
            linked_clip: None,
            locked: false,
            zooms: vec![],
            hotspots: vec![],
            sharp: vec![],
            effects: Effects::default(),
            effect_windows: vec![],
        }
    }
}

impl Clip {
    pub fn speed_profile(&self) -> SpeedProfile {
        SpeedProfile::new(
            self.trim_end - self.trim_start,
            self.speed,
            self.speed_ramp_in,
            self.speed_ramp_out,
        )
    }

    /// Length on the timeline, after speed changes.
    pub fn duration(&self) -> f64 {
        self.speed_profile().output_duration()
    }

    pub fn end(&self) -> f64 {
        self.start + self.duration()
    }

    /// The clip this one follows, if it is locked to one.
    pub fn leader(&self) -> Option<&Id> {
        self.linked_clip.as_ref().filter(|_| self.locked)
    }

    /// How loud the clip is `local` seconds in, before its track's volume.
    pub fn gain_at(&self, local: f64) -> f64 {
        self.volume * self.fade_at(local)
    }

    /// How far the clip's fades let it through, from 0 to 1.
    pub fn fade_at(&self, local: f64) -> f64 {
        let fade = |elapsed: f64, length: f64| {
            if length > 0.0 {
                (elapsed / length).clamp(0.0, 1.0)
            } else {
                1.0
            }
        };
        fade(local, self.fade_in) * fade(self.duration() - local, self.fade_out)
    }

    /// Source-file time of the picture shown `local` seconds into the clip.
    pub fn local_to_source(&self, local: f64) -> f64 {
        if let Some(frame) = self.freeze_at {
            return frame;
        }
        let played = self.speed_profile().to_source(local);
        if self.reverse {
            self.trim_end - played
        } else {
            self.trim_start + played
        }
    }

    /// Which source frame to show for the project frame that starts `local`
    /// seconds into the clip: the one on screen at the returned time.
    ///
    /// It looks at the middle of the project frame, which picks the nearest
    /// source frame when the two frame rates differ.
    pub fn frame_time(&self, local: f64, frame_rate: f64) -> f64 {
        // Keeps clear of frame boundaries, where rounding could go either way.
        const MARGIN: f64 = 0.002;
        if let Some(frame) = self.freeze_at {
            return frame;
        }
        let middle = (0.5 / frame_rate - MARGIN).max(0.0);
        let time = self.local_to_source(local + middle);
        time.min(self.trim_end - MARGIN).max(self.trim_start)
    }

    /// Inverse of [`Clip::local_to_source`].
    pub fn source_to_local(&self, source: f64) -> f64 {
        let played = if self.reverse {
            self.trim_end - source
        } else {
            source - self.trim_start
        };
        self.speed_profile().to_output(played)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransitionKind {
    #[default]
    Crossfade,
    FadeBlack,
    WipeLeft,
    WipeRight,
    WipeUp,
    WipeDown,
    SlideLeft,
    SlideRight,
    SlideUp,
    SlideDown,
    ZoomIn,
    Push,
}

/// Blends two clips over the time they overlap. It stores no length of its own:
/// the overlap is the length, so the two can never disagree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    pub from: Id,
    pub to: Id,
    pub kind: TransitionKind,
    pub easing: Easing,
}

/// A graphic on a graphics track.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Overlay {
    pub id: Id,
    /// Which graphic to draw, such as `lowerThird.modern`.
    pub component: String,
    pub properties: serde_json::Map<String, serde_json::Value>,
    pub start: f64,
    pub end: f64,
    /// Seconds of it that were cut off at the start and at the end. What it shows
    /// goes on as if it had them. Below 0 if it waits before or after.
    pub before: f64,
    pub after: f64,
    pub placement: Placement,
    /// Clockwise degrees.
    pub rotation: f64,
    pub opacity: f64,
    /// In order of time. If there are any, they say where it is.
    pub keyframes: Vec<Keyframe>,
    pub enter: Motion,
    pub exit: Motion,
}

impl Default for Overlay {
    fn default() -> Self {
        Self {
            id: Id::new(),
            component: String::new(),
            properties: Default::default(),
            start: 0.0,
            end: 0.0,
            before: 0.0,
            after: 0.0,
            placement: Placement::FULL,
            rotation: 0.0,
            opacity: 1.0,
            keyframes: vec![],
            enter: Motion::default(),
            exit: Motion::default(),
        }
    }
}

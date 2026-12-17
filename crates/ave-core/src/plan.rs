//! Works out exactly what to draw at a moment in time.

use std::sync::Arc;

use crate::edit::ROUNDING;
use crate::effects::{EffectKind, Effects, effect_strength};
use crate::keyframes::Path;
use crate::model::{Clip, Overlay, Timeline, Track, TrackKind, TransitionKind};
use crate::overlays::Pose;
use crate::sharp::{SharpCopy, StandIn};
use crate::zoom::{PreparedZoom, ZoomView, view_at};

/// A timeline with the slow work done, ready to plan any frame. Build a new one
/// after each edit.
pub struct PreparedTimeline<'a> {
    /// Visible tracks, back to front.
    tracks: Vec<PreparedTrack<'a>>,
    frame_rate: f64,
    size: (u32, u32),
}

struct PreparedTrack<'a> {
    track: &'a Track,
    /// In order of start time.
    clips: Vec<PreparedClip<'a>>,
}

struct PreparedClip<'a> {
    clip: &'a Clip,
    duration: f64,
    zooms: Vec<PreparedZoom>,
    sharp: Vec<Arc<StandIn>>,
    effects: Arc<Effects>,
}

/// Everything in one frame, back to front.
#[derive(Debug, Default)]
pub struct FramePlan<'a> {
    pub layers: Vec<Layer<'a>>,
}

#[derive(Debug)]
pub enum Layer<'a> {
    Picture(Picture<'a>),
    /// `progress` runs 0..1 and already has easing applied.
    Transition {
        kind: TransitionKind,
        progress: f64,
        from: Picture<'a>,
        to: Picture<'a>,
    },
    Graphic(Graphic<'a>),
}

#[derive(Debug)]
pub struct Graphic<'a> {
    pub overlay: &'a Overlay,
    /// Seconds since its first moment, whether that is shown or not.
    pub local_time: f64,
    /// Where it is, and where it comes from and goes to.
    pub path: Path,
    /// Clockwise degrees.
    pub rotation: f64,
    /// In project pixels, so that text takes up the same part of the frame at
    /// any resolution.
    pub size: (f64, f64),
    pub pose: Pose,
}

impl<'a> Layer<'a> {
    /// The clips in this layer.
    pub fn pictures(&self) -> impl Iterator<Item = &Picture<'a>> {
        let (one, other) = match self {
            Self::Picture(picture) => (Some(picture), None),
            Self::Transition { from, to, .. } => (Some(from), Some(to)),
            Self::Graphic(_) => (None, None),
        };
        one.into_iter().chain(other)
    }
}

impl Picture<'_> {
    /// The clip to take the frame from. Its id is unique in a frame.
    pub fn reel(&self) -> &Clip {
        self.stand_in.as_ref().map_or(self.clip, |s| &s.clip)
    }

    /// The zoom that is left to draw. A copy of a zoom shows it already.
    pub fn zoom_to_draw(&self) -> ZoomView {
        match self.stand_in {
            Some(_) => ZoomView::NONE,
            None => self.zoom,
        }
    }
}

/// One video clip's contribution to a frame.
#[derive(Debug)]
pub struct Picture<'a> {
    pub clip: &'a Clip,
    /// A sharper copy of what the zoom shows, to draw instead of the clip.
    pub stand_in: Option<Arc<StandIn>>,
    /// Show the source frame that is on screen at this time in the file of
    /// [`Picture::reel`].
    pub source_time: f64,
    /// Seconds since the clip started.
    pub local_time: f64,
    pub zoom: ZoomView,
    /// From the clip's fades.
    pub opacity: f64,
    /// Settings after inheriting from the track.
    pub effects: Arc<Effects>,
    /// Effects in the order to draw them, with their strength (above 0, up to 1).
    pub active_effects: Vec<(EffectKind, f64)>,
    /// Moves effects such as grain and shake. It follows the footage, and
    /// keeps going while a frame is held.
    pub effect_time: f64,
}

impl<'a> PreparedTimeline<'a> {
    pub fn new(timeline: &'a Timeline) -> Self {
        let visible = timeline
            .tracks
            .iter()
            .rev()
            .filter(|t| t.visible && t.kind != TrackKind::Audio);
        Self {
            tracks: visible.map(PreparedTrack::new).collect(),
            frame_rate: timeline.frame_rate,
            size: (timeline.width, timeline.height),
        }
    }

    /// Every clip that frames are taken from, see [`Picture::reel`].
    pub fn reels(&self) -> impl Iterator<Item = &Clip> {
        let clips = self.tracks.iter().flat_map(|t| &t.clips);
        clips.flat_map(|c| std::iter::once(c.clip).chain(c.sharp.iter().map(|s| &s.clip)))
    }

    /// What to draw for the frame that starts at `time`.
    pub fn frame_at(&self, time: f64) -> FramePlan<'a> {
        let mut layers = Vec::new();
        for track in &self.tracks {
            layers.extend(track.picture_at(time, self.frame_rate));
            let showing = track
                .track
                .overlays
                .iter()
                .filter(|o| is_during(time, o.start, o.end));
            layers.extend(showing.map(|overlay| {
                let time = time.max(overlay.start);
                let path = overlay.path_at(time);
                let placement = path.here();
                let part = |percent: f64, whole: u32| f64::from(whole) * percent / 100.0;
                Layer::Graphic(Graphic {
                    overlay,
                    local_time: time - overlay.origin(),
                    path,
                    rotation: overlay.spot_at(time).rotation,
                    size: (
                        part(placement.width, self.size.0),
                        part(placement.height, self.size.1),
                    ),
                    pose: overlay.pose_at(time - overlay.start),
                })
            }));
        }
        FramePlan { layers }
    }
}

impl<'a> PreparedTrack<'a> {
    fn new(track: &'a Track) -> Self {
        let mut clips: Vec<_> = track
            .clips
            .iter()
            .map(|clip| PreparedClip {
                clip,
                duration: clip.duration(),
                zooms: clip
                    .all_zooms()
                    .iter()
                    .map(|z| PreparedZoom::new(z, clip))
                    .collect(),
                sharp: track.stand_ins(clip).into_iter().map(Arc::new).collect(),
                effects: Arc::new(track.effects.inherited_by(&clip.effects)),
            })
            .collect();
        clips.sort_by(|a, b| a.clip.start.total_cmp(&b.clip.start));
        Self { track, clips }
    }

    fn picture_at(&self, time: f64, frame_rate: f64) -> Option<Layer<'a>> {
        let mut playing = self.clips.iter().filter(|c| c.contains(time));
        // Without a transition the earlier clip stays on top until it ends.
        let current = playing.next()?;
        let picture = |c: &PreparedClip<'a>| c.picture_at(time, frame_rate, self.track);
        for next in playing {
            let joins =
                |t: &&crate::model::Transition| t.from == current.clip.id && t.to == next.clip.id;
            if let Some(transition) = self.track.transitions.iter().find(joins) {
                let (start, end) = (next.clip.start, current.clip.start + current.duration);
                return Some(Layer::Transition {
                    kind: transition.kind,
                    progress: transition.easing.apply((time - start) / (end - start)),
                    from: picture(current),
                    to: picture(next),
                });
            }
        }
        Some(Layer::Picture(picture(current)))
    }
}

impl<'a> PreparedClip<'a> {
    fn contains(&self, time: f64) -> bool {
        is_during(time, self.clip.start, self.clip.start + self.duration)
    }

    fn picture_at(&self, time: f64, frame_rate: f64, track: &Track) -> Picture<'a> {
        let clip = self.clip;
        let local_time = (time - clip.start).max(0.0);
        let strength = |kind: EffectKind| {
            // Windows belong to whoever the settings came from.
            if clip.effects.is_enabled(kind) {
                effect_strength(&clip.effect_windows, kind, local_time)
            } else {
                effect_strength(&track.effect_windows, kind, time)
            }
        };
        let footage_time = clip.frame_time(local_time, frame_rate);
        let plays = |s: &&Arc<StandIn>| is_during(time, s.clip.start, s.clip.end());
        let stand_in = self.sharp.iter().find(plays).cloned();
        let source_time = stand_in.as_ref().map_or(footage_time, |s| {
            let local = (time - s.clip.start).max(0.0);
            s.clip.frame_time(local, frame_rate)
        });
        let held = if clip.freeze_at.is_some() {
            local_time
        } else {
            0.0
        };
        Picture {
            clip,
            stand_in: stand_in.clone(),
            source_time,
            effect_time: footage_time + held,
            local_time,
            zoom: view_at(&self.zooms, local_time),
            opacity: clip.fade_at(local_time),
            effects: self.effects.clone(),
            active_effects: EffectKind::ALL
                .iter()
                .filter(|kind| self.effects.is_on(**kind))
                .filter(|kind| stand_in.is_none() || !SharpCopy::holds(**kind))
                .map(|kind| (*kind, strength(*kind)))
                .filter(|(_, strength)| *strength > 0.0)
                .collect(),
        }
    }
}

/// Adding up times leaves tiny errors. At a cut they must not show one more
/// frame of the clip before it.
fn is_during(time: f64, start: f64, end: f64) -> bool {
    time >= start - ROUNDING && time < end - ROUNDING
}

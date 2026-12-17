//! Settings of a single clip that leave the rest of the timeline alone.

use crate::edit::{EditError, ROUNDING};
use crate::model::{Clip, Placement, Rotation, Timeline, TrackKind};
use crate::zoom::{ObjectTrack, Zoom};

/// Twice as loud as the file.
pub const MAX_VOLUME: f64 = 2.0;
pub const MAX_ZOOM: f64 = 10.0;
/// The shortest zoom, in seconds.
const MIN_ZOOM_LENGTH: f64 = 0.05;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ClipSetting {
    Volume(f64),
    /// Seconds.
    FadeIn(f64),
    FadeOut(f64),
    FlipH(bool),
    FlipV(bool),
    Rotation(Rotation),
    Reverse(bool),
    Placement(Placement),
}

impl ClipSetting {
    fn is_valid(self) -> bool {
        match self {
            Self::Volume(v) => (0.0..=MAX_VOLUME).contains(&v),
            Self::FadeIn(v) | Self::FadeOut(v) => v.is_finite() && v >= 0.0,
            Self::Placement(p) => p.is_valid(),
            Self::FlipH(_) | Self::FlipV(_) | Self::Rotation(_) | Self::Reverse(_) => true,
        }
    }

    fn is_for_pictures(self) -> bool {
        !matches!(self, Self::Volume(_) | Self::FadeIn(_) | Self::FadeOut(_))
    }
}

impl Timeline {
    pub fn set_clip(&mut self, id: &str, setting: ClipSetting) -> Result<(), EditError> {
        let (track, _) = self.editable(id)?;
        if setting.is_for_pictures() && track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if !setting.is_valid() {
            return Err(EditError::InvalidValue);
        }
        let clip = self.clip_mut(id).expect("just found");
        match setting {
            ClipSetting::Volume(v) => clip.volume = v,
            ClipSetting::FadeIn(v) => clip.fade_in = v,
            ClipSetting::FadeOut(v) => clip.fade_out = v,
            ClipSetting::FlipH(v) => clip.flip_h = v,
            ClipSetting::FlipV(v) => clip.flip_v = v,
            ClipSetting::Rotation(v) => clip.rotation = v,
            ClipSetting::Reverse(v) => clip.reverse = v,
            ClipSetting::Placement(v) => clip.placement = v,
        }
        Ok(())
    }

    /// Adds a zoom, keeping the clip's zooms in order of time. Returns its place.
    pub fn add_zoom(&mut self, clip: &str, zoom: Zoom) -> Result<usize, EditError> {
        self.check_zoom(clip, &zoom, None)?;
        let zooms = &mut self.clip_mut(clip).expect("just checked").zooms;
        let at = zooms.partition_point(|z| z.start < zoom.start);
        zooms.insert(at, zoom);
        Ok(at)
    }

    /// Replaces the zoom at `index`. Returns its new place.
    pub fn set_zoom(&mut self, clip: &str, index: usize, zoom: Zoom) -> Result<usize, EditError> {
        self.check_zoom(clip, &zoom, Some(index))?;
        self.remove_zoom(clip, index)?;
        self.add_zoom(clip, zoom)
    }

    pub fn remove_zoom(&mut self, clip: &str, index: usize) -> Result<(), EditError> {
        self.editable(clip)?;
        let zooms = &mut self.clip_mut(clip).expect("just found").zooms;
        if index >= zooms.len() {
            return Err(EditError::ZoomNotFound);
        }
        zooms.remove(index);
        Ok(())
    }

    fn check_zoom(&self, id: &str, zoom: &Zoom, replaces: Option<usize>) -> Result<(), EditError> {
        let (track, clip) = self.editable(id)?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if replaces.is_some_and(|i| i >= clip.zooms.len()) {
            return Err(EditError::ZoomNotFound);
        }
        let ramp = |v: f64| v.is_finite() && v >= 0.0;
        let percent = |v: f64| (0.0..=100.0).contains(&v);
        let valid = zoom.end - zoom.start >= MIN_ZOOM_LENGTH
            && ramp(zoom.ramp_in)
            && ramp(zoom.ramp_out)
            && percent(zoom.x)
            && percent(zoom.y)
            && (1.0..=MAX_ZOOM).contains(&zoom.scale)
            && zoom.track.as_ref().is_none_or(ObjectTrack::is_valid);
        if !valid {
            return Err(EditError::InvalidValue);
        }
        if zoom.start < -ROUNDING || zoom.end > clip.duration() + ROUNDING {
            return Err(EditError::OutsideClip);
        }
        let mut others = clip.zooms.iter().enumerate();
        let meets = |z: &Zoom| zoom.start < z.end - ROUNDING && zoom.end > z.start + ROUNDING;
        if others.any(|(i, z)| Some(i) != replaces && meets(z)) {
            return Err(EditError::ZoomsOverlap);
        }
        Ok(())
    }
}

impl Zoom {
    /// A zoom to the middle around `time`, in seconds from the clip's start. It
    /// begins a little early and stays long enough to see what happens there.
    pub fn around(time: f64, clip: &Clip) -> Self {
        const BEFORE: f64 = 0.5;
        const AFTER: f64 = 1.5;
        let length = (BEFORE + AFTER).min(clip.duration());
        let start = (time - BEFORE).clamp(0.0, clip.duration() - length);
        Self {
            start,
            end: start + length,
            ramp_in: 0.3,
            ramp_out: 0.5,
            x: 50.0,
            y: 50.0,
            scale: 2.0,
            easing: Default::default(),
            track: None,
        }
    }
}

impl Placement {
    /// How large a picture of shape `picture` is drawn, in percent of the size
    /// at which it just fits in the frame.
    pub fn scale(&self, picture: (f64, f64), frame: (u32, u32)) -> f64 {
        let (wide, tall) = fitted(picture, frame);
        (self.width / wide).min(self.height / tall)
    }

    /// The same place at another size. See [`Placement::scale`].
    pub fn scaled(&self, scale: f64) -> Self {
        Self {
            width: scale,
            height: scale,
            ..*self
        }
    }

    /// The smallest centered placement that leaves no part of the frame empty.
    pub fn filling(picture: (f64, f64), frame: (u32, u32)) -> Self {
        let (wide, tall) = fitted(picture, frame);
        let short = wide.min(tall);
        if short > 1.0 - 1e-6 {
            return Self::FULL;
        }
        // Drawing rounds sizes to whole pixels, and one pixel of height can be
        // several of width. A little extra keeps the edge of the frame covered.
        let shape = picture.0 / picture.1;
        let pixel = shape.max(1.0 / shape) / f64::from(frame.0.min(frame.1));
        let scale = (100.0 * (1.0 / short + pixel) * 100.0).ceil() / 100.0;
        Self::FULL.scaled(scale)
    }
}

/// The share of the frame's width and height taken up by a picture that just
/// fits. The larger is 1.
pub fn fitted(picture: (f64, f64), frame: (u32, u32)) -> (f64, f64) {
    let shape = picture.0 / picture.1;
    let frame = f64::from(frame.0) / f64::from(frame.1);
    ((shape / frame).min(1.0), (frame / shape).min(1.0))
}

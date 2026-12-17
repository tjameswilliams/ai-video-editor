//! Markers: moments on the timeline with a name, to find them again. They are
//! for whoever edits. Nothing of them is in the video.

use crate::edit::EditError;
use crate::effects::Rgb;
use crate::model::{Id, Marker, Timeline, new_id};

/// The color of a marker unless another is chosen.
pub const USUAL_COLOR: Rgb = Rgb(0xfb, 0xbf, 0x24);
/// The name of a marker that was not given one.
pub const USUAL_NAME: &str = "Marker";

impl Timeline {
    /// Markers can also be after the end of everything else.
    pub fn add_marker(&mut self, time: f64, name: &str, color: Rgb) -> Result<Id, EditError> {
        let id = new_id();
        self.markers.push(Marker {
            id: id.clone(),
            time: checked(time)?,
            name: named(name),
            color,
        });
        self.sort_markers();
        Ok(id)
    }

    /// Changes the time, the name or the color of a marker.
    pub fn change_marker(
        &mut self,
        id: &str,
        change: impl FnOnce(&mut Marker),
    ) -> Result<(), EditError> {
        let marker = self.markers.iter_mut().find(|m| m.id == id);
        let marker = marker.ok_or(EditError::MarkerNotFound)?;
        let mut after = marker.clone();
        change(&mut after);
        *marker = Marker {
            id: marker.id.clone(),
            time: checked(after.time)?,
            name: named(&after.name),
            color: after.color,
        };
        self.sort_markers();
        Ok(())
    }

    pub fn delete_marker(&mut self, id: &str) -> Result<(), EditError> {
        let at = self.markers.iter().position(|m| m.id == id);
        self.markers.remove(at.ok_or(EditError::MarkerNotFound)?);
        Ok(())
    }

    pub fn marker(&self, id: &str) -> Option<&Marker> {
        self.markers.iter().find(|m| m.id == id)
    }

    /// Whether two timelines look and sound the same, whatever their markers.
    pub fn plays_like(&self, other: &Self) -> bool {
        let Self {
            width,
            height,
            frame_rate,
            tracks,
            markers: _,
        } = self;
        (*width, *height, *frame_rate) == (other.width, other.height, other.frame_rate)
            && *tracks == other.tracks
    }

    fn sort_markers(&mut self) {
        self.markers.sort_by(|a, b| a.time.total_cmp(&b.time));
    }
}

fn checked(time: f64) -> Result<f64, EditError> {
    let is_time = time.is_finite() && time >= 0.0;
    is_time.then_some(time).ok_or(EditError::InvalidValue)
}

fn named(name: &str) -> String {
    match name.trim() {
        "" => USUAL_NAME.into(),
        name => name.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(timeline: &Timeline) -> Vec<(&str, f64)> {
        let markers = timeline.markers.iter();
        markers.map(|m| (m.name.as_str(), m.time)).collect()
    }

    #[test]
    fn markers_stay_in_order() {
        let mut timeline = Timeline::default();
        let late = timeline.add_marker(5.0, " Punchline ", USUAL_COLOR);
        let late = late.unwrap();
        timeline.add_marker(2.0, "", Rgb(1, 2, 3)).unwrap();
        assert_eq!(names(&timeline), [("Marker", 2.0), ("Punchline", 5.0)]);

        timeline.change_marker(&late, |m| m.time = 1.0).unwrap();
        assert_eq!(names(&timeline), [("Punchline", 1.0), ("Marker", 2.0)]);
        assert_eq!(timeline.marker(&late).unwrap().color, USUAL_COLOR);

        timeline.delete_marker(&late).unwrap();
        assert_eq!(names(&timeline), [("Marker", 2.0)]);
        let gone = Err(EditError::MarkerNotFound);
        assert_eq!(timeline.delete_marker(&late), gone);
        assert_eq!(timeline.change_marker(&late, |_| ()), gone);
    }

    #[test]
    fn impossible_times_change_nothing() {
        let mut timeline = Timeline::default();
        let id = timeline.add_marker(2.0, "Here", USUAL_COLOR).unwrap();
        let before = timeline.clone();
        for time in [-1.0, f64::NAN, f64::INFINITY] {
            let refused = Err(EditError::InvalidValue);
            assert_eq!(timeline.change_marker(&id, |m| m.time = time), refused);
            assert!(timeline.add_marker(time, "", USUAL_COLOR).is_err());
        }
        assert_eq!(timeline, before);
    }

    #[test]
    fn markers_change_nothing_of_the_video() {
        let mut timeline = Timeline::default();
        let before = timeline.clone();
        timeline.add_marker(2.0, "Here", USUAL_COLOR).unwrap();
        assert!(timeline != before && timeline.plays_like(&before));
        timeline.width += 2;
        assert!(!timeline.plays_like(&before));
    }

    #[test]
    fn markers_without_a_color_are_read() {
        let saved = r#"{"id": "a", "time": 1.5, "name": "Old"}"#;
        let marker: Marker = serde_json::from_str(saved).unwrap();
        assert_eq!(marker.color, USUAL_COLOR);
    }
}

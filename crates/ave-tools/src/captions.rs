//! Captions made of what is said on a track.

use ave_core::model::{Id, Overlay, Timeline};
use ave_core::transcript::{Phrase, Transcripts, phrases};
use ave_graphics::Properties;
use serde_json::{Value, json};

use crate::Refused;
use crate::graphics::new_overlay;

pub const CAPTIONS: &str = "captions.kinetic";
/// The setting of captions that tells which track they are of.
pub const FROM: &str = "from";
/// The styles, and how many words fit in a line of each.
const STYLES: [(&str, f64); 3] = [("tiktok", 3.0), ("karaoke", 5.0), ("subtitle", 7.0)];
/// Captions stay this much longer than the words.
const LINGER: f64 = 0.3;
/// Lines that are shown at once.
const LINES: usize = 2;

/// Which captions to make.
#[derive(Debug, Clone, Default)]
pub struct Captions {
    pub track: Id,
    /// Only this part of the timeline.
    pub part: Option<(f64, f64)>,
    /// Settings of the graphic.
    pub settings: Properties,
}

impl Captions {
    /// Makes the graphic. It still has to be put on the timeline.
    pub fn make(self, timeline: &Timeline, said: &Transcripts) -> Result<Overlay, Refused> {
        let graphic = ave_graphics::find(CAPTIONS).expect("it is in the library");
        let mut overlay = new_overlay(graphic, 0.0);
        let style = self.settings.get("style").and_then(Value::as_str);
        let style = STYLES.iter().find(|(id, _)| Some(*id) == style);
        let (style, per_line) = *style.unwrap_or(&STYLES[0]);
        // The usual size is right for a frame of 1080 lines.
        let frame = f64::from(timeline.width.min(timeline.height)) / 1080.0;
        let size = if style == "subtitle" { 48.0 } else { 72.0 };
        let own = json!({
            "style": style,
            "maxWordsPerLine": per_line,
            "fontSize": (size * frame).round().max(8.0),
        });
        for properties in [own.as_object().cloned().unwrap_or_default(), self.settings] {
            overlay.properties.extend(properties);
        }
        let from = json!({"track": self.track, "part": self.part.is_some()});
        overlay.properties.insert(FROM.into(), from);
        // They come and go with the words.
        overlay.enter = Default::default();
        overlay.exit = Default::default();
        fill(&mut overlay, timeline, said, self.part)?;
        Ok(overlay)
    }
}

/// The track that captions are of.
pub fn track_of(overlay: &Overlay) -> Option<&str> {
    overlay.properties.get(FROM)?["track"].as_str()
}

/// Makes captions say again what is said on their track now. All else about
/// them stays as it is.
pub fn renew(timeline: &mut Timeline, id: &str, said: &Transcripts) -> Result<(), Refused> {
    let overlay = timeline.overlay(id);
    let mut overlay = overlay
        .ok_or_else(|| Refused("These captions are gone".into()))?
        .clone();
    refill(&mut overlay, timeline, said)?;
    timeline.change_overlay(id, |o| *o = overlay)?;
    Ok(())
}

/// Whether captions show other words, or at other times, than what is said on
/// their track now.
pub fn is_stale(timeline: &Timeline, overlay: &Overlay, said: &Transcripts) -> bool {
    let mut now = overlay.clone();
    if track_of(overlay).is_none() || refill(&mut now, timeline, said).is_err() {
        return false;
    }
    let (old, new) = (shown(overlay), shown(&now));
    let same = |((a, at), (b, time)): (&(&str, f64), &(&str, f64))| {
        // Times are rounded.
        a == b && (at - time).abs() < 0.02
    };
    old.len() != new.len() || !old.iter().zip(&new).all(same)
}

/// The words that can be seen in captions with their times on the timeline.
fn shown(overlay: &Overlay) -> Vec<(&str, f64)> {
    let seen = |at: f64| !overlay.is_cut() || overlay.start <= at && at < overlay.end;
    let spans = overlay.properties.get("spans").and_then(Value::as_array);
    let words = spans.into_iter().flatten();
    let words = words.flat_map(|s| s["words"].as_array().into_iter().flatten());
    let words = words.filter_map(|w| {
        let start = overlay.origin() + w["start"].as_f64()?;
        seen(start).then_some((w["text"].as_str()?, start))
    });
    words.collect()
}

/// Puts the words in again, of the same part as before.
fn refill(overlay: &mut Overlay, timeline: &Timeline, said: &Transcripts) -> Result<(), Refused> {
    let is_part = overlay
        .properties
        .get(FROM)
        .is_some_and(|f| f["part"] == true);
    // Without the moment after the last word, or they would grow every time.
    let part = match overlay.is_cut() {
        true => (overlay.start, overlay.end),
        false => (overlay.start, overlay.end - LINGER - 0.01),
    };
    let is_part = is_part || overlay.is_cut();
    if let Some(from) = overlay.properties.get_mut(FROM) {
        from["part"] = is_part.into();
    }
    fill(overlay, timeline, said, is_part.then_some(part))
}

/// Puts the words in, and gives the graphic their time. Captions that people cut
/// keep the time they have.
fn fill(
    overlay: &mut Overlay,
    timeline: &Timeline,
    said: &Transcripts,
    part: Option<(f64, f64)>,
) -> Result<(), Refused> {
    let id = track_of(overlay).unwrap_or_default();
    let track = timeline.tracks.iter().find(|t| t.id == id);
    let track = track.ok_or_else(|| Refused("The track of these captions is gone".into()))?;
    let per_line = overlay.properties.get("maxWordsPerLine");
    let per_line = per_line.and_then(Value::as_f64).unwrap_or(STYLES[0].1);
    let mut phrases = phrases(&track.lines(said), per_line.max(1.0) as usize * LINES);
    if let Some((start, end)) = part {
        phrases.retain(|p| p.start < end && p.end > start);
    }
    let (Some(first), Some(end)) = (
        phrases.first(),
        phrases.iter().map(|p| p.end).reduce(f64::max),
    ) else {
        return Err(Refused("Nothing is said there".into()));
    };
    let (mut start, end) = (first.start, end + LINGER);
    if overlay.is_cut() {
        start = start.min(overlay.start);
        overlay.before = overlay.start - start;
        overlay.after = (end - overlay.end).max(0.0);
    } else {
        (overlay.start, overlay.end) = (start, end);
    }
    let spans: Value = phrases.iter().map(|p| span(p, start)).collect();
    overlay.properties.insert("spans".into(), spans);
    Ok(())
}

fn rounded(seconds: f64) -> f64 {
    (seconds * 1000.0).round() / 1000.0
}

fn span(phrase: &Phrase, start: f64) -> Value {
    let time = |t: f64| rounded(t - start);
    let words = phrase
        .words
        .iter()
        .map(|w| json!({"text": w.text, "start": time(w.start), "end": time(w.end)}));
    json!({
        "text": phrase.text,
        "start": time(phrase.start),
        "end": time(phrase.end),
        "words": words.collect::<Vec<_>>(),
        "speaker": phrase.speaker.as_deref().unwrap_or_default(),
    })
}

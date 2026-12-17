//! A project in words, for models.
//!
//! Times are seconds on the timeline. Ids are cut short, as models pay for
//! every letter and make mistakes in long ones.

use std::collections::{BTreeMap, HashMap};
use std::fmt::Write;

use ave_core::effects::{EffectKind, EffectWindow, Effects, Rgb};
use ave_core::hotspots::HotspotZoom;
use ave_core::model::{
    Clip, Id, Marker, Overlay, Placement, Timeline, Track, TrackKind, Transition,
};
use ave_core::zoom::Zoom;
use ave_graphics::script::{SCRIPT, SOURCE};
use ave_graphics::{HEARD, graphic_of};
use ave_store::{MediaItem, MediaKind};
use serde::Serialize;
use serde_json::Value;

use crate::audiograms::{heard, is_audiogram};
use crate::captions::FROM;
use crate::hotspots::in_words;

/// Letters of an id that models get to see.
const SHORT: usize = 8;
/// Clips and graphics that are told about without being asked.
const MOST_ITEMS: usize = 60;
/// Changes that are told about after an edit.
const MOST_CHANGES: usize = 14;

pub fn short(id: &str) -> &str {
    match id.char_indices().nth(SHORT) {
        Some((end, _)) => &id[..end],
        None => id,
    }
}

/// The names of files.
pub struct Names(HashMap<String, String>);

impl Names {
    pub fn new(media: &[MediaItem]) -> Self {
        let name = |m: &MediaItem| (m.file.clone(), m.details.name.clone());
        Self(media.iter().map(name).collect())
    }

    fn of(&self, file: &str) -> &str {
        self.0.get(file).map_or("a file", String::as_str)
    }
}

/// The word that the project file uses for something.
pub fn word(value: &impl Serialize) -> String {
    match serde_json::to_value(value) {
        Ok(Value::String(word)) => word,
        _ => String::new(),
    }
}

/// A time or amount, without digits that mean nothing.
pub fn num(value: f64) -> String {
    let text = format!("{value:.3}");
    let text = text.trim_end_matches('0').trim_end_matches('.');
    if text == "-0" {
        "0".into()
    } else {
        text.into()
    }
}

fn kind_of(track: &Track) -> &'static str {
    match track.kind {
        TrackKind::Video => "video",
        TrackKind::Audio => "audio",
        TrackKind::Graphics => "graphics",
    }
}

pub fn track_line(track: &Track) -> String {
    let mut line = format!(
        "Track {} {:?}: {}",
        short(&track.id),
        track.name,
        kind_of(track)
    );
    for (is_so, word) in [
        (track.muted, "muted"),
        (track.solo, "solo"),
        (!track.visible, "hidden"),
        (track.locked, "locked"),
    ] {
        if is_so {
            line += ", ";
            line += word;
        }
    }
    if track.volume != 1.0 {
        line += &format!(", volume {}", num(track.volume));
    }
    line + effects_in(&track.effects).as_str()
}

fn effects_in(effects: &Effects) -> String {
    let on = EffectKind::ALL.iter().filter(|k| effects.is_enabled(**k));
    let on: Vec<String> = on.map(word).collect();
    if on.is_empty() {
        String::new()
    } else {
        format!(", effects: {}", on.join(", "))
    }
}

pub fn clip_line(clip: &Clip, names: &Names) -> String {
    let mut line = format!(
        "Clip {} {:?}: {} to {}",
        short(&clip.id),
        names.of(&clip.file),
        num(clip.start),
        num(clip.end()),
    );
    if let Some(at) = clip.freeze_at {
        line += &format!(", holds the frame at {} of the file", num(at));
    } else {
        line += &format!(
            ", plays {} to {} of {}",
            num(clip.trim_start),
            num(clip.trim_end),
            num(clip.media_duration)
        );
    }
    let mut add = |words: String| {
        line += ", ";
        line += &words;
    };
    if clip.speed != 1.0 {
        add(format!("speed {}", num(clip.speed)));
    }
    if clip.speed_ramp_in > 0.0 || clip.speed_ramp_out > 0.0 {
        let (ramp_in, ramp_out) = (num(clip.speed_ramp_in), num(clip.speed_ramp_out));
        add(format!("speed ramps {ramp_in} and {ramp_out}"));
    }
    if clip.audio_muted {
        add("sound off".into());
    } else if clip.volume != 1.0 {
        add(format!("volume {}", num(clip.volume)));
    }
    if clip.fade_in > 0.0 {
        add(format!("fades in {}", num(clip.fade_in)));
    }
    if clip.fade_out > 0.0 {
        add(format!("fades out {}", num(clip.fade_out)));
    }
    for (is_so, words) in [
        (clip.reverse, "backwards"),
        (clip.flip_h, "flipped left to right"),
        (clip.flip_v, "flipped upside down"),
    ] {
        if is_so {
            add(words.into());
        }
    }
    if clip.rotation != Default::default() {
        add(format!("rotated {}", degrees(clip)));
    }
    if clip.placement != Placement::FULL {
        add(place(&clip.placement));
    }
    if !clip.zooms.is_empty() {
        add(format!("zooms: {}", clip.zooms.len()));
    }
    if !clip.hotspots.is_empty() {
        add(format!("hotspots: {}", clip.hotspots.len()));
    }
    if let Some(leader) = clip.leader() {
        add(format!("follows clip {}", short(leader)));
    } else if let Some(video) = &clip.linked_clip {
        add(format!("sound of clip {}, not locked to it", short(video)));
    }
    line + effects_in(&clip.effects).as_str()
}

fn degrees(clip: &Clip) -> u16 {
    use ave_core::model::Rotation;
    match clip.rotation {
        Rotation::None => 0,
        Rotation::Clockwise90 => 90,
        Rotation::Half => 180,
        Rotation::Clockwise270 => 270,
    }
}

fn place(place: &Placement) -> String {
    format!(
        "at {}, {} with size {} x {}",
        num(place.x),
        num(place.y),
        num(place.width),
        num(place.height)
    )
}

pub fn graphic_line(overlay: &Overlay) -> String {
    let words = graphic_of(&overlay.component, &overlay.properties)
        .and_then(|g| g.words(&overlay.properties))
        .unwrap_or_default();
    let words: String = words.chars().take(60).collect();
    let moves = match overlay.keyframes.len() {
        0 => String::new(),
        n => format!(" at first, keyframes: {n}"),
    };
    format!(
        "Graphic {} {words:?}: {}, {} to {}, {}{moves}",
        short(&overlay.id),
        overlay.component,
        num(overlay.start),
        num(overlay.end),
        place(&overlay.first_spot().placement)
    )
}

fn marker_line(marker: &Marker) -> String {
    let Rgb(r, g, b) = marker.color;
    format!(
        "Marker {} {:?}: {}, color #{r:02x}{g:02x}{b:02x}",
        short(&marker.id),
        marker.name,
        num(marker.time)
    )
}

fn transition_line(transition: &Transition, track: &Track) -> String {
    let (start, end) = transition.span(track).unwrap_or_default();
    format!(
        "Transition from {} to {}: {}, {} to {}",
        short(&transition.from),
        short(&transition.to),
        word(&transition.kind),
        num(start),
        num(end)
    )
}

/// What is on a track, in order of time, with where each starts and ends.
fn items(track: &Track, names: &Names) -> Vec<(String, (f64, f64), String)> {
    let clips = track
        .clips
        .iter()
        .map(|c| (c.id.clone(), (c.start, c.end()), clip_line(c, names)));
    let graphics = track
        .overlays
        .iter()
        .map(|o| (o.id.clone(), (o.start, o.end), graphic_line(o)));
    let transitions = track.transitions.iter().map(|t| {
        let key = format!("{} {}", t.from, t.to);
        let span = t.span(track).unwrap_or_default();
        (key, span, transition_line(t, track))
    });
    let mut items: Vec<_> = clips.chain(graphics).chain(transitions).collect();
    items.sort_by(|a, b| a.1.0.total_cmp(&b.1.0));
    items
}

/// Which part of a timeline to tell about.
#[derive(Default)]
pub struct Part {
    pub track: Option<Id>,
    pub from: Option<f64>,
    pub to: Option<f64>,
    pub most: Option<usize>,
}

pub fn timeline(timeline: &Timeline, names: &Names, part: &Part) -> String {
    let mut text = format!(
        "The video is {} x {} pixels, {} frames a second, {} seconds long.\n",
        timeline.width,
        timeline.height,
        num(timeline.frame_rate),
        num(timeline.duration())
    );
    text += match timeline.tracks.is_empty() {
        true => "There are no tracks yet.\n",
        false => "The tracks, the one in front first:\n",
    };
    let (from, to) = (part.from.unwrap_or(0.0), part.to.unwrap_or(f64::INFINITY));
    let mut left_out = 0;
    let mut room = part.most.unwrap_or(usize::MAX);
    for track in &timeline.tracks {
        if part.track.as_ref().is_some_and(|id| *id != track.id) {
            continue;
        }
        text += &track_line(track);
        text += "\n";
        for (_, (start, end), line) in items(track, names) {
            if end < from || start > to {
                continue;
            }
            if room == 0 {
                left_out += 1;
                continue;
            }
            room -= 1;
            text += "  ";
            text += &line;
            text += "\n";
        }
    }
    let markers = timeline.markers.iter().filter(|_| part.track.is_none());
    for marker in markers.filter(|m| (from..=to).contains(&m.time)) {
        if room == 0 {
            left_out += 1;
            continue;
        }
        room -= 1;
        text += &marker_line(marker);
        text += "\n";
    }
    if left_out > 0 {
        text += &format!("{left_out} more are not shown. Use get_timeline to see them.\n");
    }
    text
}

/// What an edit did, so that models need not ask for everything again.
pub fn changes(before: &Timeline, after: &Timeline, names: &Names) -> String {
    let lines = |timeline: &Timeline| {
        let mut lines = BTreeMap::new();
        let mut order = Vec::new();
        for (place, track) in timeline.tracks.iter().enumerate() {
            let mut add = |id: String, line: String| {
                order.push(id.clone());
                lines.insert(id, line);
            };
            let line = format!("{}, number {} from the front", track_line(track), place + 1);
            add(track.id.clone(), line);
            for (id, _, line) in items(track, names) {
                add(id, format!("{line}, on track {}", short(&track.id)));
            }
        }
        for marker in &timeline.markers {
            order.push(marker.id.clone());
            lines.insert(marker.id.clone(), marker_line(marker));
        }
        (lines, order)
    };
    let (old, old_order) = lines(before);
    let (new, new_order) = lines(after);
    let gone = old_order.iter().filter(|id| !new.contains_key(*id));
    let gone = gone.map(|id| {
        let line = &old[id];
        // Only what it was, not how.
        format!("Gone: {}", line.split(": ").next().unwrap_or(line))
    });
    let added = new_order.iter().filter(|id| !old.contains_key(*id));
    let added = added.map(|id| format!("New: {}", new[id]));
    let is_changed = |id: &&String| old.get(*id).is_some_and(|line| *line != new[*id]);
    let changed = new_order.iter().filter(is_changed);
    let changed = changed.map(|id| format!("Now: {}", new[id]));
    let all: Vec<String> = added.chain(changed).chain(gone).collect();
    if all.is_empty() && before == after {
        return "Nothing changed: it was like this already.".into();
    }
    if all.is_empty() {
        return "Done.".into();
    }
    let mut text = all[..all.len().min(MOST_CHANGES)].join("\n");
    if all.len() > MOST_CHANGES {
        let more = all.len() - MOST_CHANGES;
        _ = write!(text, "\nAnd {more} more changed, such as by moving along.");
    }
    text
}

/// Everything about one clip, graphic or track.
pub fn details(timeline: &Timeline, id: &str, names: &Names) -> Option<String> {
    if let Some(clip) = timeline.clip(id) {
        let mut text = clip_line(clip, names);
        effect_details(&mut text, &clip.effects, &clip.effect_windows, clip.start);
        let sharp = |zoom: &Zoom| match timeline.sharp_copy(id, zoom) {
            Some(_) => ", sharpened",
            None => "",
        };
        for (i, zoom) in clip.zooms.iter().enumerate() {
            text += &format!("\nZoom {i}: {}{}", zoom_in_words(clip, zoom), sharp(zoom));
        }
        for (i, hotspot) in clip.hotspots.iter().enumerate() {
            text += &format!("\nHotspot {i}: {}", in_words(clip, hotspot));
        }
        for HotspotZoom { zoom, hotspots } in clip.hotspot_zooms() {
            let numbers: Vec<String> = hotspots.iter().map(usize::to_string).collect();
            text += &format!(
                "\nZoom from hotspots {}: {}{}",
                numbers.join(", "),
                zoom_in_words(clip, &zoom),
                sharp(&zoom)
            );
        }
        return Some(text);
    }
    if let Some(overlay) = timeline.overlay(id) {
        let mut text = graphic_line(overlay);
        text += &format!(
            "\nRotation {}, opacity {}, enters: {} in {} seconds, leaves: {} in {} seconds",
            num(overlay.first_spot().rotation),
            num(overlay.first_spot().opacity),
            word(&overlay.enter.kind),
            num(overlay.enter.seconds),
            word(&overlay.exit.kind),
            num(overlay.exit.seconds),
        );
        for keyframe in &overlay.keyframes {
            text += &format!(
                "\nKeyframe at {}: {}, rotation {}, opacity {}, gets there: {}",
                num(overlay.origin() + keyframe.time),
                place(&keyframe.spot.placement),
                num(keyframe.spot.rotation),
                num(keyframe.spot.opacity),
                word(&keyframe.easing)
            );
        }
        let mut settings = overlay.properties.clone();
        if overlay.component == SCRIPT && settings.remove(SOURCE).is_some() {
            text += "\nA script draws it. Use read_script to see it.";
        }
        if let Some(source) = settings.remove(FROM) {
            // That could be everything said in an hour.
            let phrases = settings.remove("spans");
            let count = phrases
                .as_ref()
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let track = source["track"].as_str().unwrap_or_default();
            text += &format!(
                "\nIt shows {count} phrases of what is said on track {}. Use read_transcript to read that.",
                short(track)
            );
        }
        if is_audiogram(overlay) {
            settings.remove("samples");
            settings.remove(HEARD);
            text += &match heard(overlay) {
                None => "\nIt moves with an example, not with the sound.".into(),
                Some(None) => "\nIt moves with everything that is heard.".into(),
                Some(Some(track)) => {
                    format!("\nIt moves with the sound of track {}.", short(track))
                }
            };
        }
        text += &format!("\nSettings: {}", Value::Object(settings));
        return Some(text);
    }
    let track = timeline.tracks.iter().find(|t| t.id == id)?;
    let mut text = track_line(track);
    effect_details(&mut text, &track.effects, &track.effect_windows, 0.0);
    Some(text)
}

fn zoom_in_words(clip: &Clip, zoom: &Zoom) -> String {
    let place = match &zoom.track {
        None => format!("{}, {}", num(zoom.x), num(zoom.y)),
        Some(_) => "an object it follows".into(),
    };
    let mut text = format!(
        "{} to {}, to {place} at {} times the size, ramps {} and {}, {}",
        num(clip.start + zoom.start),
        num(clip.start + zoom.end),
        num(zoom.scale),
        num(zoom.ramp_in),
        num(zoom.ramp_out),
        word(&zoom.easing)
    );
    if let Some(track) = &zoom.track {
        if let Some(fill) = track.fill {
            text += &format!(", or less so that the object fills {}%", num(fill));
        }
        text += &format!(", smoothing {}", num(track.smoothing));
    }
    text
}

fn effect_details(text: &mut String, effects: &Effects, windows: &[EffectWindow], start: f64) {
    let all = serde_json::to_value(effects).unwrap_or_default();
    for kind in EffectKind::ALL.iter().filter(|k| effects.is_enabled(**k)) {
        let name = word(kind);
        let mut settings = all[&name].clone();
        if let Some(settings) = settings.as_object_mut() {
            settings.remove("enabled");
        }
        *text += &format!("\nEffect {name}: {settings}");
        for window in windows.iter().filter(|w| w.effect == *kind) {
            *text += &format!(
                "\n  only from {} to {}, ramps {} and {}",
                num(start + window.start),
                num(start + window.end),
                num(window.ramp_in),
                num(window.ramp_out)
            );
        }
    }
}

pub fn media_line(item: &MediaItem) -> String {
    let kind = match item.kind {
        MediaKind::Video => "video",
        MediaKind::Audio => "sound",
        MediaKind::Image => "picture",
    };
    let mut line = format!("File {} {:?}: {kind}", short(&item.id), item.details.name);
    if let Some(seconds) = item.size.duration {
        line += &format!(", {} seconds", num(seconds));
    }
    if let (Some(width), Some(height)) = (item.size.width, item.size.height) {
        line += &format!(", {width} x {height}");
    }
    if !item.on_timeline {
        line += ", not used";
    }
    if item.details.favorite {
        line += ", a favorite";
    }
    if !item.details.tags.is_empty() {
        line += &format!(", tags: {}", item.details.tags.join(", "));
    }
    if !item.details.description.is_empty() {
        line += &format!(", {:?}", item.details.description);
    }
    line
}

/// What people have in front of them when they ask something.
pub struct View<'a> {
    pub project: &'a str,
    pub timeline: &'a Timeline,
    pub media: &'a [MediaItem],
    /// Clips, graphics or a track.
    pub selected: &'a [Id],
    pub playhead: f64,
}

/// What a model has to know before it starts.
pub fn view(view: &View) -> String {
    const MOST_FILES: usize = 30;
    let names = Names::new(view.media);
    let part = Part {
        most: Some(MOST_ITEMS),
        ..Part::default()
    };
    let mut text = format!("The project is called {:?}.\n", view.project);
    text += &timeline(view.timeline, &names, &part);
    if view.media.is_empty() {
        text += "There are no media files yet.\n";
    } else {
        text += "The media files, the newest first:\n";
    }
    for item in view.media.iter().take(MOST_FILES) {
        text += &media_line(item);
        text += "\n";
    }
    if view.media.len() > MOST_FILES {
        let more = view.media.len() - MOST_FILES;
        text += &format!("{more} more are not shown. Use list_media to see them.\n");
    }
    text += &format!("The playhead is at {}.\n", num(view.playhead));
    if view.selected.is_empty() {
        text += "Nothing is selected.\n";
    } else {
        text += "Selected:\n";
        for id in view.selected {
            if let Some(details) = details(view.timeline, id, &names) {
                text += &details;
                text += "\n";
            }
        }
    }
    text
}

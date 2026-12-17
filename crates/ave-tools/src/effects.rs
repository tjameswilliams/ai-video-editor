//! Effects and zooms.

use ave_ai::{Cancel, Output};
use ave_core::easing::Easing;
use ave_core::effects::{EffectKind, EffectOwner, EffectWindow, Effects, Rgb};
use ave_core::model::Timeline;
use ave_core::zoom::Zoom;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::describe::{num, word};
pub use crate::graphics::EASINGS;
use crate::input::{list, number, object, one_of, parse, settings, switch, text};
use crate::{Def, Group, Refused, Toolbox, find_clip, find_track};

type Done = Result<Output, String>;

const EFFECTS: &[&str] = &[
    "colorCorrection",
    "look",
    "duotone",
    "posterize",
    "halftone",
    "region",
    "compression",
    "glitch",
    "chromaticAberration",
    "vhs",
    "film",
    "crt",
    "motion",
    "backdrop",
    "letterbox",
    "chromaKey",
];

pub const TOOLS: &[Def] = &[
    Def {
        name: "set_effect",
        group: Group::Effects,
        about: "Switches an effect of a clip on or off, or changes it. On a track it applies to all of its clips, except where a clip has the same effect itself. Settings that you leave out stay as they are. Most go from 0 to 1. The effects with their settings:
- colorCorrection: exposure, contrast, saturation, temperature, tint (each -1 to 1), vignette
- look: preset (tealOrange, vintage, faded, bwContrast, cinematic), strength
- duotone: shadow, highlight (colors such as \"#1a1446\")
- posterize: levels (2 to 16)
- halftone: size
- region: mode (blur, pixelate), x, y, width, height (in percent of the frame, from its top left), amount. Hides a part of the picture
- compression: amount, blockSize. Looks like a bad video file
- glitch: amount, blocks
- chromaticAberration: amount, angle (0 to 360)
- vhs: grain, bleed, tracking
- film: sepia, scratches, flicker, jitter
- crt: intensity, tint
- motion: shake, shakeSpeed, pulse, pulseRate (pulses a second, 0.1 to 10)
- backdrop: mode (mute, mono, dim, blur, tint), amount, color (only for tint). Makes the picture calm behind graphics
- letterbox: ratio (such as 2.35)
- chromaKey: color, similarity, blend. Makes a green screen transparent",
        input: || {
            object(&[
                ("id*", text("The id of a video clip or track")),
                ("effect*", one_of("Which one", EFFECTS)),
                ("on", switch("Whether it is on. Usually true")),
                ("settings", settings("The settings to change")),
            ])
        },
        run: set_effect,
        label: "Set an effect",
    },
    Def {
        name: "limit_effect",
        group: Group::Effects,
        about: "Limits an effect of a clip or track to certain stretches of time. Replaces the stretches it had. Without any, it applies all the time.",
        input: || {
            let time = object(&[
                ("start*", number("Seconds on the timeline")),
                ("end*", number("Seconds on the timeline")),
                ("ramp_in", number("Seconds until it is at full strength. Usually 0.5")),
                ("ramp_out", number("Seconds in which it goes away. Usually 0.5")),
            ]);
            object(&[
                ("id*", text("The id of a video clip or track")),
                ("effect*", one_of("Which one", EFFECTS)),
                ("times*", list("When it applies", time)),
            ])
        },
        run: limit_effect,
        label: "Time an effect",
    },
    Def {
        name: "set_zoom",
        group: Group::Zooms,
        about: "Zooms in on a part of a clip for a while. To change a zoom, give its number from get_details. Zooms of a clip cannot overlap. Look at the picture first to find the right place. For clicks and typing in a screen recording, add_hotspot is better, and for something that moves, follow_object.",
        input: || {
            object(&[
                ("clip*", text("The id of a video clip")),
                ("number", number("Which zoom to change. Leave this out to add one")),
                ("start", number("Seconds on the timeline")),
                ("end", number("Seconds on the timeline")),
                ("x", number("What to zoom in on, in percent of the picture from the left")),
                ("y", number("The same from the top")),
                ("scale", number("How many times larger, up to 10. Usually 1.5 to 2.5")),
                ("ramp_in", number("Seconds to zoom in. Usually 0.3")),
                ("ramp_out", number("Seconds to zoom out. Usually 0.5")),
                ("easing", one_of("How it speeds up and slows down", EASINGS)),
                (
                    "fill",
                    number(
                        "Only for zooms that follow an object: how much of the frame it fills, from 5 to 100 percent, never closer than `scale`. 0 keeps the same closeness",
                    ),
                ),
                (
                    "smoothing",
                    number(
                        "Only for zooms that follow an object: how calmly, from 0 to 2. Usually 0.1",
                    ),
                ),
            ])
        },
        run: set_zoom,
        label: "Zoom",
    },
    Def {
        name: "remove_zoom",
        group: Group::Zooms,
        about: "Removes a zoom from a clip. The numbers of the zooms after it go down by one.",
        input: || {
            object(&[
                ("clip*", text("The id of a clip")),
                ("number*", number("Which zoom, as in get_details")),
            ])
        },
        run: remove_zoom,
        label: "Remove a zoom",
    },
];

/// What carries effects, and when it starts. Tracks start at 0.
fn owner(timeline: &Timeline, given: &str) -> Result<(EffectOwner, f64), Refused> {
    if let Ok(clip) = find_clip(timeline, given) {
        let start = timeline.clip(&clip).map_or(0.0, |c| c.start);
        return Ok((EffectOwner::Clip(clip), start));
    }
    let track = find_track(timeline, given);
    let track = track.map_err(|e| Refused(e.0.replace("track", "clip or track")))?;
    Ok((EffectOwner::Track(track), 0.0))
}

#[derive(Deserialize)]
struct SetEffect {
    id: String,
    effect: EffectKind,
    on: Option<bool>,
    #[serde(default)]
    settings: Map<String, Value>,
}

fn set_effect(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: SetEffect = parse(input)?;
    let name = word(&wish.effect);
    let output = tools.edit(move |t| {
        let (owner, _) = owner(t, &wish.id)?;
        let (effects, _) = owner.of(t).expect("just found");
        let mut all = json!(effects);
        let effect = &mut all[word(&wish.effect)];
        let known = effect.as_object().expect("every effect is an object");
        let known: Vec<String> = known.keys().filter(|k| *k != "enabled").cloned().collect();
        for (key, value) in wish.settings {
            if !known.contains(&key) {
                let known = known.join(", ");
                return Err(Refused(format!(
                    "There is no setting {key}. There are: {known}"
                )));
            }
            let is_color = effect[&key].is_array();
            effect[&key] = match value.as_str().filter(|_| is_color) {
                Some(color) => json!(color_of(color)?),
                None => value,
            };
        }
        effect["enabled"] = wish.on.unwrap_or(true).into();
        let changed: Effects =
            serde_json::from_value(all).map_err(|e| Refused(format!("Wrong settings: {e}")))?;
        Ok(t.set_effects(&owner, |effects| *effects = changed)?)
    })?;
    // The line about a clip only says which effects are on.
    Ok(match output.text.as_str() {
        "Done." => format!("{name} was changed.").into(),
        _ => output,
    })
}

pub fn color_of(text: &str) -> Result<Rgb, Refused> {
    let digits = text.trim().trim_start_matches('#');
    let part = |i: usize| u8::from_str_radix(digits.get(i..i + 2)?, 16).ok();
    let color = match digits.len() {
        6 => part(0).zip(part(2)).zip(part(4)),
        _ => None,
    };
    let ((r, g), b) =
        color.ok_or_else(|| Refused(format!("{text} is not a color such as #1a1446")))?;
    Ok(Rgb(r, g, b))
}

#[derive(Deserialize)]
struct LimitEffect {
    id: String,
    effect: EffectKind,
    times: Vec<Time>,
}

#[derive(Deserialize)]
struct Time {
    start: f64,
    end: f64,
    ramp_in: Option<f64>,
    ramp_out: Option<f64>,
}

fn limit_effect(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let LimitEffect { id, effect, times } = parse(input)?;
    let count = times.len();
    tools.edit(move |t| {
        let (owner, start) = owner(t, &id)?;
        let (effects, windows) = owner.of(t).expect("just found");
        if !effects.is_enabled(effect) {
            let words = "That effect is not on. Use set_effect first";
            return Err(Refused(words.into()));
        }
        let old = windows.iter().enumerate().rev();
        let old: Vec<usize> = old
            .filter(|(_, w)| w.effect == effect)
            .map(|(i, _)| i)
            .collect();
        for index in old {
            t.remove_effect_window(&owner, index)?;
        }
        for time in times {
            let window = EffectWindow {
                effect,
                start: (time.start - start).max(0.0),
                end: time.end - start,
                ramp_in: time.ramp_in.unwrap_or(0.5),
                ramp_out: time.ramp_out.unwrap_or(0.5),
                easing: Easing::default(),
            };
            t.add_effect_window(&owner, window)?;
        }
        Ok(())
    })?;
    let words = match count {
        0 => "It applies all the time now.".into(),
        1 => "It applies only then now.".into(),
        n => format!("It applies in {n} stretches now."),
    };
    Ok(Output::from(words))
}

#[derive(Deserialize)]
struct SetZoom {
    clip: String,
    number: Option<f64>,
    start: Option<f64>,
    end: Option<f64>,
    x: Option<f64>,
    y: Option<f64>,
    scale: Option<f64>,
    ramp_in: Option<f64>,
    ramp_out: Option<f64>,
    easing: Option<Easing>,
    fill: Option<f64>,
    smoothing: Option<f64>,
}

fn set_zoom(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let wish: SetZoom = parse(input)?;
    tools.edit(move |t| {
        let id = find_clip(t, &wish.clip)?;
        let clip = t.clip(&id).expect("just found");
        let index = wish.number.map(|n| n as usize);
        let local = |time: f64| time - clip.start;
        let mut zoom = match index {
            Some(index) => clip
                .zooms
                .get(index)
                .cloned()
                .ok_or_else(|| Refused(format!("There is no zoom {index} on this clip")))?,
            None => {
                let Some(start) = wish.start else {
                    return Err(Refused("Give a `start` for the zoom".into()));
                };
                Zoom::around(local(start) + 0.5, clip)
            }
        };
        if let Some(start) = wish.start {
            let length = zoom.end - zoom.start;
            zoom.start = local(start);
            zoom.end = zoom.start + length;
        }
        if let Some(end) = wish.end {
            zoom.end = local(end);
        }
        // Being off by less than a frame at the edges of the clip is fine.
        if zoom.start < 0.0 && zoom.start > -0.05 {
            zoom.start = 0.0;
        }
        if zoom.end > clip.duration() && (wish.end.is_none() || zoom.end < clip.duration() + 0.05) {
            zoom.end = clip.duration();
        }
        if zoom.start < 0.0 || zoom.end > clip.duration() || zoom.start >= zoom.end {
            return Err(Refused(format!(
                "The zoom has to be inside the clip, from {} to {}",
                num(clip.start),
                num(clip.end())
            )));
        }
        if let Some(track) = &mut zoom.track {
            if let Some(fill) = wish.fill {
                track.fill = Some(fill).filter(|f| *f > 0.0);
            }
            track.smoothing = wish.smoothing.unwrap_or(track.smoothing);
        } else if wish.fill.is_some() || wish.smoothing.is_some() {
            return Err(Refused(
                "`fill` and `smoothing` are for zooms that follow an object. Make one with follow_object".into(),
            ));
        }
        if wish.x.is_some() || wish.y.is_some() {
            // It goes to a place now, not to the object.
            zoom.track = None;
        }
        zoom.x = wish.x.unwrap_or(zoom.x);
        zoom.y = wish.y.unwrap_or(zoom.y);
        zoom.scale = wish.scale.unwrap_or(zoom.scale);
        zoom.ramp_in = wish.ramp_in.unwrap_or(zoom.ramp_in);
        zoom.ramp_out = wish.ramp_out.unwrap_or(zoom.ramp_out);
        zoom.easing = wish.easing.unwrap_or(zoom.easing);
        match index {
            Some(index) => t.set_zoom(&id, index, zoom)?,
            None => t.add_zoom(&id, zoom)?,
        };
        Ok(())
    })
}

#[derive(Deserialize)]
struct RemoveZoom {
    clip: String,
    number: f64,
}

fn remove_zoom(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let RemoveZoom { clip, number } = parse(input)?;
    tools.edit(move |t| {
        let clip = find_clip(t, &clip)?;
        Ok(t.remove_zoom(&clip, number as usize)?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_effect_is_described_with_its_settings() {
        let kinds: Vec<String> = EffectKind::ALL.iter().map(word).collect();
        assert_eq!(kinds, EFFECTS);
        let all = json!(Effects::default());
        for kind in EFFECTS {
            let line = TOOLS[0].about.lines();
            let line = line.clone().find(|l| l.starts_with(&format!("- {kind}:")));
            let line = line.unwrap_or_else(|| panic!("{kind} is missing"));
            for setting in all[kind].as_object().unwrap().keys() {
                assert!(
                    setting == "enabled" || line.contains(setting.as_str()),
                    "{kind} {setting}"
                );
            }
        }
    }

    #[test]
    fn colors_are_read() {
        assert_eq!(color_of("#1a1446"), Ok(Rgb(26, 20, 70)));
        assert!(color_of("red").is_err() && color_of("#12é45").is_err());
    }
}

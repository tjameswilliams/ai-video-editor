//! Finding things in the picture, and pointing at them.

use ave_ai::{Cancel, Output};
use ave_core::model::{Placement, Timeline};
use ave_core::overlays::Motion;
use ave_graphics::find;
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::describe::num;
use crate::graphics::{chosen, new_overlay};
use crate::input::{number, object, one_of, parse, settings, text};
use crate::look::pictures;
use crate::scenes::{eyes_of, look};
use crate::{Def, Group, Toolbox};

type Done = Result<Output, String>;

const CALLOUTS: [(&str, &str); 3] = [
    ("circle", "callout.circle"),
    ("arrow", "callout.arrow"),
    ("highlight", "annotation.highlight"),
];
const FADE: f64 = 0.3;
/// How long an arrow is, as a part of the shorter side of the frame.
const ARROW: f64 = 0.27;
/// How far arrows reach from the middle of their box, as a part of its side.
const REACH: f64 = 0.45;
const DIRECTIONS: [(&str, (f64, f64)); 8] = [
    ("down", (0.0, 1.0)),
    ("up", (0.0, -1.0)),
    ("right", (1.0, 0.0)),
    ("left", (-1.0, 0.0)),
    ("downRight", (0.7, 0.7)),
    ("downLeft", (-0.7, 0.7)),
    ("upRight", (0.7, -0.7)),
    ("upLeft", (-0.7, -0.7)),
];

pub const TOOLS: &[Def] = &[
    Def {
        name: "find_in_picture",
        group: Group::Looking,
        about: "Has the AI model that looks at pictures find something in the video at one moment, such as a button, a face or a word. Tells where it is, in percent of the frame, as graphics are placed. Use this to place something exactly. To mark it, point_out does everything at once.",
        input: || {
            object(&[
                ("what*", text(WHAT)),
                (
                    "time*",
                    number("Seconds on the timeline. It has to be in view then"),
                ),
            ])
        },
        run: find_in_picture,
        label: "Find something in the picture",
    },
    Def {
        name: "point_out",
        group: Group::Graphics,
        about: "Finds something in the picture and puts a callout on it: a circle around it, an arrow to it, or a marker over it. Shows you the result, so look whether it is right. The callout stays in its place, so use it while the thing does not move, or move it along with set_keyframes.",
        input: || {
            let names = CALLOUTS.map(|(name, _)| name);
            object(&[
                ("what*", text(WHAT)),
                (
                    "time*",
                    number(
                        "When the callout appears, in seconds on the timeline. The thing has to be in view then",
                    ),
                ),
                ("seconds", number("How long it stays. Usually 3")),
                (
                    "callout",
                    one_of("Usually circle. A highlight is for lines of text", &names),
                ),
                (
                    "settings",
                    settings("Settings of the callout, such as its color, as in list_graphics"),
                ),
            ])
        },
        run: point_out,
        label: "Point something out",
    },
];

const WHAT: &str = "What to find, so that there is only one thing it can be, such as: the blue Save button at the bottom right";

/// Where something is, in percent of the frame.
#[derive(Debug, Clone, PartialEq)]
struct Found {
    /// `x` and `y` are its middle.
    place: Placement,
    is_sure: bool,
    /// What the model says about it.
    why: String,
}

const SYSTEM: &str = "You find things in frames of videos, so that people who edit them can point at them. You answer with a single line of JSON and nothing else.";

fn question(what: &str) -> String {
    format!(
        "Find this in the picture: {what}\n\n\
         Answer with one line of JSON:\n\
         {{\"visible\": true, \"left\": 0, \"top\": 0, \"right\": 0, \"bottom\": 0, \"sure\": true, \"why\": \"...\"}}\n\n\
         The four numbers are the edges of a tight box around it, in percent of the picture from 0 to 100: \
         left and right from the left side, top and bottom from the top. `sure` is whether it is clear \
         what is meant and where it is. `why` is one short sentence about what is in the box. \
         If it is not in the picture, `visible` is false and `why` says what is there instead."
    )
}

/// Reads what the model found. Some models write more than they were asked for.
fn read_answer(answer: &str) -> Result<Found, String> {
    #[derive(Deserialize)]
    struct Told {
        visible: Option<bool>,
        left: Option<f64>,
        top: Option<f64>,
        right: Option<f64>,
        bottom: Option<f64>,
        sure: Option<bool>,
        #[serde(default)]
        why: String,
    }
    let unclear = || {
        let start: String = answer.chars().take(200).collect();
        format!("The model that looks did not say where it is, but: {start}")
    };
    let json = match (answer.find('{'), answer.rfind('}')) {
        (Some(from), Some(to)) if from < to => &answer[from..=to],
        _ => return Err(unclear()),
    };
    let told: Told = serde_json::from_str(json).map_err(|_| unclear())?;
    if told.visible == Some(false) {
        return Err(format!(
            "It is not in the picture at this time. The model that looks says: {}",
            told.why.trim()
        ));
    }
    let edges = [told.left, told.top, told.right, told.bottom];
    let [Some(left), Some(top), Some(right), Some(bottom)] = edges else {
        return Err(unclear());
    };
    let is_percent = |v: f64| (-1.0..=101.0).contains(&v);
    if ![left, top, right, bottom].into_iter().all(is_percent) || right <= left || bottom <= top {
        return Err(format!(
            "The model that looks gave a place that makes no sense: {json}"
        ));
    }
    let inside = |v: f64| v.clamp(0.0, 100.0);
    let (left, top, right, bottom) = (inside(left), inside(top), inside(right), inside(bottom));
    Ok(Found {
        place: Placement {
            x: f64::midpoint(left, right),
            y: f64::midpoint(top, bottom),
            width: right - left,
            height: bottom - top,
        },
        is_sure: told.sure.unwrap_or(true),
        why: told.why.trim().into(),
    })
}

impl Found {
    fn in_words(&self) -> String {
        let place = &self.place;
        let mut text = format!(
            "Its middle is at x {}, y {}, and it is {} wide and {} high, in percent of the frame.",
            num(place.x),
            num(place.y),
            num(place.width),
            num(place.height)
        );
        if !self.why.is_empty() {
            text += &format!(" The model that looked says: {:?}.", self.why);
        }
        if !self.is_sure {
            text += " It is not sure about that.";
        }
        text
    }
}

fn locate(
    tools: &Toolbox,
    timeline: &Timeline,
    what: &str,
    time: f64,
    cancel: &Cancel,
) -> Result<Found, String> {
    let what = what.trim();
    if what.is_empty() {
        return Err("Say what to find".into());
    }
    let end = timeline.duration();
    if !(0.0..end).contains(&time) {
        return Err(format!(
            "{} is outside the video, which ends at {}",
            num(time),
            num(end)
        ));
    }
    let eyes = eyes_of(&*tools.host, &*tools.keys)?;
    let shown = time.min(end - 0.5 / timeline.frame_rate);
    let mut pictures = pictures(timeline, tools.media_folder()?, &[shown])?;
    let picture = pictures.remove(0).jpeg;
    read_answer(&look(picture, SYSTEM, &question(what), &eyes, cancel)?)
}

fn find_in_picture(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        what: String,
        time: f64,
    }
    let Wish { what, time } = parse(input)?;
    let found = locate(tools, &tools.timeline()?, &what, time, cancel)?;
    Ok(found.in_words().into())
}

fn point_out(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    #[derive(Deserialize)]
    struct Wish {
        what: String,
        time: f64,
        seconds: Option<f64>,
        callout: Option<String>,
        #[serde(default)]
        settings: Map<String, Value>,
    }
    let wish: Wish = parse(input)?;
    let seconds = wish.seconds.unwrap_or(3.0);
    if seconds <= 0.0 {
        return Err("`seconds` has to be more than 0".into());
    }
    let name = wish.callout.as_deref().unwrap_or("circle");
    let callout = CALLOUTS.iter().find(|(n, _)| *n == name);
    let (_, id) = callout.ok_or("There is no such callout")?;
    let graphic = find(id).expect("it is in the library");
    let mut chosen = chosen(graphic.fields, wish.settings, &tools.media()?)?;
    let timeline = tools.timeline()?;
    let found = locate(tools, &timeline, &wish.what, wish.time, cancel)?;

    let frame = (f64::from(timeline.width), f64::from(timeline.height));
    let mut overlay = new_overlay(graphic, wish.time);
    overlay.placement = match name {
        "arrow" => {
            let given = chosen.get("direction").and_then(Value::as_str);
            let (direction, place) = arrow_to(&found.place, given, frame);
            chosen.insert("direction".into(), direction.into());
            place
        }
        "highlight" => grown(&found.place, 1.0, 1.0),
        // Corners would be outside of a circle that only just fits.
        _ => grown(&found.place, 1.2, 4.0),
    };
    overlay.properties.extend(chosen);
    // It must not make the video longer.
    overlay.end = (wish.time + seconds).min(timeline.duration());
    let fade = Motion {
        seconds: FADE.min((overlay.end - overlay.start) / 3.0),
        ..Motion::FADE
    };
    (overlay.enter, overlay.exit) = (fade, fade);
    let middle = f64::midpoint(overlay.start, overlay.end);
    let mut done = tools.edit(move |t| {
        t.add_overlay(overlay)?;
        Ok(())
    })?;
    done.text += &format!(
        "\n{} This is how it looks at {}. If it is not right, use change_graphic.",
        found.in_words(),
        num(middle)
    );
    done.pictures = pictures(&tools.timeline()?, tools.media_folder()?, &[middle])?;
    Ok(done)
}

fn grown(place: &Placement, times: f64, more: f64) -> Placement {
    Placement {
        width: place.width * times + more,
        height: place.height * times + more,
        ..*place
    }
}

/// Where an arrow has to be so that its tip is at the edge of something. It
/// comes from the side with the most room, unless a direction is given.
fn arrow_to(
    thing: &Placement,
    given: Option<&str>,
    frame: (f64, f64),
) -> (&'static str, Placement) {
    let (x, y) = (thing.x / 100.0 * frame.0, thing.y / 100.0 * frame.1);
    let half = (
        thing.width / 200.0 * frame.0,
        thing.height / 200.0 * frame.1,
    );
    let room = |(dx, dy): (f64, f64)| {
        let across = match dx {
            0.0 => f64::INFINITY,
            dx if dx > 0.0 => x - half.0,
            _ => frame.0 - x - half.0,
        };
        let down = match dy {
            0.0 => f64::INFINITY,
            dy if dy > 0.0 => y - half.1,
            _ => frame.1 - y - half.1,
        };
        across.min(down)
    };
    let named = given.and_then(|name| DIRECTIONS.iter().find(|(n, _)| *n == name));
    let (name, (dx, dy)) = *named.unwrap_or_else(|| {
        let straight = DIRECTIONS[..4].iter();
        straight
            .max_by(|a, b| room(a.1).total_cmp(&room(b.1)))
            .expect("there are four")
    });
    let usual = ARROW * frame.0.min(frame.1);
    // Shorter if there is little room, but always long enough to be seen.
    let side = usual.min(room((dx, dy))).max(usual / 3.0);
    let place = Placement {
        x: (x - dx * (half.0 + REACH * side)) / frame.0 * 100.0,
        y: (y - dy * (half.1 + REACH * side)) / frame.1 * 100.0,
        width: side / frame.0 * 100.0,
        height: side / frame.1 * 100.0,
    };
    (name, place)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_are_read_with_more_around_them() {
        let answer = "Here it is:\n```json\n{\"visible\": true, \"left\": 10, \"top\": 20, \"right\": 30, \"bottom\": 24, \"sure\": false, \"why\": \"A button.\"}\n```";
        let found = read_answer(answer).unwrap();
        let place = Placement {
            x: 20.0,
            y: 22.0,
            width: 20.0,
            height: 4.0,
        };
        assert_eq!((found.place, found.is_sure), (place, false));
        for (answer, problem) in [
            (
                r#"{"visible": false, "why": "Only a wall."}"#,
                "Only a wall.",
            ),
            ("On the left", "did not say where"),
            (
                r#"{"left": 100, "top": 20, "right": 900, "bottom": 40}"#,
                "makes no sense",
            ),
            (
                r#"{"left": 30, "top": 20, "right": 20, "bottom": 40}"#,
                "makes no sense",
            ),
        ] {
            let e = read_answer(answer).unwrap_err();
            assert!(e.contains(problem), "{e}");
        }
    }

    #[test]
    fn arrows_end_at_the_edge_and_come_from_where_there_is_room() {
        let thing = Placement {
            x: 80.0,
            y: 50.0,
            width: 10.0,
            height: 10.0,
        };
        let frame = (1600.0, 900.0);
        let tip = |(dx, dy): (f64, f64), place: &Placement| {
            (
                place.x + dx * REACH * place.width,
                place.y + dy * REACH * place.height,
            )
        };
        let (name, place) = arrow_to(&thing, None, frame);
        assert_eq!(name, "right");
        let (x, y) = tip((1.0, 0.0), &place);
        assert!((x - 75.0).abs() < 1e-9 && (y - 50.0).abs() < 1e-9);
        // Its box is a square.
        assert!((place.width * 16.0 - place.height * 9.0).abs() < 1e-9);

        let (name, place) = arrow_to(&thing, Some("up"), frame);
        assert_eq!(name, "up");
        let (x, y) = tip((0.0, -1.0), &place);
        assert!((x - 80.0).abs() < 1e-9 && (y - 55.0).abs() < 1e-9);
    }
}

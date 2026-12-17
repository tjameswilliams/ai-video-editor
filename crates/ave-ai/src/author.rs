//! Has a model write a graphic, tries it out, and has it repaired until it
//! works.

use std::fmt;
use std::sync::OnceLock;

use ave_graphics::script::{self, NAME, REQUEST, SCRIPT, SOURCE};
use ave_graphics::{Moment, Painter, Properties, graphic_of};
use image::codecs::jpeg::JpegEncoder;
use serde_json::{Value, json};

use crate::ask::{Cancel, Error, Request, Tool, ask};
use crate::message::{Answer, Ending, Message, Part};
use crate::settings::Model;

/// Times a model is asked for one graphic, with the first.
const ATTEMPTS: u32 = 4;
/// Behind what the reviewer sees, where the video would be.
const BACKDROP: [u8; 3] = [92, 98, 106];
const REVIEW_WIDTH: f32 = 960.0;

const SUBMIT: &str = "submit_graphic";
const PATCH: &str = "patch_graphic";

/// A graphic that people want.
pub struct Job {
    /// In their own words: what it should be, or what should change.
    pub request: String,
    /// The graphic to change. Nothing for a new one.
    pub current: Option<Properties>,
    pub seconds: f64,
    /// The room it has in the video, in pixels.
    pub size: (f32, f32),
    /// The rules of the style guides to follow. Empty if there are none.
    pub style: String,
}

/// A model with its key.
#[derive(Clone)]
pub struct Access {
    pub model: Model,
    pub key: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Stage {
    /// 1 for the first time, more when it has to be repaired.
    pub attempt: u32,
    pub doing: Doing,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Doing {
    Thinking,
    /// Letters so far.
    Writing(usize),
    Trying,
    /// Another look at how it turned out.
    Looking,
}

#[derive(Debug, PartialEq)]
pub enum WriteError {
    Ask(Error),
    /// It never worked. This was wrong with the last one.
    GaveUp(String),
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ask(e) => e.fmt(f),
            Self::GaveUp(problem) => write!(
                f,
                "The model could not write a graphic that works. The last problem: {problem}"
            ),
        }
    }
}

impl std::error::Error for WriteError {}

/// What the model is working on.
#[derive(Default)]
struct Draft {
    source: String,
    name: String,
}

/// Writes or changes a graphic, and returns its properties. It takes a while,
/// so call it from a thread of its own. `reviewer` looks at the result, if
/// there is one.
pub fn write_graphic(
    job: &Job,
    writer: &Access,
    reviewer: Option<&Access>,
    cancel: &Cancel,
    progress: &mut dyn FnMut(Stage),
) -> Result<Properties, WriteError> {
    let mut draft = Draft::default();
    if let Some(current) = &job.current {
        draft.source = text_in(current, SOURCE);
        draft.name = text_in(current, NAME);
    }
    let mut reviewer = reviewer;
    // Works, but could look better.
    let mut working = None;
    let mut problem = String::new();
    let tools = tools();
    for attempt in 1..=ATTEMPTS {
        let mut stage = |doing| progress(Stage { attempt, doing });
        stage(Doing::Thinking);
        let question = [question(job, &draft, &problem)];
        let request = Request {
            system: instructions(),
            messages: &question,
            tools: &tools,
            thinks: false,
        };
        let answer = ask(&writer.model, &writer.key, &request, cancel, &mut |p| {
            stage(match p.letters {
                0 => Doing::Thinking,
                letters => Doing::Writing(letters),
            });
        });
        let answer = match (answer, working.take()) {
            (Ok(answer), done) => {
                working = done;
                answer
            }
            // People who stop it want nothing, but a failure is no reason to
            // lose what there is.
            (Err(e), Some(done)) if e != Error::Cancelled => return Ok(done),
            (Err(e), _) => return Err(WriteError::Ask(e)),
        };
        if let Err(e) = take(&answer, &mut draft) {
            problem = e;
            continue;
        }
        stage(Doing::Trying);
        let finished = finish(job, &draft);
        if let Err(e) = script::check(&draft.source, &finished, job.seconds, job.size) {
            problem = format!("It does not work. {e}");
            continue;
        }
        // One look is enough. More would be about taste.
        let Some(reviewer) = reviewer.take().filter(|_| attempt < ATTEMPTS) else {
            return Ok(finished);
        };
        stage(Doing::Looking);
        match review(job, &finished, reviewer, cancel)? {
            None => return Ok(finished),
            Some(critique) => {
                problem = format!("It works, but someone who saw it says: {critique}");
                working = Some(finished);
            }
        }
    }
    working.ok_or(WriteError::GaveUp(problem))
}

fn text_in(properties: &Properties, key: &str) -> String {
    let text = properties.get(key).and_then(Value::as_str);
    text.unwrap_or_default().to_string()
}

/// The same for every graphic, so that services can reuse it.
fn instructions() -> &'static str {
    static TEXT: OnceLock<String> = OnceLock::new();
    TEXT.get_or_init(|| {
        // Other computers have other fonts.
        let wanted = [
            "Helvetica Neue",
            "Avenir Next",
            "Avenir Next Condensed",
            "Futura",
            "Gill Sans",
            "Optima",
            "Georgia",
            "Didot",
            "Baskerville",
            "Rockwell",
            "American Typewriter",
            "Impact",
            "Menlo",
            "Courier New",
            "Marker Felt",
            "Chalkboard",
            "Snell Roundhand",
            "Arial",
            "Segoe UI",
            "Bahnschrift",
            "Cambria",
            "Consolas",
            "Inter",
            "Roboto",
            "Noto Sans",
            "DejaVu Sans",
        ];
        let there = ave_graphics::font_names();
        let fonts: Vec<_> = wanted
            .into_iter()
            .filter(|w| there.iter().any(|f| f == w))
            .collect();
        format!(
            "{}Fonts that are there: {}.\n\n{}",
            include_str!("author.md"),
            fonts.join(", "),
            script::REFERENCE
        )
    })
}

fn question(job: &Job, draft: &Draft, problem: &str) -> Message {
    let mut text = String::new();
    let mut add = |title: &str, words: &str| {
        text += &format!("# {title}\n\n{}\n\n", words.trim());
    };
    if !job.style.trim().is_empty() {
        add("Style guides to follow", &job.style);
    }
    if let Some(current) = &job.current {
        add("What was asked for before", &text_in(current, REQUEST));
        add("What to change now", &job.request);
    } else {
        add("What to make", &job.request);
    }
    let (width, height) = job.size;
    let room = format!(
        "It is shown for {:.1} seconds, {width} by {height} pixels.",
        job.seconds
    );
    add("Time and room", &room);
    if !draft.source.is_empty() {
        add(
            "The script so far",
            &format!("```rhai\n{}\n```", draft.source),
        );
    }
    if let Some(settings) = job.current.as_ref().and_then(changed_settings) {
        let words = "These are not as `SETTINGS` in the script says, because people changed them. \
                     They are kept, unless you change the `value` of that setting in the script.";
        add("Changed settings", &format!("{words}\n\n{settings}"));
    }
    if !problem.is_empty() {
        add("What is wrong with it", problem);
        add("Now", "Repair this, and keep everything that was good.");
    }
    Message::text(text)
}

fn tools() -> Vec<Tool> {
    let text = |about: &str| json!({"type": "string", "description": about});
    vec![
        Tool {
            name: SUBMIT,
            description: "Hands in a whole graphic.".into(),
            input: json!({
                "type": "object",
                "properties": {
                    "name": text("What people see in the timeline: two to four words"),
                    "source": text("The whole script"),
                },
                "required": ["name", "source"],
            }),
        },
        Tool {
            name: PATCH,
            description: "Replaces one piece of the script so far.".into(),
            input: json!({
                "type": "object",
                "properties": {
                    "search": text("Text that is in the script exactly once"),
                    "replace": text("What to put there instead"),
                },
                "required": ["search", "replace"],
            }),
        },
    ]
}

/// Puts what a model answered into the draft, or says what is wrong with it.
fn take(answer: &Answer, draft: &mut Draft) -> Result<(), String> {
    if answer.ending == Ending::CutOff {
        return Err("Your answer was too long and was cut off. Write a shorter script".into());
    }
    if answer.calls.is_empty() {
        let source = code_in(&answer.text);
        draft.source = source.ok_or("There was no script in your answer. Use the tools")?;
        return Ok(());
    }
    // All of them or none, or the next patches would not fit.
    let mut source = draft.source.clone();
    for call in &answer.calls {
        let input = call.input.as_ref();
        let input = input.map_err(|_| format!("What you gave {} was not valid JSON", call.name))?;
        let get = |key: &str| {
            let text = input.get(key).and_then(Value::as_str);
            text.ok_or_else(|| format!("{} needs the text `{key}`", call.name))
        };
        match call.name.as_str() {
            SUBMIT => {
                let given = get("source")?;
                source = code_in(given).unwrap_or_else(|| given.to_string());
                if let Some(name) = input.get("name").and_then(Value::as_str) {
                    draft.name = name.trim().chars().take(60).collect();
                }
            }
            PATCH => {
                let (search, replace) = (get("search")?, get("replace")?);
                match source.matches(search).count() {
                    _ if search.is_empty() => return Err("`search` is empty".into()),
                    1 => source = source.replacen(search, replace, 1),
                    n => {
                        return Err(format!(
                            "`search` has to be in the script once, but is there {n} times:\n{search}"
                        ));
                    }
                }
            }
            other => return Err(format!("There is no tool {other}")),
        }
    }
    draft.source = source;
    Ok(())
}

/// The script in an answer that was given as plain words.
fn code_in(text: &str) -> Option<String> {
    // Some local models think out loud.
    let text = text.rsplit("</think>").next()?;
    let fenced = text.split("```").skip(1).step_by(2).map(|block| {
        // The first line names the language.
        block.split_once('\n').map_or(block, |(_, code)| code)
    });
    let mut whole = fenced
        .chain([text])
        .filter(|code| code.contains("fn render("));
    Some(whole.next()?.trim().to_string())
}

/// The properties of the graphic as it is now.
fn finish(job: &Job, draft: &Draft) -> Properties {
    let mut properties = Properties::new();
    properties.insert(SOURCE.into(), draft.source.clone().into());
    let Some(graphic) = graphic_of(SCRIPT, &properties) else {
        // The check will say why.
        return properties;
    };
    let start = graphic.start();
    let mut request = job.request.trim().to_string();
    if let Some(current) = &job.current {
        let before = graphic_of(SCRIPT, current)
            .map(|g| g.start())
            .unwrap_or_default();
        for (key, value) in &start {
            // What people chose stays, unless the model changed it on purpose.
            let chosen = current.get(key).filter(|_| before.get(key) == Some(value));
            properties.insert(key.clone(), chosen.unwrap_or(value).clone());
        }
        let earlier = text_in(current, REQUEST);
        if !earlier.is_empty() {
            request = format!("{earlier}\n{request}");
        }
    } else {
        properties.extend(start);
    }
    let name = if draft.name.is_empty() {
        graphic.name
    } else {
        &draft.name
    };
    properties.insert(NAME.into(), name.into());
    properties.insert(REQUEST.into(), request.into());
    properties
}

/// The settings that people changed, as JSON.
fn changed_settings(current: &Properties) -> Option<String> {
    let start = graphic_of(SCRIPT, current)?.start();
    let is_changed = |(key, value): &(&String, &Value)| current.get(*key) != Some(value);
    let changed = start.iter().filter(is_changed);
    let changed: Properties = changed
        .filter_map(|(key, _)| Some((key.clone(), current.get(key)?.clone())))
        .collect();
    (!changed.is_empty()).then(|| Value::Object(changed).to_string())
}

/// Shows the graphic to a model. Returns what it says is wrong, if anything.
/// Only people can stop the work here: a reviewer that fails is left out.
fn review(
    job: &Job,
    properties: &Properties,
    reviewer: &Access,
    cancel: &Cancel,
) -> Result<Option<String>, WriteError> {
    let mut request = format!("What was asked for:\n{}", text_in(properties, REQUEST));
    request += "\n\nThe pictures of the result:";
    let mut parts = vec![Part::Text(request)];
    parts.extend(pictures(job, properties).into_iter().map(Part::Jpeg));
    let question = Request {
        system: include_str!("reviewer.md"),
        messages: &[Message::User(parts)],
        tools: &[],
        thinks: false,
    };
    match ask(
        &reviewer.model,
        &reviewer.key,
        &question,
        cancel,
        &mut |_| {},
    ) {
        Ok(answer) => Ok(critique_in(&answer.text)),
        Err(Error::Cancelled) => Err(WriteError::Ask(Error::Cancelled)),
        Err(_) => Ok(None),
    }
}

fn pictures(job: &Job, properties: &Properties) -> Vec<Vec<u8>> {
    let Some(graphic) = graphic_of(SCRIPT, properties) else {
        return Vec::new();
    };
    let (width, height) = job.size;
    let scale = (REVIEW_WIDTH / width.max(height)).min(1.0);
    let output = [width, height].map(|side| (side * scale).round().max(1.0) as u16);
    let mut painter = Painter::new();
    [0.15, 0.5, 0.85]
        .into_iter()
        .filter_map(|part| {
            let moment = Moment {
                time: job.seconds * part,
                duration: job.seconds,
                width,
                height,
            };
            let node = graphic.draw(properties, &moment);
            let pixels = painter.paint(&node, job.size, (output[0], output[1]), None);
            let over_backdrop = |pixel: &[u8; 4]| {
                let see_through = 255 - u32::from(pixel[3]);
                [0, 1, 2].map(|i| {
                    let behind = u32::from(BACKDROP[i]) * see_through / 255;
                    (u32::from(pixel[i]) + behind).min(255) as u8
                })
            };
            let rgb: Vec<u8> = pixels
                .as_chunks::<4>()
                .0
                .iter()
                .flat_map(over_backdrop)
                .collect();
            let mut jpeg = Vec::new();
            let encoder = JpegEncoder::new_with_quality(&mut jpeg, 85);
            let [width, height] = output.map(u32::from);
            let color = image::ExtendedColorType::Rgb8;
            image::ImageEncoder::write_image(encoder, &rgb, width, height, color).ok()?;
            Some(jpeg)
        })
        .collect()
}

/// Anything that is not a clear complaint counts as approval.
fn critique_in(text: &str) -> Option<String> {
    let text = text.rsplit("</think>").next()?;
    let json = text.get(text.find('{')?..=text.rfind('}')?)?;
    let verdict: Value = serde_json::from_str(json).ok()?;
    let is_bad = verdict["looks_good"] == false || verdict["looks_good"] == "false";
    let critique = verdict["critique"].as_str()?.trim();
    (is_bad && !critique.is_empty()).then(|| critique.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scripts_are_found_in_plain_answers() {
        let code = "fn render(ctx) {}";
        for text in [
            code.to_string(),
            format!("Sure:\n```rhai\n{code}\n```\nEnjoy"),
            format!("<think>```\nfn render(old)\n```</think>```\n{code}```"),
            format!("```\nnot it\n```\n```js\n{code}\n```"),
        ] {
            assert_eq!(code_in(&text).as_deref(), Some(code), "{text}");
        }
        assert_eq!(code_in("I cannot do that"), None);
    }

    #[test]
    fn only_clear_complaints_count() {
        let bad = r#"Here: {"looks_good": false, "critique": " Too small "}"#;
        assert_eq!(critique_in(bad).as_deref(), Some("Too small"));
        for fine in [
            r#"{"looks_good": true, "critique": "Too small"}"#,
            r#"{"looks_good": false, "critique": ""}"#,
            r#"{"critique": "Too small"}"#,
            "}{",
            "Looks good",
        ] {
            assert_eq!(critique_in(fine), None, "{fine}");
        }
    }
}

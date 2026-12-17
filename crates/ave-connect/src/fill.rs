//! Puts what people want into a copy of a workflow.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::graph::{Graph, Spot, shortened, source};
use crate::workflow::{Field, Role, Takes, Workflow, loader};

/// Values by the keys of their fields. Files are paths, and lists of files are
/// lists of paths.
pub type Given = BTreeMap<String, Value>;

/// A workflow that is ready to run.
#[derive(Clone, Debug, PartialEq)]
pub struct Filled {
    pub graph: Graph,
    pub seed: Option<i64>,
    /// What was not done as it was asked.
    pub notes: Vec<String>,
}

/// A video this many times as large as the result is slow for no gain.
const MUCH_LARGER: f64 = 1.5;

/// `upload` hands a file to ComfyUI and returns what that calls it. `seed` is
/// used where no other is given, as ComfyUI does nothing if a workflow is the
/// same as before.
pub fn fill(
    workflow: &Workflow,
    given: &Given,
    seed: u32,
    upload: &mut dyn FnMut(&Path) -> Result<String, String>,
) -> Result<Filled, String> {
    if let Some(issue) = workflow.issues().into_iter().find(|i| i.is_serious) {
        return Err(format!(
            "The inputs of the workflow {:?} have to be set up again in the ComfyUI settings: {}",
            workflow.name, issue.text
        ));
    }
    let mut wishes: HashMap<&str, &Value> = HashMap::new();
    for (name, value) in given {
        let field = workflow.field_named(name).ok_or_else(|| {
            let keys: Vec<&str> = workflow.fields.iter().map(|f| f.key.as_str()).collect();
            format!("There is no `{name}`. There are: {}", keys.join(", "))
        })?;
        wishes.insert(&field.key, value);
    }
    let mut filler = Filler {
        workflow,
        graph: workflow.graph.clone(),
        notes: vec![],
        uploads: HashMap::new(),
        upload,
    };
    let mut seed_used = None;
    for field in &workflow.fields {
        let wish = wishes.get(field.key.as_str()).copied();
        let wish = wish.filter(|w| !is_nothing(w)).or(field.standard.as_ref());
        match wish {
            Some(wish) if field.role.is_list() => filler.list(field, wish)?,
            Some(wish) => {
                let value = filler.value(field, wish)?;
                if field.role == Role::Seed {
                    seed_used = value.as_i64();
                }
                for spot in &field.spots {
                    filler.graph.set(spot, value.clone());
                }
            }
            None if field.is_needed => {
                return Err(format!("It needs `{}`: {}", field.key, about(field)));
            }
            // What is in the workflow would come into every video.
            None if field.role.is_list() => filler.list(field, &json!([]))?,
            None => {}
        }
    }
    // A seed of the workflow itself that may stay the same has no field.
    if seed_used.is_none() {
        let most = workflow.field(Role::Seed).and_then(|f| f.max);
        let seed = most.map_or(seed, |most| {
            seed % (most.max(0.0) as u32).saturating_add(1).max(1)
        });
        let spots: Vec<Spot> = seeds(&filler.graph);
        seed_used = (!spots.is_empty()).then_some(seed.into());
        for spot in spots {
            filler.graph.set(&spot, json!(seed));
        }
    }
    Ok(Filled {
        graph: filler.graph,
        seed: seed_used,
        notes: filler.notes,
    })
}

fn seeds(graph: &Graph) -> Vec<Spot> {
    let nodes = graph.nodes().into_iter();
    let seeds = nodes.flat_map(|n| {
        let values = n.values().filter(|(_, v)| v.is_number());
        let seeds = values.filter(|(name, _)| ["seed", "noise_seed"].contains(name));
        seeds.map(move |(name, _)| n.spot(name))
    });
    seeds.collect()
}

fn about(field: &Field) -> String {
    match field.about.is_empty() {
        true => format!("a {}", field.takes.name()),
        false => field.about.clone(),
    }
}

fn is_nothing(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.trim().is_empty(),
        Value::Array(list) => list.iter().all(is_nothing),
        _ => false,
    }
}

struct Filler<'a> {
    workflow: &'a Workflow,
    graph: Graph,
    notes: Vec<String>,
    /// Files that ComfyUI has, by their paths.
    uploads: HashMap<String, String>,
    upload: &'a mut dyn FnMut(&Path) -> Result<String, String>,
}

impl Filler<'_> {
    fn value(&mut self, field: &Field, wish: &Value) -> Result<Value, String> {
        let wrong = |what: &str| format!("`{}` has to be {what}, not {wish}", field.key);
        // Models put numbers in quotes.
        let number = || match wish {
            Value::String(text) => text.trim().parse().ok(),
            other => other.as_f64(),
        };
        Ok(match field.takes {
            Takes::Text => {
                let text = match wish {
                    Value::String(text) => text.clone(),
                    Value::Number(_) | Value::Bool(_) => wish.to_string(),
                    _ => return Err(wrong("text")),
                };
                if field.role == Role::Prompt {
                    let text = plain(text.trim());
                    match self.workflow.added.trim() {
                        "" => text.into(),
                        added => format!("{text}, {added}").into(),
                    }
                } else {
                    text.into()
                }
            }
            Takes::Switch => match wish {
                Value::Bool(_) => wish.clone(),
                Value::String(text) if text.eq_ignore_ascii_case("true") => true.into(),
                Value::String(text) if text.eq_ignore_ascii_case("false") => false.into(),
                _ => return Err(wrong("true or false")),
            },
            Takes::Choice => {
                let Some(text) = wish.as_str() else {
                    return Err(wrong("one of the options"));
                };
                let mut options = field.options.iter();
                match options.find(|o| o.eq_ignore_ascii_case(text.trim())) {
                    Some(option) => option.as_str().into(),
                    None if field.options.is_empty() => text.into(),
                    None => return Err(wrong(&format!("one of {}", field.options.join(", ")))),
                }
            }
            Takes::Number | Takes::Whole => {
                let wanted = number()
                    .filter(|n| n.is_finite())
                    .ok_or_else(|| wrong("a number"))?;
                // Seeds are too large for exact fractions.
                if field.takes == Takes::Whole
                    && field.min.is_none()
                    && field.max.is_none()
                    && let Some(exact) = wish.as_i64()
                {
                    return Ok(exact.into());
                }
                let mut value = wanted;
                value = field.min.map_or(value, |min| value.max(min));
                value = field.max.map_or(value, |max| value.min(max));
                if value != wanted {
                    let note =
                        format!("{} was set to {value}, as {wanted} does not fit", field.key);
                    self.notes.push(note);
                }
                if field.in_frames {
                    value = (value * self.workflow.frames_per_second()).round();
                }
                match field.takes == Takes::Whole || field.in_frames {
                    true => json!(value.round() as i64),
                    false => json!(value),
                }
            }
            Takes::Picture | Takes::Sound | Takes::Video => {
                let file = match wish {
                    Value::Array(list) => list.iter().find(|f| !is_nothing(f)),
                    file => Some(file),
                };
                let file = file.and_then(Value::as_str);
                self.upload(file.ok_or_else(|| wrong("a file"))?)?.into()
            }
        })
    }

    fn upload(&mut self, path: &str) -> Result<String, String> {
        if let Some(name) = self.uploads.get(path) {
            return Ok(name.clone());
        }
        let name = (self.upload)(Path::new(path))?;
        self.uploads.insert(path.into(), name.clone());
        Ok(name)
    }

    /// Fills the first inputs of a list and takes the others away, together
    /// with the nodes that only they read from.
    fn list(&mut self, field: &Field, wish: &Value) -> Result<(), String> {
        let files = match wish {
            Value::Array(list) => list.iter().filter(|f| !is_nothing(f)).collect(),
            single => vec![single],
        };
        let mut names = vec![];
        let room = field.room();
        if files.len() > room {
            let note = format!(
                "{} takes {room} files, so the others were left out",
                field.key
            );
            self.notes.push(note);
        }
        for file in files.into_iter().take(room) {
            let path = file
                .as_str()
                .ok_or_else(|| format!("`{}` takes files, not {file}", field.key))?;
            names.push(self.upload(path)?);
        }

        let mut spots = field.spots.clone();
        while spots.len() < names.len() {
            let next = spots.last().and_then(|last| self.another(last));
            spots.push(next.ok_or_else(|| format!("There is no more room in {}", field.key))?);
        }
        let mut taken = HashSet::new();
        for (spot, name) in spots.iter().zip(&names) {
            let missing = || format!("Nothing loads a file for #{spot}");
            let mut found = loader(&self.graph, spot, field.takes).ok_or_else(missing)?;
            // Two inputs can read from the same node.
            if !taken.insert(found.file.node.clone()) {
                self.separate(spot).ok_or_else(missing)?;
                found = loader(&self.graph, spot, field.takes).ok_or_else(missing)?;
                taken.insert(found.file.node.clone());
            }
            self.graph.set(&found.file, name.as_str().into());
        }
        for spot in &spots[names.len()..] {
            let Some(found) = loader(&self.graph, spot, field.takes) else {
                continue;
            };
            self.graph.unset(spot);
            for node in found.between.iter().chain([&found.file.node]) {
                if self.graph.readers(node).is_empty() {
                    self.graph.remove(node);
                }
            }
        }
        Ok(())
    }

    /// Adds an input with the next number, with its own nodes to load a file.
    fn another(&mut self, last: &Spot) -> Option<Spot> {
        let name = last.input.trim_end_matches(|c: char| c.is_ascii_digit());
        let number: u32 = last.input[name.len()..].parse().ok()?;
        let next = Spot::new(&last.node, &format!("{name}{}", number + 1));
        let link = self.graph.get(last)?.clone();
        self.graph.set(&next, link);
        self.separate(&next)?;
        Some(next)
    }

    /// Gives an input its own copy of the nodes it gets its file from.
    fn separate(&mut self, spot: &Spot) -> Option<()> {
        let mut spot = spot.clone();
        // At most the loader and one node in between.
        for _ in 0..2 {
            let link = self.graph.get(&spot)?.clone();
            let from = source(&link)?;
            let copy = self.graph.copy(from)?;
            self.graph.set(&spot, json!([copy, link[1]]));
            let node = self.graph.node(&copy)?;
            let next = node.links().next().map(|(input, _)| node.spot(input));
            match next {
                Some(next) => spot = next,
                None => break,
            }
        }
        Some(())
    }
}

/// Some models read only plain quotes and dashes.
fn plain(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\u{2018}' | '\u{2019}' | '\u{201a}' => plain.push('\''),
            '\u{201c}' | '\u{201d}' | '\u{201e}' => plain.push('"'),
            '\u{2013}' | '\u{2014}' => plain.push('-'),
            '\u{2026}' => plain.push_str("..."),
            '\u{a0}' => plain.push(' '),
            c => plain.push(c),
        }
    }
    plain
}

/// What is different between two workflows, one line for each input.
pub fn changes(before: &Graph, after: &Graph) -> Vec<String> {
    let mut lines = vec![];
    for node in after.nodes() {
        let Some(old) = before.node(node.id) else {
            lines.push(format!("#{} {} is new", node.id, node.class));
            continue;
        };
        for (input, value) in node.inputs() {
            match old.input(input) {
                Some(same) if same == value => {}
                Some(other) => lines.push(format!(
                    "#{}.{input}: {} became {}",
                    node.id,
                    shortened(other),
                    shortened(value)
                )),
                None => lines.push(format!("#{}.{input} is new: {}", node.id, shortened(value))),
            }
        }
        let gone = old
            .inputs()
            .filter(|(input, _)| node.input(input).is_none());
        lines.extend(gone.map(|(input, _)| format!("#{}.{input} was taken away", node.id)));
    }
    let gone = before.nodes().into_iter();
    let gone = gone.filter(|n| after.node(n.id).is_none());
    lines.extend(gone.map(|n| format!("#{} {} was taken away", n.id, n.class)));
    lines
}

/// Fills a workflow with made up values, to see whether every field does
/// something. Returns what changed, and the keys of fields that did nothing.
pub fn trial(workflow: &Workflow) -> Result<(Vec<String>, Vec<String>), String> {
    let mut given = Given::new();
    for field in &workflow.fields {
        let now = workflow.value_of(field).cloned().unwrap_or_default();
        let file = |extension: &str| json!(format!("/test-{}.{extension}", field.key));
        let value = match field.takes {
            Takes::Text => json!(format!("A test of {}", field.key)),
            Takes::Number | Takes::Whole => {
                let now = now.as_f64().unwrap_or(1.0);
                let below = field.min.unwrap_or(0.0);
                let step = if field.in_frames {
                    1.0 / workflow.frames_per_second()
                } else {
                    1.0
                };
                let now = if field.in_frames { now * step } else { now };
                match field.max {
                    Some(max) if now + 1.0 > max => json!((now - 1.0).max(below)),
                    _ => json!(now + 1.0),
                }
            }
            Takes::Switch => json!(!now.as_bool().unwrap_or(false)),
            Takes::Choice => {
                let other = field
                    .options
                    .iter()
                    .find(|o| Some(o.as_str()) != now.as_str());
                other
                    .or(field.options.first())
                    .map_or(json!("test"), |o| json!(o))
            }
            Takes::Picture => file("png"),
            Takes::Sound => file("wav"),
            Takes::Video => file("mp4"),
        };
        given.insert(field.key.clone(), value);
    }
    let named = |path: &Path| Ok(path.to_string_lossy().trim_start_matches('/').to_string());
    let all = fill(workflow, &given, 1, &mut { named })?;
    let mut idle = vec![];
    for field in &workflow.fields {
        // Without this field the result has to be another.
        let mut without = workflow.clone();
        without.fields.retain(|f| f.key != field.key);
        let mut rest = given.clone();
        rest.remove(&field.key);
        if fill(&without, &rest, 1, &mut { named })?.graph == all.graph {
            idle.push(field.key.clone());
        }
    }
    Ok((changes(&workflow.graph, &all.graph), idle))
}

/// If a video is much larger than what a workflow makes, the size to bring it
/// down to first. The workflow would do that itself, but slowly.
pub fn oversized(workflow: &Workflow, given: &Given, video: (u32, u32)) -> Option<(u32, u32)> {
    let side = |role: Role| -> Option<u32> {
        let field = workflow.field(role)?;
        let given = given.get(&field.key).filter(|v| !is_nothing(v));
        let value = given.or(field.standard.as_ref());
        let value = value.or_else(|| workflow.value_of(field))?;
        value.as_f64().filter(|v| *v > 0.0).map(|v| v as u32)
    };
    let (width, height) = (side(Role::Width)?, side(Role::Height)?);
    let area = |(w, h): (u32, u32)| f64::from(w) * f64::from(h);
    let (long, short) = (width.max(height), width.min(height));
    let fits = if video.0 >= video.1 {
        (long, short)
    } else {
        (short, long)
    };
    (area(video) >= MUCH_LARGER * area(fits)).then_some(fits)
}

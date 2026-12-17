//! Finds out what a workflow makes and what can be set in it.
//!
//! People who make workflows give the nodes that are meant to be changed a
//! title, and ComfyUI's own inputs have the same names everywhere. This goes by
//! both. What it finds is a start: people and models can change all of it.

use std::collections::HashSet;

use serde_json::Value;

use crate::graph::{Graph, Node, Spot, source};
use crate::workflow::{Field, Kind, Makes, Role, Takes, Workflow, file_input, loader};

const PROMPTS: [&str; 12] = [
    "prompt",
    "positive_prompt",
    "text_prompt",
    "user_prompt",
    "caption",
    "tags",
    "text",
    "text_g",
    "text_l",
    "clip_g",
    "clip_l",
    "t5xxl",
];
const FRAMES: [&str; 7] = [
    "length",
    "num_frames",
    "frames",
    "frame_count",
    "video_frames",
    "num_video_frames",
    "frames_number",
];
const SECONDS: [&str; 3] = ["seconds", "duration", "max_duration"];
const SEEDS: [&str; 2] = ["seed", "noise_seed"];

/// Describes a new workflow.
pub fn describe(name: &str, graph: Graph) -> Workflow {
    let output = output(&graph);
    let mut guess = Guess {
        used: match &output {
            Some((id, _)) => graph.before(id).iter().map(|n| n.id.into()).collect(),
            None => graph.nodes().iter().map(|n| n.id.into()).collect(),
        },
        graph: &graph,
        fields: vec![],
    };
    let makes = output.as_ref().map_or(Makes::Picture, |(_, makes)| *makes);
    guess.knobs();
    guess.prompts(output.as_ref().map(|(id, _)| id.as_str()));
    guess.lengths();
    guess.sizes(output.as_ref().map(|(id, _)| id.as_str()));
    guess.seeds();
    guess.files();
    let kind = guess.kind(makes);
    let fields = guess.finish(kind);
    Workflow {
        name: name.trim().into(),
        kind,
        fields,
        output: output.map(|(id, _)| id),
        graph,
        ..Workflow::default()
    }
}

/// The node with the result.
fn output(graph: &Graph) -> Option<(String, Makes)> {
    let mut found = graph.nodes().into_iter().filter_map(|node| {
        let class = node.class.to_lowercase();
        let is_preview = class.starts_with("preview");
        if !is_preview && !class.contains("save") && !class.contains("combine") {
            return None;
        }
        let reads = |word: &str| node.links().any(|(input, _)| input.contains(word));
        let makes = if class.contains("video") || class.contains("animated") {
            Makes::Video
        } else if class.contains("audio") && reads("audio") {
            Makes::Sound
        } else if class.contains("image") && reads("image") {
            Makes::Picture
        } else {
            return None;
        };
        Some((is_preview, node.id.to_string(), makes))
    });
    let mut best = found.next()?;
    for (is_preview, id, makes) in found {
        let is_better = (is_preview, makes != Makes::Video) < (best.0, best.2 != Makes::Video);
        if is_better {
            best = (is_preview, id, makes);
        }
    }
    Some((best.1, best.2))
}

struct Guess<'a> {
    graph: &'a Graph,
    /// Nodes that the result depends on.
    used: HashSet<String>,
    fields: Vec<Field>,
}

impl<'a> Guess<'a> {
    fn nodes(&self) -> impl Iterator<Item = Node<'a>> + use<'a> {
        let used = self.used.clone();
        let nodes = self.graph.nodes().into_iter();
        nodes.filter(move |n| used.contains(n.id))
    }

    fn has(&self, role: Role) -> bool {
        self.fields.iter().any(|f| f.role == role)
    }

    fn add(&mut self, label: &str, role: Role, takes: Takes, spots: Vec<Spot>) -> &mut Field {
        self.fields.push(Field {
            label: label.into(),
            role,
            takes: role.takes().unwrap_or(takes),
            spots,
            ..Field::default()
        });
        self.fields.last_mut().unwrap()
    }

    /// Nodes that hold a single value and say in their title what it is for.
    fn knobs(&mut self) {
        let mut texts = vec![];
        for node in self.nodes() {
            let class = node.class.to_lowercase();
            let is_knob = class.starts_with("primitive")
                || class.contains("constant")
                || ["string", "customcombo", "seednode"].contains(&class.as_str());
            if !is_knob {
                continue;
            }
            let names = ["value", "string", "choice", "seed"];
            let Some((input, value)) = node.values().find(|(name, _)| names.contains(name)) else {
                continue;
            };
            let spots = vec![node.spot(input)];
            let label = label(&node);
            let role = role(&label, value);
            let takes = match value {
                Value::Bool(_) => Takes::Switch,
                Value::Number(n) if n.is_f64() || class.contains("float") => Takes::Number,
                Value::Number(_) => Takes::Whole,
                Value::String(_) if input == "choice" => Takes::Choice,
                Value::String(_) => Takes::Text,
                _ => continue,
            };
            if input == "seed" {
                continue;
            }
            if role == Role::Other && node.title == node.class {
                // Without a title it can be anything, but a text is likely the
                // prompt.
                if takes == Takes::Text {
                    texts.push(spots);
                }
                continue;
            }
            if role == Role::Prompt && self.has(Role::Prompt) {
                self.add(&label, Role::Other, Takes::Text, spots);
                continue;
            }
            let field = self.add(&label, role, takes, spots);
            if takes == Takes::Choice {
                let options = node.values().filter(|(name, _)| name.starts_with("option"));
                let options = options.filter_map(|(_, v)| v.as_str());
                field.options = options
                    .filter(|o| !o.is_empty())
                    .map(String::from)
                    .collect();
            }
        }
        if !self.has(Role::Prompt) {
            // A text with a title that does not say much is better than one
            // without.
            let titled = self.fields.iter().position(|f| {
                f.role == Role::Other && f.takes == Takes::Text && self.is_read_as_prompt(&f.spots)
            });
            if let Some(titled) = titled {
                self.fields[titled].role = Role::Prompt;
            } else if let Some(spots) = texts.into_iter().find(|s| self.is_read_as_prompt(s)) {
                self.add("Prompt", Role::Prompt, Takes::Text, spots);
            }
        }
    }

    /// Whether a text ends up in a prompt, perhaps after it was put into
    /// another text.
    fn is_read_as_prompt(&self, spots: &[Spot]) -> bool {
        const STEPS: usize = 6;
        let mut nodes: Vec<String> = spots.iter().map(|s| s.node.clone()).collect();
        for _ in 0..STEPS {
            let readers: Vec<Spot> = nodes.iter().flat_map(|n| self.graph.readers(n)).collect();
            if readers.iter().any(|r| PROMPTS.contains(&r.input.as_str())) {
                return true;
            }
            nodes = readers.into_iter().map(|r| r.node).collect();
        }
        false
    }

    /// Prompts that are in the nodes that use them.
    fn prompts(&mut self, output: Option<&str>) {
        let mut near: Vec<Node> = match output {
            Some(output) => self.graph.before(output),
            None => self.graph.nodes(),
        };
        // What goes in as negative is nearer to the result than what makes it
        // negative, so follow those inputs.
        let mut negative: Vec<Spot> = vec![];
        let mut positive: Vec<Spot> = vec![];
        for (name, into) in [("positive", &mut positive), ("negative", &mut negative)] {
            let starts = near.iter().filter_map(|n| source(n.input(name)?));
            for start in starts.collect::<Vec<_>>() {
                let before = self.graph.before(start);
                let mut nodes = self.graph.node(start).into_iter().chain(before);
                if let Some(spots) = nodes.find_map(|n| prompt_in(&n)) {
                    *into = spots;
                    break;
                }
            }
        }
        // Both come from the same text if there is no negative prompt.
        negative.retain(|s| !positive.contains(s));
        near.retain(|n| !negative.iter().any(|s| s.node == n.id));
        if !self.has(Role::Prompt) {
            if positive.is_empty() {
                positive = near.iter().find_map(prompt_in).unwrap_or_default();
            }
            if !positive.is_empty() {
                self.add("Prompt", Role::Prompt, Takes::Text, positive);
            }
        }
        if negative.is_empty() {
            let named = near.iter().find(|n| {
                let value = n.input("negative_prompt").or(n.input("negative"));
                value.is_some_and(Value::is_string)
            });
            let input = |n: &Node| match n.input("negative_prompt") {
                Some(_) => n.spot("negative_prompt"),
                None => n.spot("negative"),
            };
            negative.extend(named.map(input));
        }
        if !negative.is_empty() && !self.has(Role::Negative) {
            self.add("Negative prompt", Role::Negative, Takes::Text, negative);
        }
        // Texts next to the prompt.
        for (input, label) in [("lyrics", "Lyrics"), ("reference_text", "Reference text")] {
            let nodes = self.nodes();
            let is_text = |n: &Node| n.input(input).is_some_and(Value::is_string);
            let spots: Vec<Spot> = nodes.filter(is_text).map(|n| n.spot(input)).collect();
            if !spots.is_empty() {
                self.add(label, Role::Other, Takes::Text, spots);
            }
        }
    }

    fn numbers(&self, names: &[&str], fits: impl Fn(&Node) -> bool) -> Vec<Spot> {
        let nodes = self.nodes().filter(|n| fits(n));
        let values = nodes.flat_map(|n| {
            let numbers = n.values().filter(|(_, v)| v.is_number());
            numbers.map(move |(name, _)| (n, name))
        });
        values
            .filter(|(_, name)| names.contains(name))
            .map(|(n, name)| n.spot(name))
            .collect()
    }

    fn lengths(&mut self) {
        if self.has(Role::Length) {
            return;
        }
        let makes = |n: &Node| {
            let class = n.class.to_lowercase();
            ["latent", "encode", "tovideo", "audio", "music"]
                .iter()
                .any(|word| class.contains(word))
                && !class.contains("load")
        };
        let seconds = self.numbers(&SECONDS, makes);
        if !seconds.is_empty() {
            self.add("Length", Role::Length, Takes::Number, seconds);
            return;
        }
        let frames = self.numbers(&FRAMES, makes);
        if !frames.is_empty() {
            let field = self.add("Length", Role::Length, Takes::Number, frames);
            field.in_frames = true;
        }
    }

    fn sizes(&mut self, output: Option<&str>) {
        if self.has(Role::Width) || self.has(Role::Height) {
            return;
        }
        let near = match output {
            Some(output) => self.graph.before(output),
            None => self.graph.nodes(),
        };
        let both = |n: &Node| Some((n.input("width")?.as_u64()?, n.input("height")?.as_u64()?));
        let Some(size) = near.iter().find_map(both) else {
            for name in ["aspect_ratio", "megapixels"] {
                let spots: Vec<_> = near
                    .iter()
                    .filter(|n| n.class.contains("Resolution"))
                    .filter(|n| n.input(name).is_some_and(|v| source(v).is_none()))
                    .map(|n| n.spot(name))
                    .collect();
                if !spots.is_empty() {
                    let (label, takes) = match name {
                        "aspect_ratio" => ("Aspect ratio", Takes::Text),
                        _ => ("Megapixels", Takes::Number),
                    };
                    self.add(label, Role::Other, takes, spots);
                }
            }
            return;
        };
        // Pictures are often made as large as the result before they are used.
        let same: Vec<_> = near.iter().filter(|n| both(n) == Some(size)).collect();
        for (name, role) in [("width", Role::Width), ("height", Role::Height)] {
            let spots = same.iter().map(|n| n.spot(name)).collect();
            let label = if role == Role::Width {
                "Width"
            } else {
                "Height"
            };
            self.add(label, role, Takes::Whole, spots);
        }
    }

    fn seeds(&mut self) {
        let seeds = self.numbers(&SEEDS, |_| true);
        if !seeds.is_empty() && !self.has(Role::Seed) {
            self.add("Seed", Role::Seed, Takes::Whole, seeds);
        }
    }

    fn files(&mut self) {
        let mut in_lists = HashSet::new();
        let kinds = [
            (Takes::Picture, Role::Pictures, "Reference pictures"),
            (Takes::Sound, Role::Sounds, "Reference sounds"),
            (Takes::Video, Role::Videos, "Reference videos"),
        ];
        for (takes, role, label) in kinds {
            let mut groups: Vec<(String, Vec<Spot>)> = vec![];
            for node in self.nodes() {
                for (input, _) in node.links() {
                    let name = input.trim_end_matches(|c: char| c.is_ascii_digit());
                    if name.len() == input.len() {
                        continue;
                    }
                    let spot = node.spot(input);
                    let Some(loader) = loader(self.graph, &spot, takes) else {
                        continue;
                    };
                    let group = format!("{}.{name}", node.id);
                    in_lists.insert(loader.file.node);
                    match groups.iter_mut().find(|(g, _)| *g == group) {
                        Some((_, spots)) => spots.push(spot),
                        None => groups.push((group, vec![spot])),
                    }
                }
            }
            // Inputs such as `image1` can be single, but not those in a group
            // such as `images.image_0`.
            groups.sort_by_key(|(_, spots)| std::cmp::Reverse(spots.len()));
            let Some((_, spots)) = groups.into_iter().next() else {
                continue;
            };
            if spots.len() > 1 || spots[0].input.contains('.') {
                self.add(label, role, takes, spots);
            } else if let Some(loader) = loader(self.graph, &spots[0], takes) {
                in_lists.remove(&loader.file.node);
            }
        }

        let alone = |takes: Takes| -> Vec<(Spot, String)> {
            let nodes = self.nodes().filter(|n| !in_lists.contains(n.id));
            let files = nodes.filter_map(|n| Some(n.spot(file_input(self.graph, n.id, takes)?)));
            files
                .map(|spot| {
                    let title = self.graph.node(&spot.node).map_or("", |n| n.title);
                    let readers = self.graph.readers(&spot.node);
                    let names = readers.iter().map(|r| r.input.as_str());
                    let names = names.chain([title]).collect::<Vec<_>>().join(" ");
                    (spot, names.to_lowercase())
                })
                .collect()
        };
        let mut pictures = alone(Takes::Picture);
        let sounds = alone(Takes::Sound);
        let videos = alone(Takes::Video);
        let is_last = |names: &str| ["end", "last"].iter().any(|word| names.contains(word));
        if pictures.len() > 1 {
            pictures.sort_by_key(|(_, names)| is_last(names));
        }
        for (i, (spot, _)) in pictures.into_iter().enumerate() {
            match i {
                0 => self.add("Picture", Role::Picture, Takes::Picture, vec![spot]),
                1 => self.add(
                    "Last picture",
                    Role::LastPicture,
                    Takes::Picture,
                    vec![spot],
                ),
                n => {
                    let label = format!("Picture {}", n + 1);
                    self.add(&label, Role::Other, Takes::Picture, vec![spot])
                }
            };
        }
        for (i, (spot, names)) in sounds.into_iter().enumerate() {
            let is_voice = ["voice", "reference", "speaker"]
                .iter()
                .any(|word| names.contains(word));
            let label = format!("Sound {}", i + 1);
            match (is_voice, i) {
                (true, 0) => self.add("Voice", Role::Voice, Takes::Sound, vec![spot]),
                (false, 0) => self.add("Sound", Role::Sound, Takes::Sound, vec![spot]),
                _ => self.add(&label, Role::Other, Takes::Sound, vec![spot]),
            };
        }
        for (i, (spot, _)) in videos.into_iter().enumerate() {
            let label = format!("Video {}", i + 1);
            match i {
                0 => self.add("Video", Role::Video, Takes::Video, vec![spot]),
                _ => self.add(&label, Role::Other, Takes::Video, vec![spot]),
            };
        }
    }

    fn kind(&self, makes: Makes) -> Kind {
        let has = |role| self.has(role);
        match makes {
            Makes::Sound => {
                let speaks = |n: Node| {
                    let class = n.class.to_lowercase();
                    ["tts", "voice", "speech", "speaker"]
                        .iter()
                        .any(|word| class.contains(word))
                };
                match has(Role::Voice) || self.nodes().any(speaks) {
                    true => Kind::Speech,
                    false => Kind::Music,
                }
            }
            Makes::Picture if has(Role::Picture) || has(Role::Pictures) => Kind::PictureToPicture,
            Makes::Picture => Kind::TextToPicture,
            Makes::Video if has(Role::Pictures) || has(Role::Videos) => Kind::References,
            Makes::Video if has(Role::Video) => Kind::VideoToVideo,
            Makes::Video if has(Role::LastPicture) => Kind::FirstAndLast,
            Makes::Video if has(Role::Sound) || has(Role::Voice) => Kind::PictureAndSound,
            Makes::Video => match (has(Role::Picture), self.nodes().any(|n| makes_sound(&n))) {
                (false, false) => Kind::TextToVideo,
                (true, false) => Kind::PictureToVideo,
                (false, true) => Kind::TextToVideoWithSound,
                (true, true) => Kind::PictureToVideoWithSound,
            },
        }
    }

    /// Adds what goes for all fields, and puts them in a sensible order.
    fn finish(mut self, kind: Kind) -> Vec<Field> {
        self.fields.sort_by_key(|f| {
            Role::ALL
                .iter()
                .position(|(_, role)| *role == f.role)
                .unwrap_or_default()
        });
        let mut keys: Vec<String> = vec![];
        for field in &mut self.fields {
            let key = match field.role {
                Role::Other => key(&field.label),
                role => key(role.name()),
            };
            let others = (2..).map(|n| format!("{key}_{n}"));
            let mut names = std::iter::once(key.clone()).chain(others);
            field.key = names.find(|k| !keys.contains(k)).unwrap_or(key);
            keys.push(field.key.clone());
            field.about = about(field.role, kind).into();
            field.is_needed = matches!(
                field.role,
                Role::Prompt
                    | Role::Picture
                    | Role::LastPicture
                    | Role::Sound
                    | Role::Video
                    | Role::Pictures
            );
            if matches!(field.role, Role::Width | Role::Height | Role::Length) {
                field.min = Some(0.0);
            }
        }
        self.fields
    }
}

/// The inputs of a node that hold a prompt.
fn prompt_in(node: &Node) -> Option<Vec<Spot>> {
    let is_text = |name: &&&str| node.input(name).is_some_and(Value::is_string);
    let mut names = PROMPTS.iter().filter(is_text);
    let first = names.next()?;
    // Some models take the same text more than once.
    let several = ["text_g", "text_l", "clip_g", "clip_l", "t5xxl"];
    let mut spots = vec![node.spot(first)];
    if several.contains(first) {
        spots.extend(names.map(|name| node.spot(name)));
    }
    Some(spots)
}

fn makes_sound(node: &Node) -> bool {
    node.class.contains("DecodeAudio") || node.class.contains("AudioDecode")
}

/// What a title says, without the kind of value that ComfyUI's own templates
/// put before it: `Float (Duration)` is the duration.
fn label(node: &Node) -> String {
    let title = node.title.trim();
    let inner = title
        .strip_suffix(')')
        .and_then(|t| t.split_once('('))
        .map(|(_, inner)| inner.trim());
    let is_kind = |text: &str| {
        let first = text.split([' ', '(']).next().unwrap_or_default();
        let kinds = [
            "float", "int", "integer", "boolean", "string", "text", "input", "number", "custom",
        ];
        kinds.contains(&first.to_lowercase().as_str())
    };
    let title = match inner {
        Some(inner) if !inner.is_empty() && is_kind(title) => inner,
        _ => title.split('(').next().unwrap_or(title).trim(),
    };
    let title = title.replace('_', " ");
    let mut letters = title.chars();
    match letters.next() {
        Some(first) => first.to_uppercase().chain(letters).collect(),
        None => title,
    }
}

fn role(label: &str, value: &Value) -> Role {
    let label = label.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| label.contains(w));
    match value {
        Value::String(_) if has(&["negative"]) => Role::Negative,
        Value::String(_) if has(&["prompt"]) && !has(&["system", "template"]) => Role::Prompt,
        Value::Number(_) if has(&["duration", "seconds"]) || label == "length" => Role::Length,
        Value::Number(_) if has(&["fps", "frame rate", "framerate", "frames per second"]) => {
            Role::Fps
        }
        Value::Number(_) if label == "width" => Role::Width,
        Value::Number(_) if label == "height" => Role::Height,
        Value::Number(_) if has(&["seed"]) => Role::Seed,
        _ => Role::Other,
    }
}

/// Turns a label into a key: `Upscale factor` becomes `upscale_factor`.
pub fn key(label: &str) -> String {
    let mut key = String::new();
    for c in label.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            key.push(c);
        } else if !key.is_empty() && !key.ends_with('_') {
            key.push('_');
        }
    }
    let key = key.trim_end_matches('_');
    if key.is_empty() {
        "input".into()
    } else {
        key.into()
    }
}

/// What a field does, for people and models.
fn about(role: Role, kind: Kind) -> &'static str {
    match role {
        Role::Prompt if kind == Kind::Speech => "The exact words to say.",
        Role::Prompt if kind.makes_own_sound() => {
            "What to see and what to hear: the exact words people say, sounds and music."
        }
        Role::Prompt => "Describes what to make.",
        Role::Negative => "What must not be in it.",
        Role::Picture if kind == Kind::PictureToPicture => "The picture to change.",
        Role::Picture => "The first frame.",
        Role::LastPicture => "The last frame.",
        Role::Sound => "The sound that the picture moves to, such as someone speaking.",
        Role::Voice => "A recording of the voice to speak with. Only to use another voice.",
        Role::Video => "The video to change.",
        Role::Pictures => {
            "What people, things and places look like, the most important first. Only what is in this shot."
        }
        Role::Sounds => "A voice or style to take over. Only when that is asked for.",
        Role::Videos => "Movement to take over, or a video to change or continue.",
        Role::Width | Role::Height => "The size in pixels. Only to get another size than usual.",
        Role::Length => "How long it is, in seconds.",
        Role::Fps => "Frames per second.",
        Role::Seed => "Only to repeat an earlier result. Otherwise every result is different.",
        Role::Other => "",
    }
}

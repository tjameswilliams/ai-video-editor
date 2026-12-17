//! Workflows with a description of what people can set in them.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::graph::{Graph, Spot, in_order, source};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Workflow {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    /// When to use it, for people and models.
    pub about: String,
    /// How to write prompts for it. See [`Workflow::guide`].
    pub guide: String,
    /// Addresses of the pages that the guide is from.
    pub sources: Vec<String>,
    pub graph: Graph,
    pub fields: Vec<Field>,
    /// The node with the result. Nothing if any will do.
    pub output: Option<String>,
    /// Frames per second, to turn seconds into frames.
    pub fps: Option<f64>,
    /// Goes after every prompt.
    pub added: String,
    /// Another ComfyUI than the usual one.
    pub address: String,
    /// Frames to cut off the end of every video.
    pub cut_frames: u32,
    /// People do not want it used.
    pub is_off: bool,
    /// The one to use for its kind if nobody says which.
    pub is_preferred: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    TextToPicture,
    PictureToPicture,
    TextToVideo,
    PictureToVideo,
    FirstAndLast,
    PictureAndSound,
    TextToVideoWithSound,
    PictureToVideoWithSound,
    References,
    VideoToVideo,
    Music,
    Speech,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Makes {
    Picture,
    Video,
    Sound,
}

impl Kind {
    pub const ALL: [Self; 12] = [
        Self::TextToVideo,
        Self::PictureToVideo,
        Self::FirstAndLast,
        Self::PictureAndSound,
        Self::TextToVideoWithSound,
        Self::PictureToVideoWithSound,
        Self::References,
        Self::VideoToVideo,
        Self::TextToPicture,
        Self::PictureToPicture,
        Self::Music,
        Self::Speech,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::TextToPicture => "Text to picture",
            Self::PictureToPicture => "Picture to picture",
            Self::TextToVideo => "Text to video",
            Self::PictureToVideo => "Picture to video",
            Self::FirstAndLast => "First and last frame to video",
            Self::PictureAndSound => "Picture and sound to video",
            Self::TextToVideoWithSound => "Text to video with sound",
            Self::PictureToVideoWithSound => "Picture to video with sound",
            Self::References => "References to video with sound",
            Self::VideoToVideo => "Video to video",
            Self::Music => "Music and sounds",
            Self::Speech => "Speech",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|k| k.name().eq_ignore_ascii_case(name.trim()))
    }

    pub fn makes(self) -> Makes {
        match self {
            Self::TextToPicture | Self::PictureToPicture => Makes::Picture,
            Self::Music | Self::Speech => Makes::Sound,
            _ => Makes::Video,
        }
    }

    /// Whether videos come with a sound that the model made for them.
    pub fn makes_own_sound(self) -> bool {
        matches!(
            self,
            Self::TextToVideoWithSound | Self::PictureToVideoWithSound | Self::References
        )
    }

    /// Roles without which a workflow of this kind makes no sense.
    pub fn needs(self) -> &'static [Role] {
        match self {
            Self::PictureToPicture | Self::PictureToVideo | Self::PictureToVideoWithSound => {
                &[Role::Picture]
            }
            Self::FirstAndLast => &[Role::Picture, Role::LastPicture],
            Self::PictureAndSound => &[Role::Picture, Role::Sound],
            Self::References => &[Role::Pictures],
            Self::VideoToVideo => &[Role::Video],
            _ => &[],
        }
    }
}

/// Something that can be set in a workflow.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Field {
    /// What models call it.
    pub key: String,
    /// What people see.
    pub label: String,
    pub role: Role,
    pub takes: Takes,
    /// Where the value goes: one or more inputs that hold a value. For several
    /// files these are the numbered inputs that read from the nodes which load
    /// them, in their order.
    pub spots: Vec<Spot>,
    /// For several files: how many fit, if more than there are spots.
    pub most: Option<usize>,
    /// Whether nothing can be made without it.
    pub is_needed: bool,
    /// What it does, and when to set it.
    pub about: String,
    /// Used if nothing is given. Without it, what is in the workflow stays.
    pub standard: Option<Value>,
    /// For sounds and videos this is how long they may be, in seconds.
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub options: Vec<String>,
    /// Whether the workflow counts frames. People always give seconds.
    pub in_frames: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Prompt,
    Negative,
    /// The first frame, or the picture to change.
    Picture,
    LastPicture,
    Sound,
    /// A recording of a voice to speak with.
    Voice,
    Video,
    Pictures,
    Sounds,
    Videos,
    Width,
    Height,
    Length,
    Fps,
    Seed,
    #[default]
    Other,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Takes {
    #[default]
    Text,
    Number,
    Whole,
    Switch,
    Choice,
    Picture,
    Sound,
    Video,
}

impl Takes {
    pub const FILES: [Self; 3] = [Self::Picture, Self::Sound, Self::Video];

    pub const ALL: [(&str, Self); 8] = [
        ("text", Self::Text),
        ("number", Self::Number),
        ("whole number", Self::Whole),
        ("switch", Self::Switch),
        ("choice", Self::Choice),
        ("picture", Self::Picture),
        ("sound", Self::Sound),
        ("video", Self::Video),
    ];

    pub fn name(self) -> &'static str {
        Self::ALL.iter().find(|(_, t)| *t == self).unwrap().0
    }

    pub fn is_file(self) -> bool {
        Self::FILES.contains(&self)
    }
}

impl Role {
    pub const ALL: [(&str, Self); 16] = [
        ("prompt", Self::Prompt),
        ("negative prompt", Self::Negative),
        ("picture", Self::Picture),
        ("last picture", Self::LastPicture),
        ("sound", Self::Sound),
        ("voice", Self::Voice),
        ("video", Self::Video),
        ("pictures", Self::Pictures),
        ("sounds", Self::Sounds),
        ("videos", Self::Videos),
        ("width", Self::Width),
        ("height", Self::Height),
        ("length", Self::Length),
        ("frame rate", Self::Fps),
        ("seed", Self::Seed),
        ("other", Self::Other),
    ];

    pub fn name(self) -> &'static str {
        Self::ALL.iter().find(|(_, r)| *r == self).unwrap().0
    }

    /// Whether it takes any number of files.
    pub fn is_list(self) -> bool {
        matches!(self, Self::Pictures | Self::Sounds | Self::Videos)
    }

    /// What it takes, if that is always the same.
    pub fn takes(self) -> Option<Takes> {
        Some(match self {
            Self::Prompt | Self::Negative => Takes::Text,
            Self::Picture | Self::LastPicture | Self::Pictures => Takes::Picture,
            Self::Sound | Self::Voice | Self::Sounds => Takes::Sound,
            Self::Video | Self::Videos => Takes::Video,
            Self::Width | Self::Height | Self::Seed => Takes::Whole,
            Self::Length | Self::Fps => Takes::Number,
            Self::Other => return None,
        })
    }
}

impl Field {
    /// How many files fit.
    pub fn room(&self) -> usize {
        if self.role.is_list() {
            self.most.unwrap_or(0).max(self.spots.len())
        } else {
            1
        }
    }

    /// What prompts call the files of a list, such as `<Picture 1>`.
    pub fn tag(&self, number: usize) -> Option<String> {
        let name = match self.role {
            Role::Pictures => "Picture",
            Role::Sounds => "Audio",
            Role::Videos => "Video",
            _ => return None,
        };
        Some(format!("<{name} {number}>"))
    }
}

/// Something about a workflow that is not right.
#[derive(Clone, Debug, PartialEq)]
pub struct Issue {
    /// The key of the field that it is about.
    pub field: Option<String>,
    pub text: String,
    /// Whether nothing can be made until it is repaired.
    pub is_serious: bool,
}

impl Workflow {
    pub fn field(&self, role: Role) -> Option<&Field> {
        self.fields.iter().find(|f| f.role == role)
    }

    /// Finds a field by its key, label or role.
    pub fn field_named(&self, name: &str) -> Option<&Field> {
        let plain = |text: &str| text.to_lowercase().replace([' ', '-'], "_");
        let name = plain(name.trim());
        let by = |what: fn(&Field) -> &str| self.fields.iter().find(|f| plain(what(f)) == name);
        by(|f| &f.key)
            .or_else(|| by(|f| &f.label))
            .or_else(|| by(|f| f.role.name()))
    }

    /// What is in the workflow at the place of a field now.
    pub fn value_of(&self, field: &Field) -> Option<&Value> {
        if field.role.is_list() {
            return None;
        }
        self.graph.get(field.spots.first()?)
    }

    /// What a field is if nothing is given. Lengths are in seconds.
    pub fn usual_value(&self, field: &Field) -> Option<Value> {
        match (&field.standard, self.value_of(field)) {
            (Some(standard), _) => Some(standard.clone()),
            (None, Some(Value::Number(frames))) if field.in_frames => {
                let seconds = frames.as_f64().unwrap_or(0.0) / self.frames_per_second();
                Some(Value::from((seconds * 100.0).round() / 100.0))
            }
            (None, value) => value.cloned(),
        }
    }

    /// How many frames per second its videos have.
    pub fn frames_per_second(&self) -> f64 {
        const USUAL: f64 = 24.0;
        self.known_frame_rate().unwrap_or(USUAL)
    }

    pub(crate) fn known_frame_rate(&self) -> Option<f64> {
        let own = self
            .field(Role::Fps)
            .and_then(|f| f.standard.as_ref().or(self.value_of(f)));
        let own = own.and_then(Value::as_f64).or(self.fps);
        own.or_else(|| fps_in(&self.graph)).filter(|fps| *fps > 0.0)
    }

    /// How to write prompts for it, also if nobody wrote that down.
    pub fn guide(&self) -> &str {
        match self.guide.trim() {
            "" if self.kind == Kind::References => include_str!("references.md"),
            guide => guide,
        }
    }

    pub fn can_run(&self) -> bool {
        self.issues().iter().all(|i| !i.is_serious)
    }

    /// Everything that is not right.
    pub fn issues(&self) -> Vec<Issue> {
        let mut issues = vec![];
        let mut add = |field: Option<&Field>, is_serious, text: String| {
            issues.push(Issue {
                field: field.map(|f| f.key.clone()),
                text,
                is_serious,
            });
        };
        if let Some(output) = &self.output
            && self.graph.node(output).is_none()
        {
            add(None, true, format!("The output #{output} does not exist"));
        }
        for (i, field) in self.fields.iter().enumerate() {
            let name = &field.label;
            let is_word = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_';
            if field.key.is_empty() || !field.key.chars().all(is_word) {
                let text = format!("The key {:?} may only have a-z, 0-9 and _", field.key);
                add(Some(field), true, text);
            }
            if self.fields[..i].iter().any(|f| f.key == field.key) {
                add(
                    Some(field),
                    true,
                    format!("Two inputs are called {}", field.key),
                );
            }
            if field.role.takes().is_some_and(|t| t != field.takes) {
                let text = format!(
                    "{name}: a {} cannot take a {}",
                    field.role.name(),
                    field.takes.name()
                );
                add(Some(field), true, text);
            }
            if field.spots.is_empty() {
                add(Some(field), true, format!("{name} does not set anything"));
            }
            for spot in &field.spots {
                if let Err((is_serious, problem)) = self.check_spot(field, spot) {
                    add(Some(field), is_serious, format!("{name}: {problem}"));
                }
            }
            if field.role.is_list()
                && !field
                    .spots
                    .is_sorted_by_key(|s| (&s.node, in_order(&s.input)))
            {
                let text = format!(
                    "{name}: the inputs are not in their order, so {} in a prompt would be another file",
                    field.tag(1).unwrap_or_default()
                );
                add(Some(field), true, text);
            }
            let taken = self.fields[..i]
                .iter()
                .find(|f| f.spots.iter().any(|s| field.spots.contains(s)));
            if let Some(other) = taken {
                add(
                    Some(field),
                    true,
                    format!("{name} and {} set the same thing", other.label),
                );
            }
        }
        for role in self.kind.needs() {
            let kind = self.kind.name();
            match self.field(*role) {
                None => add(None, false, format!("{kind} usually has a {}", role.name())),
                // References can also be videos alone.
                Some(f) if !f.is_needed && !role.is_list() => {
                    let text = format!("{} is usually needed for {kind}", f.label);
                    add(Some(f), false, text);
                }
                Some(_) => {}
            }
        }
        if self.kind != Kind::VideoToVideo && self.field(Role::Prompt).is_none() {
            add(None, false, "There is no prompt".into());
        }
        issues
    }

    fn check_spot(&self, field: &Field, spot: &Spot) -> Result<(), (bool, String)> {
        let Some(node) = self.graph.node(&spot.node) else {
            return Err((true, format!("there is no node #{}", spot.node)));
        };
        let value = node.input(&spot.input);
        if field.role.is_list() {
            return match loader(&self.graph, spot, field.takes) {
                Some(_) => Ok(()),
                None => Err((
                    true,
                    format!(
                        "#{spot} does not read from a node that loads a {}",
                        field.takes.name()
                    ),
                )),
            };
        }
        match value {
            Some(value) => match source(value) {
                None => Ok(()),
                Some(from) => {
                    let values = self.graph.node(from);
                    let values: Vec<String> = values
                        .into_iter()
                        .flat_map(|n| {
                            n.values()
                                .map(move |(input, _)| format!("#{}.{input}", n.id))
                        })
                        .collect();
                    let instead = match values.is_empty() {
                        true => String::new(),
                        false => format!(". Perhaps {} is meant", values.join(" or ")),
                    };
                    Err((true, format!("#{spot} is read from #{from}{instead}")))
                }
            },
            // Nodes can have inputs that were left out.
            None => Err((
                false,
                format!("#{spot} is not in the workflow, but it may exist"),
            )),
        }
    }
}

/// How a numbered input gets its file.
#[derive(Clone, Debug, PartialEq)]
pub struct Loader {
    /// Where the name of the file goes.
    pub file: Spot,
    /// A node in between, such as one that takes the pictures out of a video.
    pub between: Option<String>,
}

/// Finds the node that loads the file for an input.
pub fn loader(graph: &Graph, spot: &Spot, takes: Takes) -> Option<Loader> {
    let first = graph.node(source(graph.get(spot)?)?)?;
    if let Some(input) = file_input(graph, first.id, takes) {
        return Some(Loader {
            file: first.spot(input),
            between: None,
        });
    }
    let mut links = first.links();
    let (Some((_, second)), None) = (links.next(), links.next()) else {
        return None;
    };
    let input = file_input(graph, second, takes)?;
    Some(Loader {
        file: Spot::new(second, input),
        between: Some(first.id.into()),
    })
}

/// The input with the name of a file, if this node loads one of that kind.
pub fn file_input<'a>(graph: &'a Graph, node: &str, takes: Takes) -> Option<&'a str> {
    let node = graph.node(node)?;
    let class = node.class.to_lowercase();
    let (word, inputs): (_, &[&str]) = match takes {
        Takes::Picture => ("image", &["image"]),
        Takes::Sound => ("audio", &["audio", "audio_file"]),
        Takes::Video => ("video", &["file", "video"]),
        _ => return None,
    };
    let loads = class.contains("load") && class.contains(word) || class == "imagereceiver";
    let mut values = node.values().filter(|(_, v)| v.is_string());
    values
        .find(|(name, _)| loads && inputs.contains(name))
        .map(|(name, _)| name)
}

/// The frame rate that a graph makes its videos with.
fn fps_in(graph: &Graph) -> Option<f64> {
    let nodes = graph.nodes();
    let names = ["fps", "frame_rate", "framerate"];
    let values = nodes
        .iter()
        .flat_map(|n| names.iter().filter_map(|name| n.input(name)));
    for value in values {
        let number = match source(value) {
            None => value.as_f64(),
            Some(from) => graph
                .node(from)
                .and_then(|n| n.values().find_map(|(_, v)| v.as_f64())),
        };
        if number.is_some_and(|n| n > 0.0) {
            return number;
        }
    }
    None
}

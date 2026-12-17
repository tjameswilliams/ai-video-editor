//! Looking at the picture, and exporting it.

use std::path::PathBuf;

use ave_ai::{Cancel, Output, Picture};
use ave_core::model::{Clip, Overlay, Timeline, Track, TrackKind};
use ave_export::{Still, stills};
use ave_store::{BrandFile, MediaDetails, MediaItem, MediaKind, MediaSize, Origin};
use image::codecs::jpeg::JpegEncoder;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::describe::num;
use crate::input::{list, number, object, parse, text};
use crate::{Def, ExportWish, Group, Toolbox, find_media};

type Done = Result<Output, String>;

/// The longest side of a picture for a model. More costs more and tells little.
const LONGEST: u32 = 960;
const MOST: usize = 6;
const QUALITY: u8 = 82;

pub const TOOLS: &[Def] = &[
    Def {
        name: "look_at",
        group: Group::Looking,
        about: "Shows you the video as it is at certain times on the timeline, with all graphics and effects. Use it to see what is in a clip, and to check your work.",
        input: || {
            object(&[(
                "times*",
                list("Up to 6 times", number("Seconds on the timeline")),
            )])
        },
        run: look_at,
        label: "Look at the video",
    },
    Def {
        name: "look_at_media",
        group: Group::Looking,
        about: "Shows you a picture or video file from the project's media, also when it is not on the timeline, or a file of a style guide.",
        input: || {
            object(&[
                ("media*", text("The id or name of a file")),
                (
                    "times",
                    list(
                        "For videos, up to 6 times. Usually three spread over the file",
                        number("Seconds from the start of the file"),
                    ),
                ),
            ])
        },
        run: look_at_media,
        label: "Look at a file",
    },
    Def {
        name: "export_video",
        group: Group::Export,
        about: "Starts making a video file of the whole timeline. People see how far it is. Only use this when they ask for it.",
        input: || {
            object(&[
                (
                    "name",
                    text("The name of the file. Usually that of the project"),
                ),
                (
                    "height",
                    number("Its height in pixels, such as 1080. Usually that of the project"),
                ),
            ])
        },
        run: export_video,
        label: "Export the video",
    },
];

#[derive(Deserialize)]
struct LookAt {
    times: Vec<f64>,
}

fn look_at(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let LookAt { mut times } = parse(input)?;
    let timeline = tools.timeline()?;
    let end = timeline.duration();
    if end <= 0.0 {
        return Err("There is nothing on the timeline yet".into());
    }
    times.truncate(MOST);
    if let Some(after) = times.iter().find(|t| **t < 0.0 || **t > end) {
        let (after, end) = (num(*after), num(end));
        return Err(format!("{after} is outside the video, which ends at {end}"));
    }
    // At the very end there is no frame any more.
    let last = end - 0.5 / timeline.frame_rate;
    let shown: Vec<f64> = times.iter().map(|t| t.min(last)).collect();
    let pictures = pictures(&timeline, tools.media_folder()?, &shown)?;
    let times: Vec<String> = times.iter().map(|t| num(*t)).collect();
    Ok(Output {
        text: format!("The video at {}, in this order.", times.join(", ")),
        pictures,
    })
}

#[derive(Deserialize)]
struct LookAtMedia {
    media: String,
    #[serde(default)]
    times: Vec<f64>,
}

fn look_at_media(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let LookAtMedia { media, mut times } = parse(input)?;
    let all = tools.media()?;
    let item = match find_media(&all, &media) {
        Ok(item) => item.clone(),
        Err(e) => tools.brand_file(&media).map(as_item).map_err(|_| e)?,
    };
    let timeline = alone(&item)?;
    let end = timeline.duration();
    if item.kind == MediaKind::Image {
        times = vec![0.0];
    } else if times.is_empty() {
        times = [0.15, 0.5, 0.85].map(|part| part * end).to_vec();
    }
    times.truncate(MOST);
    let last = end - 0.5 / timeline.frame_rate;
    let shown: Vec<f64> = times.iter().map(|t| t.clamp(0.0, last)).collect();
    let pictures = pictures(&timeline, tools.media_folder()?, &shown)?;
    let name = &item.details.name;
    let text = if item.kind == MediaKind::Image {
        format!("This is {name:?}.")
    } else {
        let times: Vec<String> = shown.iter().map(|t| num(*t)).collect();
        let times = times.join(", ");
        format!("{name:?} at {times} seconds from its start, in this order.")
    };
    Ok(Output { text, pictures })
}

/// A picture of a style guide as if it were in the media.
fn as_item(file: BrandFile) -> MediaItem {
    let (width, height) = file.size.unzip();
    MediaItem {
        id: file.id,
        kind: MediaKind::Image,
        file: file.file,
        details: MediaDetails {
            name: file.name,
            ..MediaDetails::default()
        },
        size: MediaSize {
            width,
            height,
            ..MediaSize::default()
        },
        bytes: 0,
        origin: Origin::default(),
        on_timeline: false,
        created_at: 0,
    }
}

/// A timeline with only this file, as large as the file.
fn alone(item: &MediaItem) -> Result<Timeline, String> {
    let (Some(width), Some(height)) = (item.size.width, item.size.height) else {
        return Err("This file has no picture".into());
    };
    let track = if item.kind == MediaKind::Image {
        let settings = json!({"src": item.file, "objectFit": "contain"});
        let image = Overlay {
            id: "image".into(),
            component: "image.basic".into(),
            properties: settings.as_object().cloned().unwrap_or_default(),
            end: 1.0,
            ..Overlay::default()
        };
        Track {
            kind: TrackKind::Graphics,
            overlays: vec![image],
            ..Track::default()
        }
    } else {
        let seconds = item.size.duration.unwrap_or(0.0);
        return Ok(film(&item.file, width, height, seconds));
    };
    Ok(Timeline {
        width,
        height,
        tracks: vec![track],
        ..Timeline::default()
    })
}

/// A timeline with only this video, as large as the video.
pub(crate) fn film(file: &str, width: u32, height: u32, seconds: f64) -> Timeline {
    let clip = Clip {
        id: "clip".into(),
        file: file.into(),
        media_duration: seconds,
        trim_end: seconds,
        ..Clip::default()
    };
    let track = Track {
        clips: vec![clip],
        ..Track::default()
    };
    Timeline {
        width,
        height,
        tracks: vec![track],
        ..Timeline::default()
    }
}

pub(crate) fn pictures(
    timeline: &Timeline,
    folder: PathBuf,
    times: &[f64],
) -> Result<Vec<Picture>, String> {
    let locate = move |file: &str| folder.join(file);
    let stills = stills(timeline, locate, times, LONGEST).map_err(|e| e.to_string())?;
    stills.iter().map(as_jpeg).collect()
}

fn as_jpeg(still: &Still) -> Result<Picture, String> {
    let mut jpeg = Vec::new();
    let color = image::ExtendedColorType::Rgb8;
    JpegEncoder::new_with_quality(&mut jpeg, QUALITY)
        .encode(&still.pixels, still.width, still.height, color)
        .map_err(|e| e.to_string())?;
    Ok(jpeg.into())
}

#[derive(Deserialize)]
struct ExportVideo {
    name: Option<String>,
    height: Option<f64>,
}

fn export_video(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let ExportVideo { name, height } = parse(input)?;
    let file = tools.host.export(
        &tools.project,
        ExportWish {
            name: name.filter(|name| !name.trim().is_empty()),
            height: height.map(|h| h.max(0.0) as u32),
        },
    )?;
    Ok(format!(
        "The export has started. It goes on by itself, and the file will be {}.",
        file.display()
    )
    .into())
}

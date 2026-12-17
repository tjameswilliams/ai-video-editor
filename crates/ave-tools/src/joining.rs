//! Work on clips that needs new files: joining several into one, and smaller
//! copies of large videos. Also sound that gets a clip of its own.

use std::path::Path;

use ave_ai::{Cancel, Output};
use ave_core::model::{Clip, Id, Timeline};
use ave_core::transcript::as_transcript;
use ave_export::{ExportOptions, Part, export, save_part};
use ave_media::Quality;
use ave_store::{MediaItem, MediaKind, Origin};
use serde::Deserialize;
use serde_json::Value;
use tempfile::TempDir;

use crate::describe::{media_line, num, short};
use crate::generate::frame_of;
use crate::input::{list, number, object, parse, switch, text};
use crate::making::add;
use crate::{Def, Group, Host, Refused, Toolbox, find_clip, find_media, library};

type Done = Result<Output, String>;
/// Hears how far something is, from 0 to 1.
pub type Progress<'a> = &'a mut dyn FnMut(f64);

pub const TOOLS: &[Def] = &[
    Def {
        name: "extract_audio",
        group: Group::Editing,
        about: "Gives the sound of a video clip a clip of its own on an audio track, so that it can be cut, moved or made louder by itself. It is locked to the video clip at first, so it follows every edit to it. With `back` it goes back into the video clip.",
        input: || {
            object(&[
                ("clip*", text("The id of a video clip")),
                (
                    "back",
                    switch("Undoes it: the video clip is heard again, and the sound clip goes"),
                ),
            ])
        },
        run: extract_audio,
        label: "Extract the sound",
    },
    Def {
        name: "set_clip_lock",
        group: Group::Editing,
        about: "Locks sound that was extracted to its video clip, so that it follows every edit to it, or unlocks it, to move or cut it by itself.",
        input: || {
            object(&[
                ("clip*", text("The id of the clip with the sound")),
                ("locked*", switch("Whether it follows the video clip")),
            ])
        },
        run: set_clip_lock,
        label: "Lock the sound",
    },
    Def {
        name: "join_clips",
        group: Group::Editing,
        about: "Makes one clip out of several that follow each other on a video track. Gaps between them close. Parts of the same shot become one again at once. Anything else is drawn into a new file with its transitions, zooms and speed, which takes a while.",
        input: || object(&[("clips*", list("Two or more", text("The id of a clip")))]),
        run: join_clips,
        label: "Join clips",
    },
    Def {
        name: "shrink_video",
        group: Group::Editing,
        about: "Makes a smaller copy of a video file that has more pixels than the project needs, and uses it wherever the file is on the timeline. The original stays in the media. Takes a while.",
        input: || {
            object(&[
                ("media*", text("The id or name of a video file")),
                (
                    "height",
                    number(
                        "The height to fit in, in pixels, such as 1080. Usually that of the project",
                    ),
                ),
            ])
        },
        run: shrink_video,
        label: "Shrink a video",
    },
];

fn media_of(host: &dyn Host, project: &str) -> Result<(Timeline, Vec<MediaItem>), String> {
    let project = project.to_string();
    library(host, move |l| {
        Ok((l.open_project(&project)?.timeline, l.media(&project)?))
    })
}

/// Removes a file again that was made for an edit that cannot be made.
fn take_back(host: &dyn Host, project: &str, item: &MediaItem) {
    let (project, id) = (project.to_string(), item.id.clone());
    _ = library(host, move |l| l.remove_media(&project, &id));
}

/// Makes one clip out of several, see [`Timeline::joined`]. Returns its id.
pub fn join(
    host: &dyn Host,
    project: &str,
    clips: &[Id],
    cancel: &Cancel,
    progress: Progress,
) -> Result<Id, String> {
    let (timeline, media) = media_of(host, project)?;
    let of_clip = |clip: &Clip| media.iter().find(|m| m.file == clip.file);
    let shape = |clip: &Clip| {
        let size = of_clip(clip).and_then(|m| m.size.width.zip(m.size.height));
        size.unwrap_or((timeline.width, timeline.height))
    };
    let joined = timeline.joined(clips, shape);
    let joined = joined.map_err(|e| e.to_string())?;
    let id = joined.clip.id.clone();
    let Some(film) = joined.film.clone() else {
        host.edit(
            project,
            Box::new(move |t| Ok(t.join(&joined, None).map(drop)?)),
        )?;
        return Ok(id);
    };

    let folder = library(host, |l| Ok(l.file_path("")))?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let to = temporary.path().join("joined.mp4");
    let options = ExportOptions {
        quality: Quality::High,
        ..ExportOptions::default()
    };
    let go_on = |done: u64, of: u64| {
        progress(done as f64 / of.max(1) as f64);
        !cancel.is_cancelled()
    };
    let drawn = export(&film, move |f| folder.join(f), &to, &options, go_on);
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    drawn.map_err(|e| e.to_string())?;

    let mut parts = film.tracks[0].clips.clone();
    parts.sort_by(|a, b| a.start.total_cmp(&b.start));
    let first = parts.first().and_then(of_clip);
    let first = first.map_or("clip", |m| m.details.name.as_str());
    let name = format!("{first} and {} more", parts.len() - 1);
    let mut origin = Origin {
        tool: "join_clips".into(),
        ..Origin::default()
    };
    for item in parts.iter().filter_map(of_clip) {
        if !origin.sources.contains(&item.id) {
            origin.sources.push(item.id.clone());
        }
    }
    let items = add(host, project, &[to], &name, &origin, None)?;
    let item = items[0].clone();
    // What is said was written down already.
    let file = item.file.clone();
    library(host, move |l| {
        let files = film.tracks[0].spoken_files();
        let known = l.transcripts(files.iter().copied())?;
        if !files.is_empty() && files.iter().all(|f| known.contains_key(*f)) {
            l.save_transcript(&file, &as_transcript(&film.tracks[0], &known))?;
        }
        Ok(())
    })?;
    let (file, seconds) = (item.file.clone(), item.size.duration.unwrap_or(0.0));
    let put = move |t: &mut Timeline| Ok(t.join(&joined, Some((&file, seconds))).map(drop)?);
    if let Err(e) = host.edit(project, Box::new(put)) {
        take_back(host, project, &item);
        return Err(e);
    }
    Ok(id)
}

/// The size of a smaller copy that fits in a box, which is turned if the picture
/// is upright. Nothing if the picture fits already.
pub fn smaller_size(item: &MediaItem, (wide, high): (u32, u32)) -> Option<(u32, u32)> {
    let (width, height) = item.size.width.zip(item.size.height)?;
    if item.kind != MediaKind::Video {
        return None;
    }
    let (long, short) = (wide.max(high), wide.min(high));
    let within = match width >= height {
        true => (long, short),
        false => (short, long),
    };
    let scale = |side: u32, most: u32| f64::from(most) / f64::from(side.max(1));
    let scale = scale(width, within.0).min(scale(height, within.1));
    let side = |side: u32| (f64::from(side) * scale / 2.0).round().max(1.0) as u32 * 2;
    // Two pixels less are not worth a file.
    (scale < 0.98).then(|| (side(width), side(height)))
}

/// Makes a smaller copy of a video and uses it wherever the video is on the
/// timeline. What is known about the video is kept. The original stays.
pub fn shrink(
    host: &dyn Host,
    project: &str,
    item: &MediaItem,
    size: (u32, u32),
    cancel: &Cancel,
    progress: Progress,
) -> Result<MediaItem, String> {
    let folder = library(host, |l| Ok(l.file_path("")))?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let to = temporary.path().join("smaller.mp4");
    let part = Part {
        span: 0.0..item.size.duration.unwrap_or(0.0),
        within: Some(size),
        sound: true,
    };
    let go_on = |done| {
        progress(done);
        !cancel.is_cancelled()
    };
    let saved = save_part(&folder.join(&item.file), &part, &to, go_on);
    if cancel.is_cancelled() {
        return Err("Stopped".into());
    }
    saved.map_err(|e| e.to_string())?;
    let origin = Origin {
        tool: "shrink_video".into(),
        sources: vec![item.id.clone()],
        ..Origin::default()
    };
    let name = format!("{} ({}p)", item.details.name, size.0.min(size.1));
    let items = add(host, project, &[to], &name, &origin, None)?;
    let copy = items[0].clone();
    let (old, new) = (item.file.clone(), copy.file.clone());
    let (id, owner) = (copy.id.clone(), project.to_string());
    let mut details = item.details.clone();
    details.name.clone_from(&copy.details.name);
    let copy = library(host, move |l| {
        if let Some(transcript) = l.transcript(&old)? {
            l.save_transcript(&new, &transcript)?;
        }
        if let Some(scenes) = l.scenes([old.as_str()])?.remove(&old) {
            l.save_scenes(&new, &scenes)?;
        }
        l.update_media(&owner, &id, &details)?;
        l.media_item(&owner, &id)
    })?;
    let (old, new) = (item.file.clone(), copy.file.clone());
    let seconds = copy.size.duration.unwrap_or(0.0);
    let put = move |t: &mut Timeline| {
        t.use_copy(&old, &new, seconds);
        Ok(())
    };
    if let Err(e) = host.edit(project, Box::new(put)) {
        take_back(host, project, &copy);
        return Err(e);
    }
    Ok(copy)
}

/// Saves everything that is seen at a time as a picture in the media.
pub fn save_moment(host: &dyn Host, project: &str, at: f64) -> Result<MediaItem, String> {
    let (timeline, _) = media_of(host, project)?;
    let folder = library(host, |l| Ok(l.file_path("")))?;
    let temporary = TempDir::new().map_err(|e| e.to_string())?;
    let new = temporary.path().join("frame.png");
    draw_moment(&timeline, &folder, at, &new)?;
    let origin = Origin {
        tool: "save_frame".into(),
        ..Origin::default()
    };
    let name = format!("Frame at {}", num(at));
    let items = add(host, project, &[new], &name, &origin, None)?;
    Ok(items[0].clone())
}

/// Writes everything that is seen at a time as a picture.
pub fn draw_moment(timeline: &Timeline, folder: &Path, at: f64, to: &Path) -> Result<(), String> {
    let still = frame_of(timeline, folder.to_path_buf(), at)?;
    still.save(to).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct Extract {
    clip: String,
    #[serde(default)]
    back: bool,
}

fn extract_audio(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Extract { clip, back } = parse(input)?;
    let media = tools.media()?;
    tools.edit(move |t| {
        let id = find_clip(t, &clip)?;
        if back {
            return Ok(t.restore_audio(&id)?);
        }
        let file = t.clip(&id).map(|c| c.file.clone()).unwrap_or_default();
        let item = media.iter().find(|m| m.file == file);
        let name = item.map_or("Sound", |m| m.details.name.as_str());
        t.extract_audio(&id, &format!("{name} (audio)"))?;
        Ok(())
    })
}

#[derive(Deserialize)]
struct Lock {
    clip: String,
    locked: bool,
}

fn set_clip_lock(tools: &mut Toolbox, input: Value, _: &Cancel) -> Done {
    let Lock { clip, locked } = parse(input)?;
    tools.edit(move |t| {
        let id = find_clip(t, &clip)?;
        Ok(t.set_clip_lock(&id, locked)?)
    })
}

#[derive(Deserialize)]
struct JoinClips {
    clips: Vec<String>,
}

fn join_clips(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let JoinClips { clips } = parse(input)?;
    let timeline = tools.timeline()?;
    let ids: Result<Vec<Id>, Refused> = clips.iter().map(|c| find_clip(&timeline, c)).collect();
    let ids = ids.map_err(|e| e.0)?;
    let id = join(&*tools.host, &tools.project, &ids, cancel, &mut |_| {})?;
    let now = tools.timeline()?;
    let (start, end) = now.span_of(&id).unwrap_or_default();
    let (id, start, end) = (short(&id), num(start), num(end));
    Ok(format!("Clip {id} has all of them now, from {start} to {end}.").into())
}

#[derive(Deserialize)]
struct ShrinkVideo {
    media: String,
    height: Option<f64>,
}

fn shrink_video(tools: &mut Toolbox, input: Value, cancel: &Cancel) -> Done {
    let ShrinkVideo { media, height } = parse(input)?;
    let (timeline, all) = (tools.timeline()?, tools.media()?);
    let item = find_media(&all, &media)?;
    if item.kind != MediaKind::Video {
        return Err("Only videos can be made smaller".into());
    }
    let within = match height {
        Some(height) if height >= 16.0 => {
            let height = height.round() as u32;
            (height * 16 / 9, height)
        }
        Some(_) => return Err("`height` has to be at least 16".into()),
        None => (timeline.width, timeline.height),
    };
    let size = smaller_size(item, within).ok_or("The video is not larger than that")?;
    let copy = shrink(
        &*tools.host,
        &tools.project,
        item,
        size,
        cancel,
        &mut |_| {},
    )?;
    Ok(format!("The timeline uses this now:\n{}", media_line(&copy)).into())
}

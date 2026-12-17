//! What new media is made from: files, or the part that a clip plays.

use std::ops::Range;
use std::path::{Path, PathBuf};

use ave_ai::Cancel;
use ave_connect::Takes;
use ave_core::edit::Edge;
use ave_core::model::{Clip, Id, Timeline};
use ave_export::{Part, save_frame, save_part};
use ave_media::save_sound;
use ave_store::{MediaItem, MediaKind};

use crate::describe::num;
use crate::{find_clip, find_media};

/// A file of the project, or a part of one.
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    pub item: MediaItem,
    pub taken: Taken,
    /// The clip that was asked for.
    pub clip: Option<Id>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Taken {
    Whole,
    /// A frame. In seconds from the start of the file, like the rest.
    Moment(f64),
    Span(Range<f64>),
}

impl Source {
    /// Finds what people or models mean: the id or name of a file or clip, with
    /// `@3.5` for a moment or `@2-5` for a part. With clips, times are on the
    /// timeline. Where a picture is wanted from a video, `edge` is the frame to
    /// take if no moment is given.
    pub fn find(
        given: &str,
        takes: Takes,
        edge: Edge,
        media: &[MediaItem],
        timeline: &Timeline,
    ) -> Result<Self, String> {
        let given = given.trim();
        // Names may have an @ in them.
        let found = find(given, media, timeline).map(|found| (found, None));
        let ((item, clip), time) = found.or_else(|e| {
            let (name, time) = given.rsplit_once('@').ok_or(e.clone())?;
            let time = read_time(time).ok_or(e)?;
            Ok::<_, String>((find(name, media, timeline)?, Some(time)))
        })?;
        let name = &item.details.name;
        let end = item.size.duration.unwrap_or(0.0);
        if let Some(clip) = clip {
            let taken = in_clip(clip, time, takes, edge, timeline.frame_rate)?;
            return Self {
                item: item.clone(),
                taken,
                clip: Some(clip.id.clone()),
            }
            .checked(takes);
        }
        let taken = match (item.kind, takes, time) {
            (MediaKind::Image, ..) => Taken::Whole,
            (_, Takes::Picture, None) => Taken::Moment(match edge {
                Edge::Start => 0.0,
                Edge::End => end,
            }),
            (_, Takes::Picture, Some((at, _))) => Taken::Moment(at),
            (_, _, None) => Taken::Whole,
            (_, _, Some((from, Some(to)))) if from < to => Taken::Span(from..to.min(end)),
            _ => return Err(format!("Give a part of {name:?}, such as {name}@0-2")),
        };
        let first = match &taken {
            Taken::Whole => 0.0,
            Taken::Moment(at) => *at,
            Taken::Span(span) => span.start,
        };
        if first > end {
            return Err(format!("{name:?} is only {} seconds long", num(end)));
        }
        let source = Self {
            item: item.clone(),
            taken,
            clip: None,
        };
        source.checked(takes)
    }

    fn checked(self, takes: Takes) -> Result<Self, String> {
        let fits = match takes {
            Takes::Picture => self.item.kind != MediaKind::Audio,
            Takes::Sound => self.item.kind != MediaKind::Image,
            _ => self.item.kind == MediaKind::Video,
        };
        if fits {
            return Ok(self);
        }
        let kind = match self.item.kind {
            MediaKind::Image => "picture",
            MediaKind::Audio => "sound",
            MediaKind::Video => "video",
        };
        let name = &self.item.details.name;
        Err(format!("{name:?} is a {kind}, not a {}", takes.name()))
    }

    /// Written down so that it can be found again, also in a copy of the
    /// project and after the clip changed.
    pub fn written(&self) -> String {
        let file = &self.item.file;
        match &self.taken {
            Taken::Whole => file.clone(),
            Taken::Moment(at) => format!("{file}@{}", num(*at)),
            Taken::Span(span) => format!("{file}@{}-{}", num(span.start), num(span.end)),
        }
    }

    fn span(&self) -> Range<f64> {
        match &self.taken {
            Taken::Span(span) => span.clone(),
            _ => 0.0..self.item.size.duration.unwrap_or(0.0),
        }
    }

    pub fn seconds(&self) -> f64 {
        let span = self.span();
        span.end - span.start
    }

    /// A file with just this. New ones go in `folder`, and videos can be made
    /// to fit `within` a size.
    pub fn file(
        &self,
        takes: Takes,
        media: &Path,
        within: Option<(u32, u32)>,
        folder: &Path,
        cancel: &Cancel,
    ) -> Result<PathBuf, String> {
        let file = media.join(&self.item.file);
        let count = std::fs::read_dir(folder).map_or(0, Iterator::count);
        let new = |extension: &str| folder.join(format!("part-{}.{extension}", count + 1));
        match (takes, &self.taken) {
            (Takes::Picture, Taken::Moment(at)) => {
                let new = new("png");
                save_frame(&file, *at, &new).map_err(|e| e.to_string())?;
                Ok(new)
            }
            (Takes::Sound, _) if self.item.kind == MediaKind::Video => {
                let new = new("wav");
                save_sound(&file, self.span(), &new).map_err(|e| e.to_string())?;
                Ok(new)
            }
            (Takes::Sound, Taken::Span(span)) => {
                let new = new("wav");
                save_sound(&file, span.clone(), &new).map_err(|e| e.to_string())?;
                Ok(new)
            }
            (Takes::Video, taken) if within.is_some() || *taken != Taken::Whole => {
                let part = Part {
                    span: self.span(),
                    within,
                    sound: true,
                };
                let new = new("mp4");
                save_part(&file, &part, &new, |_| !cancel.is_cancelled())
                    .map_err(|e| e.to_string())?;
                Ok(new)
            }
            _ => Ok(file),
        }
    }
}

type Found<'a> = (&'a MediaItem, Option<&'a Clip>);

fn find<'a>(
    given: &str,
    media: &'a [MediaItem],
    timeline: &'a Timeline,
) -> Result<Found<'a>, String> {
    if let Some(item) = media.iter().find(|m| m.file == given) {
        return Ok((item, None));
    }
    let no_file = match find_media(media, given) {
        Ok(item) => return Ok((item, None)),
        Err(e) => e,
    };
    let Ok(clip) = find_clip(timeline, given) else {
        return Err(match no_file.starts_with("More") {
            true => no_file,
            false => format!("There is no file or clip {given}"),
        });
    };
    let clip = timeline.clip(&clip).expect("just found");
    let item = media.iter().find(|m| m.file == clip.file);
    let item = item.ok_or("The file of this clip is no longer in the project")?;
    Ok((item, Some(clip)))
}

/// Reads `3.5` or `2-5`.
fn read_time(text: &str) -> Option<(f64, Option<f64>)> {
    let read = |text: &str| text.trim().parse().ok().filter(|t: &f64| *t >= 0.0);
    match text.split_once('-') {
        Some((from, to)) => Some((read(from)?, Some(read(to)?))),
        None => Some((read(text)?, None)),
    }
}

/// The part of the file that a clip plays at this time on the timeline.
fn in_clip(
    clip: &Clip,
    time: Option<(f64, Option<f64>)>,
    takes: Takes,
    edge: Edge,
    frame_rate: f64,
) -> Result<Taken, String> {
    if let Some((from, to)) = time {
        let is_inside = |t: f64| t >= clip.start - 1e-3 && t <= clip.end() + 1e-3;
        if !is_inside(from) || !to.is_none_or(is_inside) {
            let (start, end) = (num(clip.start), num(clip.end()));
            return Err(format!("This clip is from {start} to {end}"));
        }
    }
    let last = (clip.duration() - 1.0 / frame_rate).max(0.0);
    if takes == Takes::Picture {
        let local = match (time, edge) {
            (Some((at, _)), _) => (at - clip.start).clamp(0.0, last),
            (None, Edge::Start) => 0.0,
            (None, Edge::End) => last,
        };
        return Ok(Taken::Moment(clip.frame_time(local, frame_rate)));
    }
    let Some((from, to)) = time else {
        return Ok(Taken::Span(clip.trim_start..clip.trim_end));
    };
    let to = to.unwrap_or(clip.end());
    let (a, b) = (
        clip.local_to_source(from - clip.start),
        clip.local_to_source(to - clip.start),
    );
    match a == b {
        true => Err("There is nothing between these times".into()),
        false => Ok(Taken::Span(a.min(b)..a.max(b))),
    }
}

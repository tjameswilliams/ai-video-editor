//! Decodes each clip ahead of when its pictures are needed.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, sync_channel};
use std::thread::Scope;

use ave_core::model::{Clip, Id};
use ave_core::plan::{FramePlan, Layer, Picture, PreparedTimeline};
use ave_media::{FrameReader, MediaError, VideoFrame};

use ave_core::time::FrameRate;

/// Frames decoded ahead per clip.
const AHEAD: usize = 8;
/// How many frames before a clip starts its file is opened.
const OPEN_EARLY: u64 = 20;

type Decoded = (u64, Result<Arc<VideoFrame>, MediaError>);

struct OpenClip {
    /// The first frame after its last one.
    end: u64,
    frames: Receiver<Decoded>,
}

/// Every clip's pictures, each clip decoding on a thread of its own from
/// shortly before it appears until it ends.
pub struct ClipFrames<'scope, 'env, L> {
    scope: &'scope Scope<'scope, 'env>,
    locate: &'env L,
    rate: FrameRate,
    frame_rate: f64,
    /// Clips not opened yet, the next one last.
    waiting: Vec<(std::ops::Range<u64>, &'env Clip)>,
    open: HashMap<&'env Id, OpenClip>,
}

impl<'scope, 'env, L: Fn(&str) -> PathBuf + Sync> ClipFrames<'scope, 'env, L> {
    pub fn new(
        scope: &'scope Scope<'scope, 'env>,
        timeline: &'env PreparedTimeline<'env>,
        frame_rate: f64,
        locate: &'env L,
        total: u64,
        rate: FrameRate,
    ) -> Self {
        let per_second = 1.0 / rate.time_of(1);
        let mut waiting: Vec<_> = timeline
            .reels()
            .map(|clip| {
                // One extra on each side in case of rounding.
                let first = (clip.start * per_second).floor().max(1.0) as u64 - 1;
                let end = (clip.end() * per_second).ceil() as u64 + 1;
                (first..end.min(total), clip)
            })
            .collect();
        waiting.sort_by_key(|(range, _)| std::cmp::Reverse(range.start));
        Self {
            scope,
            locate,
            rate,
            frame_rate,
            waiting,
            open: HashMap::new(),
        }
    }

    /// The decoded frames for one plan, by clip. Frames must be asked for in order.
    pub fn take(
        &mut self,
        frame: u64,
        plan: &FramePlan<'env>,
    ) -> Result<HashMap<Id, Arc<VideoFrame>>, MediaError> {
        while self
            .waiting
            .last()
            .is_some_and(|(r, _)| r.start <= frame + OPEN_EARLY)
        {
            let (range, clip) = self.waiting.pop().expect("just checked");
            self.start(range, clip);
        }
        self.open.retain(|_, clip| clip.end > frame);
        let mut found = HashMap::new();
        let mut fetch = |picture: &Picture| -> Result<(), MediaError> {
            let Some(clip) = self.open.get(&picture.reel().id) else {
                return Ok(());
            };
            for (n, result) in &clip.frames {
                if n == frame {
                    found.insert(picture.reel().id.clone(), result?);
                    break;
                }
                result?;
            }
            Ok(())
        };
        for layer in &plan.layers {
            match layer {
                Layer::Picture(picture) => fetch(picture)?,
                Layer::Transition { from, to, .. } => {
                    fetch(from)?;
                    fetch(to)?;
                }
                Layer::Graphic(_) => {}
            }
        }
        Ok(found)
    }

    fn start(&mut self, range: std::ops::Range<u64>, clip: &'env Clip) {
        let (send, receive) = sync_channel::<Decoded>(AHEAD);
        let end = range.end;
        let path = (self.locate)(&clip.file);
        let (rate, frame_rate) = (self.rate, self.frame_rate);
        self.scope.spawn(move || {
            let mut reader = match FrameReader::open(&path) {
                Ok(reader) => reader,
                Err(e) => {
                    let _ = send.send((range.start, Err(e)));
                    return;
                }
            };
            if !clip.reverse {
                // Only playing backwards returns to earlier frames.
                reader.limit_cache(0);
            }
            for frame in range {
                let local = (rate.time_of(frame) - clip.start).max(0.0);
                let result = reader.frame_at(clip.frame_time(local, frame_rate));
                let failed = result.is_err();
                if send.send((frame, result)).is_err() || failed {
                    return;
                }
            }
        });
        let frames = receive;
        self.open.insert(&clip.id, OpenClip { end, frames });
    }
}

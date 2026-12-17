//! Decodes the clips on screen, each on a thread of its own.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread;

use ave_core::model::{Clip, Id};
use ave_core::plan::{FramePlan, Picture};
use ave_media::{FrameReader, MediaError, VideoFrame};

/// Files kept open after their clip was last on screen, so that going back and
/// forth over a cut stays quick.
const KEEP_OPEN: usize = 4;

/// Decoded pictures kept per clip to step backwards without decoding again.
const STEP_BACK_BYTES: usize = 256 << 20;

pub type Locate = Arc<dyn Fn(&str) -> PathBuf + Send + Sync>;

pub struct Decoders {
    locate: Locate,
    open: HashMap<Id, Decoder>,
    /// Goes up when everything asked for so far stops mattering.
    round: Arc<AtomicU64>,
    uses: u64,
}

struct Decoder {
    file: String,
    requests: Sender<Request>,
    answers: Receiver<Answer>,
    /// Frames asked for in this round and not answered yet.
    waiting: BTreeSet<u64>,
    last_used: u64,
}

struct Request {
    round: u64,
    frame: u64,
    time: f64,
    cache_bytes: usize,
}

struct Answer {
    round: u64,
    frame: u64,
    picture: Result<Arc<VideoFrame>, MediaError>,
}

impl Decoders {
    pub fn new(locate: Locate) -> Self {
        Self {
            locate,
            open: HashMap::new(),
            round: Arc::default(),
            uses: 0,
        }
    }

    /// Forgets everything asked for. Do this before jumping or going back.
    pub fn restart(&mut self) {
        self.round.fetch_add(1, Ordering::Relaxed);
        for decoder in self.open.values_mut() {
            decoder.waiting.clear();
        }
    }

    /// Starts decoding what a frame needs, unless that was asked for already.
    /// Asking in order between restarts is fastest.
    pub fn ask(&mut self, frame: u64, plan: &FramePlan, forwards: bool) {
        for picture in pictures(plan) {
            self.ask_one(frame, picture, forwards);
        }
    }

    /// Opens the files of clips that are about to appear, and decodes their
    /// first frame. Clips already open are left alone: they still have the
    /// frames before this one to do.
    pub fn open_early(&mut self, frame: u64, plan: &FramePlan) {
        for picture in pictures(plan) {
            if !self.open.contains_key(&picture.reel().id) {
                self.ask_one(frame, picture, true);
            }
        }
    }

    fn ask_one(&mut self, frame: u64, picture: &Picture, forwards: bool) {
        let clip = picture.reel();
        self.uses += 1;
        if self.open.get(&clip.id).is_some_and(|d| d.file != clip.file) {
            self.open.remove(&clip.id);
        }
        let decoder = self
            .open
            .entry(clip.id.clone())
            .or_insert_with(|| start(clip, (self.locate)(&clip.file), self.round.clone()));
        decoder.last_used = self.uses;
        if !decoder.waiting.insert(frame) {
            return;
        }
        // A decoder that has gone away shows up as a missing picture.
        let _ = decoder.requests.send(Request {
            round: self.round.load(Ordering::Relaxed),
            frame,
            time: picture.source_time,
            cache_bytes: if forwards && !clip.reverse {
                0
            } else {
                STEP_BACK_BYTES
            },
        });
    }

    /// Waits for the pictures of a frame that was asked for. The second part
    /// says what went wrong with the pictures that are missing.
    pub fn take(
        &mut self,
        frame: u64,
        plan: &FramePlan,
    ) -> (HashMap<Id, Arc<VideoFrame>>, BTreeSet<String>) {
        let round = self.round.load(Ordering::Relaxed);
        let mut found = HashMap::new();
        let mut problems = BTreeSet::new();
        for picture in pictures(plan) {
            // Waiting for something never asked for would take forever.
            self.ask_one(frame, picture, true);
            let id = &picture.reel().id;
            let decoder = self.open.get_mut(id).expect("just asked");
            let answer = loop {
                let Ok(answer) = decoder.answers.recv() else {
                    break None;
                };
                if answer.round != round {
                    continue;
                }
                decoder.waiting.remove(&answer.frame);
                if answer.frame == frame {
                    break Some(answer.picture);
                }
            };
            match answer {
                Some(Ok(picture)) => {
                    found.insert(id.clone(), picture);
                }
                Some(Err(e)) => {
                    problems.insert(e.to_string());
                }
                None => {
                    problems.insert("A video decoder stopped unexpectedly".into());
                }
            }
        }
        (found, problems)
    }

    /// Closes the files that have not been needed for longest, but none that
    /// belong to `needed` clips.
    pub fn close_unused(&mut self, needed: &HashSet<Id>) {
        let unused = self.open.iter().filter(|(id, _)| !needed.contains(*id));
        let mut unused: Vec<_> = unused.map(|(id, d)| (d.last_used, id.clone())).collect();
        unused.sort_unstable();
        unused.truncate(unused.len().saturating_sub(KEEP_OPEN));
        for (_, id) in unused {
            self.open.remove(&id);
        }
    }
}

/// The clips a frame draws from.
pub fn clips(plan: &FramePlan) -> impl Iterator<Item = Id> {
    pictures(plan).map(|p| p.reel().id.clone())
}

fn pictures<'a, 'b>(plan: &'b FramePlan<'a>) -> impl Iterator<Item = &'b Picture<'a>> {
    plan.layers.iter().flat_map(|layer| layer.pictures())
}

fn start(clip: &Clip, path: PathBuf, current: Arc<AtomicU64>) -> Decoder {
    let (requests, incoming) = channel::<Request>();
    let (outgoing, answers) = channel();
    let work = move || {
        let mut reader = None;
        for request in incoming {
            if request.round != current.load(Ordering::Relaxed) {
                continue;
            }
            let picture = (|| {
                let reader = match &mut reader {
                    Some(reader) => reader,
                    empty => empty.insert(FrameReader::open(&path)?),
                };
                reader.limit_cache(request.cache_bytes);
                reader.frame_at(request.time)
            })();
            let answer = Answer {
                round: request.round,
                frame: request.frame,
                picture,
            };
            if outgoing.send(answer).is_err() {
                return;
            }
        }
    };
    thread::Builder::new()
        .name("decode".into())
        .spawn(work)
        .expect("starting a thread");
    Decoder {
        file: clip.file.clone(),
        requests,
        answers,
        waiting: BTreeSet::new(),
        last_used: 0,
    }
}

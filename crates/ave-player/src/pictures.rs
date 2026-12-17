//! Draws the frames to show: the one under the playhead, or those coming up.

use std::collections::HashMap;
use std::sync::Arc;

use ave_core::model::{Id, Timeline};
use ave_core::plan::PreparedTimeline;
use ave_core::time::FrameRate;
use ave_render::{Pictures, Renderer};

use crate::decoders::{Decoders, clips};
use crate::{QUEUE, Shared};

/// Frames being decoded ahead of the one being drawn.
const AHEAD: u64 = 8;
/// How many frames before a clip appears its file is opened.
const OPEN_EARLY: u64 = 30;

pub struct Job {
    pub run: u64,
    pub timeline: Arc<Timeline>,
    pub start: f64,
    pub playing: bool,
    pub size: (u32, u32),
}

/// Runs until the player closes.
pub fn run(shared: &Shared) {
    let mut renderer: Option<Renderer> = None;
    let mut decoders = Decoders::new(shared.locate.clone());
    let mut done = None;
    while let Some(job) = shared.next_picture_job(done) {
        done = Some((job.run, job.size));
        let ready = match &mut renderer {
            Some(renderer) => renderer.resize(job.size.0, job.size.1),
            empty => Renderer::new(job.size.0, job.size.1).map(|mut r| {
                r.use_pictures(Pictures::new(shared.locate.clone()));
                *empty = Some(r);
            }),
        };
        if let Err(e) = ready {
            shared.report(e.to_string());
            continue;
        }
        let renderer = renderer.as_mut().expect("just made");
        decoders.restart();
        if job.playing {
            play(shared, &job, renderer, &mut decoders);
            done = Some((job.run, renderer.size()));
        } else {
            show(shared, &job, renderer, &mut decoders);
        }
    }
}

/// Draws the frame under a playhead that stands still.
fn show(shared: &Shared, job: &Job, renderer: &mut Renderer, decoders: &mut Decoders) {
    let rate = FrameRate::new(job.timeline.frame_rate);
    let total = rate.frames_in(job.timeline.duration());
    // The end of the timeline shows the last frame, not an empty one.
    let frame = rate.frame_at(job.start).min(total.saturating_sub(1));
    let plan = PreparedTimeline::new(&job.timeline).frame_at(rate.time_of(frame));
    decoders.ask(frame, &plan, false);
    let (found, problems) = decoders.take(frame, &plan);
    decoders.close_unused(&clips(&plan).collect());
    match renderer.draw_to_screen(&plan, &|p| found.get(&p.reel().id).cloned()) {
        Ok(picture) => shared.show(job.run, picture, problems),
        Err(e) => shared.report(e.to_string()),
    }
}

/// Keeps a few finished frames ahead of the clock until something changes.
fn play(shared: &Shared, job: &Job, renderer: &mut Renderer, decoders: &mut Decoders) {
    let rate = FrameRate::new(job.timeline.frame_rate);
    let total = rate.frames_in(job.timeline.duration());
    let prepared = PreparedTimeline::new(&job.timeline);
    let plan_of = |frame| prepared.frame_at(rate.time_of(frame));
    let mut frame = rate.frame_at(job.start);
    let mut opened = frame;
    // Clips from here to `opened`, and the last frame each is needed for.
    let mut needed: HashMap<Id, u64> = HashMap::new();
    let mut made = 0;
    while frame < total {
        let Some(size) = shared.wait_for_space(job.run) else {
            return;
        };
        if let Err(e) = renderer.resize(size.0, size.1) {
            shared.report(e.to_string());
            return;
        }
        // Too slow: leave out what can no longer be shown in time.
        let due = rate.frame_at(shared.position());
        if made > 0 && due > frame {
            shared.count_late(due - frame);
            frame = due.min(total - 1);
        }
        for ahead in frame..(frame + AHEAD).min(total) {
            decoders.ask(ahead, &plan_of(ahead), true);
        }
        let soon = (frame + OPEN_EARLY).min(total);
        for ahead in opened.max(frame)..soon {
            let plan = plan_of(ahead);
            decoders.open_early(ahead, &plan);
            needed.extend(clips(&plan).map(|id| (id, ahead)));
        }
        opened = soon;
        needed.retain(|_, last| *last >= frame);

        let plan = plan_of(frame);
        let (found, problems) = decoders.take(frame, &plan);
        decoders.close_unused(&needed.keys().cloned().collect());
        match renderer.draw_to_screen(&plan, &|p| found.get(&p.reel().id).cloned()) {
            Ok(picture) => shared.queue(job.run, rate.time_of(frame), picture, problems),
            Err(e) => {
                shared.report(e.to_string());
                return;
            }
        }
        made += 1;
        if made == QUEUE {
            shared.pictures_ready(job.run);
        }
        frame += 1;
    }
    shared.pictures_ready(job.run);
    shared.wait_for_end(job.run);
}

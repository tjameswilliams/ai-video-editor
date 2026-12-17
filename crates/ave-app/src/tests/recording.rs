//! Recording with a camera and a microphone that are not there.

use std::sync::atomic::Ordering;
use std::thread::sleep;
use std::time::{Duration, Instant};

use super::*;

impl Test {
    /// Draws the window until something is there.
    fn wait_until(
        &self,
        what: &str,
        cx: &mut VisualTestContext,
        mut is_there: impl FnMut(&mut VisualTestContext) -> bool,
    ) {
        let start = Instant::now();
        while !is_there(cx) {
            assert!(start.elapsed() < Duration::from_secs(20), "no {what}");
            self.draw(cx);
            sleep(Duration::from_millis(10));
        }
    }

    fn draw(&self, cx: &mut VisualTestContext) {
        cx.run_until_parked();
        cx.update(|window, cx| {
            window.refresh();
            window.draw(cx).clear(cx);
        });
        cx.run_until_parked();
    }

    /// Goes on for a while.
    fn pass(&self, seconds: f64, cx: &mut VisualTestContext) {
        let start = Instant::now();
        while start.elapsed().as_secs_f64() < seconds {
            self.draw(cx);
            sleep(Duration::from_millis(10));
        }
    }

    fn state(&self, cx: &mut VisualTestContext) -> &'static str {
        let form = self.window.read_with(cx, |w, _| w.record_form());
        form.map_or("closed", |form| form.read_with(cx, |f, _| f.state()))
    }

    fn wait_for_state(&self, state: &str, cx: &mut VisualTestContext) {
        self.wait_until(state, cx, |cx| self.state(cx) == state);
    }

    /// How many cameras and microphones are switched on.
    fn running(&self) -> usize {
        Arc::strong_count(&self.equipment.running) - 1
    }
}

#[gpui_kit::test]
fn a_recording_goes_on_the_timeline(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    cx.dispatch_action(crate::RecordVideo);
    test.wait_for_state("ready", cx);
    test.click("fill-frame", cx);
    assert_eq!(test.state(cx), "ready");
    test.click("start-recording", cx);
    test.pass(1.0, cx);
    // Escape must not throw it away, and neither may quitting.
    cx.simulate_keystrokes("escape");
    assert_eq!(test.state(cx), "recording");
    assert!(!cx.simulate_close());
    let asked = cx.pending_prompt().unwrap();
    assert_eq!(asked.0, "The recording is not on the timeline yet");
    cx.simulate_prompt_answer("Keep it");
    test.click("stop-recording", cx);
    test.wait_for_state("review", cx);
    // The camera is off while looking at it.
    test.wait_until("end", cx, |_| test.running() == 0);
    test.click("play-take", cx);
    test.pass(0.2, cx);
    cx.simulate_keystrokes("escape");
    assert_eq!(test.state(cx), "review");
    test.click("add-recording", cx);
    test.wait_for_state("closed", cx);

    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks.len(), 1);
    let track = &timeline.tracks[0];
    assert_eq!((track.name.as_str(), track.clips.len()), ("Recording", 1));
    let clip = &track.clips[0];
    assert!((1.0..2.5).contains(&clip.duration()), "{}", clip.duration());
    // The project is square, and the picture twice as wide as that covers it.
    assert!(clip.placement.width > 170.0 && !clip.locked);
    let media = test.media(cx);
    assert_eq!(media.len(), 1);
    assert_eq!(media[0].details.name, "Recording 1.mp4");
    assert_eq!(
        (media[0].size.width, media[0].size.height),
        (Some(640), Some(360))
    );
    assert_eq!(test.undo(cx).unwrap(), "Add Recording 1.mp4");
    let selected = |s: &Session, _: &_| s.open.as_ref().unwrap().selected.clone();
    assert_eq!(
        test.session.read_with(cx, selected),
        std::slice::from_ref(&clip.id)
    );
    assert_eq!(test.problem(cx), None);
}

#[gpui_kit::test]
fn clips_to_react_to_stay_in_sync(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let film = video(test.folder.path(), "film.mp4", 60);
    test.drop_files(&[&film], cx);
    test.wait_until("clip", cx, |cx| !test.timeline(cx).tracks.is_empty());
    let source = test.timeline(cx).tracks[0].clone();
    cx.dispatch_action(crate::RecordVideo);
    test.wait_for_state("ready", cx);
    let form = test.window.read_with(cx, |w, _| w.record_form()).unwrap();
    form.update(cx, |f, cx| f.react(Some(source.id.clone()), cx));
    test.click("start-recording", cx);
    test.pass(0.5, cx);
    test.click("play-next", cx);
    test.pass(0.8, cx);
    test.click("pause-clip", cx);
    test.pass(0.4, cx);
    test.click("pause-clip", cx);
    // It is over by itself.
    let is_shown = |cx: &mut VisualTestContext| form.read_with(cx, |f, _| f.shows_clip());
    assert!(is_shown(cx));
    test.wait_until("end of the clip", cx, |cx| !is_shown(cx));
    test.pass(0.3, cx);
    test.click("stop-recording", cx);
    test.wait_for_state("review", cx);
    test.click("add-recording", cx);
    test.wait_for_state("closed", cx);

    let timeline = test.timeline(cx);
    let names: Vec<_> = timeline.tracks.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(names, ["Reaction", "Shown", source.name.as_str()]);
    let [people, shown, hidden] = &timeline.tracks[..] else {
        panic!("{names:?}");
    };
    assert!(!hidden.visible && hidden.muted);
    assert_eq!(hidden.clips, source.clips);
    let locked: Vec<_> = people.clips.iter().map(|c| c.locked).collect();
    assert_eq!(locked, [false, true, false]);
    // It played, stood still and played on, all while people were in front.
    let held: Vec<_> = shown.clips.iter().map(|c| c.freeze_at.is_some()).collect();
    assert_eq!(held, [false, true, false]);
    let near = |a: f64, b: f64| (a - b).abs() < 0.05;
    assert!(near(shown.clips[0].start, people.clips[1].start));
    assert!(near(shown.clips[2].end(), people.clips[1].end()));
    let played = shown.clips[0].duration() + shown.clips[2].duration();
    assert!(near(played, source.clips[0].duration()), "{played}");
    assert!((0.3..0.7).contains(&shown.clips[1].duration()));
    // All of it is one step.
    test.session.update(cx, Session::undo);
    assert_eq!(test.timeline(cx).tracks, [source]);
}

#[gpui_kit::test]
fn only_sound_goes_on_a_sound_track(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    cx.dispatch_action(crate::RecordSound);
    test.wait_for_state("ready", cx);
    test.click("start-recording", cx);
    test.pass(0.5, cx);
    test.click("stop-recording", cx);
    test.wait_for_state("review", cx);
    // One more time, which forgets the first.
    test.click("record-again", cx);
    test.wait_for_state("ready", cx);
    test.click("start-recording", cx);
    test.pass(0.5, cx);
    test.click("stop-recording", cx);
    test.wait_for_state("review", cx);
    test.click("add-recording", cx);
    test.wait_for_state("closed", cx);
    let timeline = test.timeline(cx);
    assert_eq!(timeline.tracks.len(), 1);
    assert_eq!(timeline.tracks[0].kind, TrackKind::Audio);
    assert_eq!(test.media(cx)[0].details.name, "Recording 1.wav");
    let wishes = test.equipment.wishes.lock().unwrap();
    assert!(wishes.iter().all(|w| w.camera.is_none()));
}

#[gpui_kit::test]
fn what_is_missing_or_not_allowed_is_said(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let problem = |cx: &mut VisualTestContext| {
        let form = test.window.read_with(cx, |w, _| w.record_form()).unwrap();
        form.read_with(cx, |f, _| f.problem_text())
    };
    test.equipment.is_allowed.store(false, Ordering::Relaxed);
    cx.dispatch_action(crate::RecordVideo);
    test.wait_until("problem", cx, |cx| problem(cx).is_some());
    assert!(problem(cx).unwrap().contains("may not use the camera"));
    cx.simulate_keystrokes("escape");
    assert_eq!(test.state(cx), "closed");

    // Without a camera, until one is plugged in.
    test.equipment.is_allowed.store(true, Ordering::Relaxed);
    let cameras = std::mem::take(&mut *test.equipment.cameras.lock().unwrap());
    cx.dispatch_action(crate::RecordVideo);
    test.wait_until("problem", cx, |cx| problem(cx).is_some());
    assert!(problem(cx).unwrap().contains("There is no camera"));
    *test.equipment.cameras.lock().unwrap() = cameras;
    cx.executor().advance_clock(Duration::from_secs(3));
    test.wait_for_state("ready", cx);
    assert_eq!(problem(cx), None);
    assert_eq!(test.running(), 1);
    cx.simulate_keystrokes("escape");
    test.wait_until("end", cx, |_| test.running() == 0);
}

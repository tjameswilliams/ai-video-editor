//! Graphics that move between keyframes, and lists in them.

use ave_core::easing::Easing;
use ave_core::effects::BackdropMode;
use gpui_kit::{ElementId, ScrollDelta, ScrollEvent};

use super::clips::Work;
use super::*;

impl Test {
    fn move_to(&self, time: f64, cx: &mut VisualTestContext) {
        self.session.update(cx, |s, cx| s.go_to(time, cx));
        cx.run_until_parked();
    }

    fn press_at(&self, id: impl Into<ElementId>, cx: &mut VisualTestContext) {
        cx.update(|window, cx| window.click(id, cx));
        cx.run_until_parked();
    }

    /// When each keyframe is, and where the graphic is then.
    fn keys(&self, cx: &mut VisualTestContext) -> Vec<(f64, f64)> {
        let overlay = self.graphic(cx);
        let round = |v: f64| (v * 100.0).round() / 100.0;
        let key = |k: &ave_core::keyframes::Keyframe| {
            (round(overlay.origin() + k.time), round(k.spot.placement.x))
        };
        overlay.keyframes.iter().map(key).collect()
    }
}

#[gpui_kit::test]
fn graphics_move_between_keyframes(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.add_graphic("shape.rect", cx);
    test.move_to(1.0, cx);
    test.enter("graphic-x", "20", "enter", cx);
    test.click("add-keyframe", cx);
    assert_eq!(test.undo(cx).as_deref(), Some("Add keyframe"));
    // There is one in this frame now.
    test.click("add-keyframe", cx);
    assert_eq!(test.keys(cx), [(1.0, 20.0)]);

    test.move_to(3.0, cx);
    test.enter("graphic-x", "60", "enter", cx);
    assert_eq!(test.keys(cx), [(1.0, 20.0), (3.0, 60.0)]);
    // The fields follow the playhead.
    test.press_at(("keyframe-easing", 1usize), cx);
    test.click_row("Linear", cx);
    assert_eq!(test.graphic(cx).keyframes[1].easing, Easing::Linear);
    test.move_to(2.0, cx);
    test.click("add-keyframe", cx);
    assert_eq!(test.keys(cx), [(1.0, 20.0), (2.0, 40.0), (3.0, 60.0)]);
    test.enter("keyframe-1", "2.5", "enter", cx);
    assert_eq!(test.keys(cx)[1], (2.5, 40.0));
    assert_eq!(test.undo(cx).as_deref(), Some("Move keyframe"));

    // What was typed belongs to the time at which it was.
    test.move_to(3.0, cx);
    test.click("graphic-x", cx);
    cx.simulate_input("70");
    test.move_to(1.0, cx);
    assert_eq!(test.keys(cx), [(1.0, 20.0), (2.5, 40.0), (3.0, 70.0)]);

    // In the preview it is dragged from where it is now.
    test.move_to(3.0, cx);
    let frame = test.window.read_with(cx, |w, cx| w.handles.read(cx).place);
    let at = |x: f32| {
        let (width, height) = (frame.size.width, frame.size.height);
        frame.origin + point(width * (x / 100.0), height * 0.5)
    };
    test.drag(at(70.0), at(62.0), cx);
    let keys = test.keys(cx);
    assert!(keys[..2] == [(1.0, 20.0), (2.5, 40.0)], "{keys:?}");
    assert!((keys[2].1 - 62.0).abs() < 0.4, "{keys:?}");

    test.press_at(("remove-keyframe", 0usize), cx);
    assert_eq!(test.keys(cx).len(), 2);
    test.click("clear-keyframes", cx);
    let left = test.graphic(cx);
    assert!(left.keyframes.is_empty() && (left.placement.x - 62.0).abs() < 0.4);
}

#[gpui_kit::test]
fn items_of_a_list_change_places(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_clip(cx);
    test.add_graphic("list.checklist", cx);
    let items = |cx: &mut _| {
        test.graphic(cx).properties["items"]
            .as_array()
            .unwrap()
            .clone()
    };
    let before = items(cx);
    test.click("down-items-0", cx);
    let after = items(cx);
    assert!(after[0] == before[1] && after[1] == before[0]);
    test.click("up-items-1", cx);
    assert_eq!(items(cx), before);
    // Nothing is above the first.
    test.click("up-items-0", cx);
    assert_eq!(items(cx), before);
    assert_eq!(test.undo(cx).as_deref(), Some("Move item"));
}

/// How loud the selected audiogram shows a time on the timeline to be.
fn loudness(graphic: &Overlay, time: f64) -> f64 {
    let rate = graphic.properties["heard"]["rate"].as_f64().unwrap();
    let samples = graphic.properties["samples"].as_array().unwrap();
    samples[((time - graphic.origin()) * rate) as usize]
        .as_f64()
        .unwrap()
}

#[gpui_kit::test]
fn audiograms_show_what_is_heard(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let sound = clips::sound(test.folder.path());
    test.drop_files(&[&sound], cx);
    let at = test.at(0.5, 0, cx);
    test.choose_at(at, "Add an audiogram", cx);
    assert_eq!(test.done(cx), None);
    let graphic = test.graphic(cx);
    assert_eq!(graphic.component, "audiogram.bars");
    let heard = [0.5, 1.5, 2.5].map(|time| loudness(&graphic, time) > 0.5);
    assert_eq!(heard, [true, false, true]);

    // After an edit it listens again, also to everything.
    let clip = test
        .timeline(cx)
        .tracks
        .iter()
        .find_map(|t| t.clips.first().cloned());
    let clip = clip.unwrap().id;
    test.session.update(cx, |s, cx| {
        s.edit("Move", |t| t.move_together(&[clip], 1.0).map(drop), cx);
    });
    cx.run_until_parked();
    test.click("listen-again", cx);
    assert_eq!(test.done(cx), None);
    assert_eq!(loudness(&test.graphic(cx), 0.5), 0.0);
    test.click("audiogram-sound", cx);
    test.click_row("Everything heard", cx);
    assert_eq!(test.done(cx), None);
    assert!(test.graphic(cx).properties["heard"]["track"].is_null());
    assert_eq!(test.undo(cx).as_deref(), Some("Update the audiogram"));
}

#[gpui_kit::test]
fn the_library_makes_audiograms_of_everything(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let choose = |cx: &mut VisualTestContext| {
        test.window
            .update_in(cx, |w, window, cx| w.show_graphics(window, cx));
        cx.run_until_parked();
        let list = cx.update(|window, _| window.find("graphics").bounds().center());
        let card = "graphic-audiogram.bars";
        for _ in 0..20 {
            let place = cx.update(|window, _| window.try_find(card).map(|c| c.bounds()));
            if place.is_some_and(|p| p.center().y < list.y) {
                break;
            }
            cx.simulate_event(ScrollEvent {
                position: list,
                delta: ScrollDelta::Pixels(point(px(0.0), px(-200.0))),
                ..Default::default()
            });
            cx.run_until_parked();
        }
        test.click(card, cx);
    };
    choose(cx);
    assert!(matches!(test.done(cx), Some(Work::Failed(why)) if why.contains("Nothing")));
    test.drop_files(&[&clips::sound(test.folder.path())], cx);
    choose(cx);
    assert_eq!(test.done(cx), None);
    let graphic = test.graphic(cx);
    assert!((graphic.duration() - 3.0).abs() < 0.1);
    assert!(graphic.properties["heard"]["track"].is_null());
}

#[gpui_kit::test]
fn the_picture_behind_graphics_is_made_calm(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_effects(cx);
    test.click("Backdrop", cx);
    let backdrop = |cx: &mut _| test.timeline(cx).tracks[0].clips[0].effects.backdrop;
    assert!(backdrop(cx).enabled);
    test.click("backdrop", cx);
    test.click_row("Tint", cx);
    assert_eq!(backdrop(cx).params.mode, BackdropMode::Tint);
    test.enter("effect(backdrop, 0)", "80", "enter", cx);
    assert_eq!(backdrop(cx).params.amount, 0.8);
}

//! Markers: set with a key, moved and changed on the ruler.

use ave_core::model::Marker;

use super::*;

impl Test {
    /// The flag of a marker at this time.
    fn flag(&self, time: f64, cx: &mut VisualTestContext) -> Point<Pixels> {
        self.at(time, 0, cx) - point(px(0.0), px(RULER as f32 + 28.0 - 5.0))
    }

    fn right_click(&self, at: Point<Pixels>, cx: &mut VisualTestContext) {
        cx.simulate_mouse_down(at, MouseButton::Right, Modifiers::default());
        cx.simulate_mouse_up(at, MouseButton::Right, Modifiers::default());
        cx.run_until_parked();
    }

    fn markers(&self, cx: &mut VisualTestContext) -> Vec<Marker> {
        self.timeline(cx).markers
    }

    fn go(&self, time: f64, cx: &mut VisualTestContext) {
        self.session.update(cx, |s, cx| s.seek(time, cx));
        cx.run_until_parked();
    }
}

#[gpui_kit::test]
fn moments_are_marked_and_found_again(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 180);
    test.drop_files(&[&file], cx);
    for time in [4.0, 1.0] {
        test.go(time, cx);
        cx.simulate_keystrokes("m");
    }
    let times: Vec<f64> = test.markers(cx).iter().map(|m| m.time).collect();
    assert!(near(times[0], 1.0) && near(times[1], 4.0));

    cx.simulate_keystrokes("shift-m");
    assert!(near(test.position(cx), 4.0));
    // There is no other after it.
    cx.simulate_keystrokes("shift-m");
    assert!(near(test.position(cx), 4.0));
    cx.simulate_keystrokes("cmd-shift-m");
    assert!(near(test.position(cx), 1.0));

    // The same key on a marker names it.
    cx.simulate_keystrokes("m");
    cx.run_until_parked();
    cx.simulate_input("Opening m");
    cx.simulate_keystrokes("enter");
    cx.run_until_parked();
    let markers = test.markers(cx);
    assert_eq!((markers.len(), &*markers[0].name), (2, "Opening m"));
    // The keys edit again after that.
    cx.simulate_keystrokes("cmd-z cmd-z");
    let markers = test.markers(cx);
    assert_eq!((markers.len(), &*markers[0].name), (1, "Marker"));
}

#[gpui_kit::test]
fn markers_are_moved_and_changed_on_the_ruler(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 180);
    test.drop_files(&[&file], cx);
    test.go(1.0, cx);
    test.click("mark", cx);

    let (from, to) = (test.flag(1.0, cx), test.flag(3.0, cx));
    test.drag(from, to, cx);
    assert!(near(test.markers(cx)[0].time, 3.0));
    assert!(near(test.position(cx), 1.0));
    assert_eq!(test.undo(cx).as_deref(), Some("Move marker"));
    // It lines up with the end of the clip.
    test.drag(to, test.flag(5.9, cx), cx);
    assert_eq!(test.markers(cx)[0].time, test.timeline(cx).duration());

    // A click goes there, and the other button changes it.
    test.drag(test.flag(6.0, cx), test.flag(2.0, cx), cx);
    let flag = test.flag(2.0, cx);
    cx.simulate_click(flag, Modifiers::default());
    assert!(near(test.position(cx), 2.0));
    test.right_click(flag, cx);
    cx.simulate_input("Cut here");
    test.click("marker-Green", cx);
    // A click elsewhere keeps what was typed.
    let elsewhere = test.at(5.0, 0, cx);
    cx.simulate_click(elsewhere, Modifiers::default());
    cx.run_until_parked();
    let marker = test.markers(cx).remove(0);
    assert_eq!(marker.name, "Cut here");
    assert_eq!(marker.color, Rgb(0x22, 0xc5, 0x5e));
    test.right_click(flag, cx);
    test.click("delete-marker", cx);
    assert!(test.markers(cx).is_empty());
    assert_eq!(test.problem(cx), None);
}

#[gpui_kit::test]
fn escape_leaves_the_name_of_a_marker(cx: &mut TestAppContext) {
    let (test, cx) = &mut start(true, cx);
    let file = video(test.folder.path(), "a.mp4", 60);
    test.drop_files(&[&file], cx);
    cx.simulate_keystrokes("m m");
    cx.run_until_parked();
    cx.simulate_input("Wrong");
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(test.markers(cx)[0].name, "Marker");
    cx.simulate_keystrokes("cmd-z");
    assert!(test.markers(cx).is_empty());
}

//! Hotspots and zooms are placed on the preview, follow something, and are made
//! sharper.

use std::time::Duration;

use ave_connect::pretend;
use ave_core::hotspots::HotspotKind;
use ave_core::zoom::Zoom;
use ave_tools::{COMFY, ComfySettings, TRACKING, Tracking};
use gpui_kit::ElementId;
use serde_json::json;

use super::*;
use crate::zoomer::{Picking, State as JobState, Zoomer};

/// A video with a bright square that moves to the right until it is gone after
/// 4 of its 6 seconds.
fn moving(folder: &Path) -> PathBuf {
    let path = folder.join("moving.mp4");
    let settings = OutputSettings {
        width: 320,
        height: 180,
        frame_rate: (10, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(&path, &settings).unwrap();
    for i in 0..60 {
        let mut frame = nv12_frame(320, 180);
        let stride = frame.stride(0);
        let data = frame.data_mut(0);
        data.fill(40);
        for row in data.chunks_mut(stride).skip(70).take(40) {
            if i < 40 {
                row[20 + 4 * i..60 + 4 * i].fill(230);
            }
        }
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    path
}

fn with_moving(cx: &mut TestAppContext) -> (Test, VisualTestContext) {
    let (test, mut visual) = start(true, cx);
    let cx = &mut visual;
    let file = moving(test.folder.path());
    test.drop_files(&[&file], cx);
    test.select(1.0, 0, cx);
    (test, visual)
}

impl Test {
    fn clip(&self, cx: &mut VisualTestContext) -> Clip {
        self.timeline(cx).tracks[0].clips[0].clone()
    }

    fn zoomer(&self, cx: &mut VisualTestContext) -> Entity<Zoomer> {
        self.window.read_with(cx, |w, _| w.zoomer.clone())
    }

    fn picking(&self, cx: &mut VisualTestContext) -> Option<Picking> {
        self.zoomer(cx).read_with(cx, |z, _| z.picking())
    }

    fn seek(&self, time: f64, cx: &mut VisualTestContext) {
        self.session.update(cx, |s, cx| s.go_to(time, cx));
        cx.run_until_parked();
    }

    fn press(&self, id: impl Into<ElementId>, cx: &mut VisualTestContext) {
        cx.update(|window, cx| window.click(id, cx));
        cx.run_until_parked();
    }

    /// A place on the clip's picture in percent. It is a wide one in the middle
    /// of a square frame.
    fn on_picture(&self, x: f32, y: f32, cx: &mut VisualTestContext) -> Point<Pixels> {
        let place = self.window.read_with(cx, |w, cx| w.aim.read(cx).place);
        let y = 50.0 + (y - 50.0) * 9.0 / 16.0;
        place.origin
            + point(
                place.size.width * (x / 100.0),
                place.size.height * (y / 100.0),
            )
    }

    fn click_picture(&self, x: f32, y: f32, cx: &mut VisualTestContext) {
        let at = self.on_picture(x, y, cx);
        cx.simulate_click(at, Modifiers::default());
        cx.run_until_parked();
    }

    /// Waits until nothing is worked on. Returns what is left to read.
    fn worked(&self, cx: &mut VisualTestContext) -> Option<JobState> {
        let zoomer = self.zoomer(cx);
        for _ in 0..1500 {
            cx.run_until_parked();
            if !zoomer.read_with(cx, |z, _| z.is_working()) {
                let project = self
                    .session
                    .read_with(cx, |s, _| s.open.as_ref().unwrap().id.clone());
                let clip = self.clip(cx).id;
                return zoomer.read_with(cx, |z, _| {
                    z.jobs_of(&project, &clip).last().map(|j| j.state.clone())
                });
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("it never ended");
    }
}

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 0.6
}

#[gpui_kit::test]
fn hotspots_are_placed_moved_and_changed(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_moving(cx);
    test.seek(1.0, cx);
    test.press("place-hotspots", cx);
    assert_eq!(test.picking(cx), Some(Picking::Hotspots));
    test.press(("new-kind", 1usize), cx);
    test.click_picture(20.0, 30.0, cx);
    let spots = test.clip(cx).hotspots;
    assert_eq!((spots.len(), spots[0].kind), (1, HotspotKind::Typing));
    assert!(close(spots[0].x, 20.0) && close(spots[0].y, 30.0));
    assert!(near(spots[0].time, 1.0));
    assert_eq!(test.undo(cx).as_deref(), Some("Add hotspot"));

    // The clip is shown without the zoom that follows from it, so the next one
    // is where people click. Beside the picture there is nothing to mark.
    test.seek(5.0, cx);
    test.click_picture(80.0, 60.0, cx);
    test.click_picture(50.0, 120.0, cx);
    let spots = test.clip(cx).hotspots;
    assert_eq!(spots.len(), 2);
    assert!(close(spots[1].x, 80.0) && close(spots[1].y, 60.0));
    cx.simulate_keystrokes("escape");
    cx.run_until_parked();
    assert_eq!(test.picking(cx), None);
    // It is still selected, and clicks do nothing any more.
    test.click_picture(50.0, 50.0, cx);
    assert_eq!(test.clip(cx).hotspots, spots);

    // The last one is chosen, so its settings are shown.
    test.enter("spot(1, scale)", "3", "enter", cx);
    test.enter("spot(1, x)", "70", "enter", cx);
    test.press("spot-zooms", cx);
    let spot = test.clip(cx).hotspots[1].clone();
    assert_eq!((spot.scale, spot.x, spot.off), (3.0, 70.0, true));
    // An earlier time makes it the first one, which is still the chosen one.
    test.enter("spot(1, time)", "0.5", "enter", cx);
    assert_eq!(test.clip(cx).hotspots[0].scale, 3.0);
    test.press(("spot-kind", 0usize), cx);
    let spots = test.clip(cx).hotspots;
    assert_eq!((spots[0].kind, spots[0].scale), (HotspotKind::Click, 2.3));
    assert_eq!(test.undo(cx).as_deref(), Some("Change hotspot"));

    // The other is moved on the preview. Its zoom began just before.
    test.click_row("Typing at 1s", cx);
    assert!(near(test.position(cx), 1.0));
    test.session.update(cx, |s, cx| {
        let id = s.open.as_ref().unwrap().selected[0].clone();
        let off = |t: &mut Timeline| {
            let mut spot = t.clip(&id).unwrap().hotspots[1].clone();
            spot.off = true;
            t.set_hotspot(&id, 1, spot)
        };
        s.edit("Off", off, cx);
    });
    cx.run_until_parked();
    let (from, to) = (
        test.on_picture(20.0, 30.0, cx),
        test.on_picture(40.0, 70.0, cx),
    );
    test.drag(from, to, cx);
    let spot = test.clip(cx).hotspots[1].clone();
    assert!(close(spot.x, 40.0) && close(spot.y, 70.0), "{spot:?}");
    assert_eq!(test.undo(cx).as_deref(), Some("Move hotspot"));

    test.press(("remove-hotspot", 1usize), cx);
    test.press(("remove-hotspot", 0usize), cx);
    assert!(test.clip(cx).hotspots.is_empty());
}

#[gpui_kit::test]
fn zooms_are_aimed_on_the_preview(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_moving(cx);
    test.seek(2.0, cx);
    test.click("add-zoom", cx);
    test.seek(5.0, cx);
    test.press(("aim-zoom", 0usize), cx);
    // What is there has to be in view.
    let zoom = test.clip(cx).zooms[0].clone();
    let at = test.position(cx);
    assert!(at >= zoom.start && at <= zoom.end);
    test.click_picture(25.0, 75.0, cx);
    let zoom = test.clip(cx).zooms[0].clone();
    assert!(close(zoom.x, 25.0) && close(zoom.y, 75.0));
    assert_eq!(test.picking(cx), None);

    // In a mirrored clip, it goes where people click too.
    test.session.update(cx, |s, cx| {
        let id = s.open.as_ref().unwrap().selected[0].clone();
        let flip = |t: &mut Timeline| t.set_clip(&id, ClipSetting::FlipH(true));
        s.edit("Flip", flip, cx);
    });
    test.press(("aim-zoom", 0usize), cx);
    test.click_picture(10.0, 40.0, cx);
    let zoom = test.clip(cx).zooms[0].clone();
    assert!(close(zoom.x, 10.0) && close(zoom.y, 40.0), "{zoom:?}");

    // Selecting something else, or undoing the zoom, ends it.
    test.press(("aim-zoom", 0usize), cx);
    test.session.update(cx, |s, cx| s.select(None, false, cx));
    cx.run_until_parked();
    assert_eq!(test.picking(cx), None);
    let plays = |s: &Session, _: &_| {
        let open = s.open.as_ref().unwrap();
        open.played == open.timeline
    };
    assert!(test.session.read_with(cx, plays));
}

fn use_python(test: &Test, cx: &mut VisualTestContext) {
    use std::os::unix::fs::PermissionsExt;
    let python = test.folder.path().join("python");
    let script = include_str!("../../../ave-tools/tests/common/pretend_tracker.py");
    std::fs::write(&python, script).unwrap();
    std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
    cx.dispatch_action(crate::ShowTrackingSettings);
    cx.run_until_parked();
    test.enter("tracking-python", &python.to_string_lossy(), "tab", cx);
    test.press("check-tracking", cx);
    let form = test.window.read_with(cx, |w, _| w.tracking_form().unwrap());
    for _ in 0..500 {
        cx.run_until_parked();
        let found = form.read_with(cx, |f, _| f.found().map(|f| f.map(Path::to_path_buf).ok()));
        if let Some(found) = found {
            assert_eq!(found, Some(python.clone()));
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    test.press("save-tracking", cx);
    let saved: Option<Tracking> = test.session.update(cx, |s, _| s.setting(TRACKING));
    assert_eq!(saved.unwrap().python, python.to_string_lossy());
}

#[cfg(unix)]
#[gpui_kit::test]
fn zooms_follow_what_is_pointed_at(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_moving(cx);
    use_python(test, cx);
    test.seek(1.0, cx);
    test.press("follow-object", cx);
    assert_eq!(test.picking(cx), Some(Picking::Object(None)));
    test.click_picture(25.0, 50.0, cx);
    let Some(JobState::Noted(words)) = test.worked(cx) else {
        panic!("it should tell that the object was gone");
    };
    assert!(words.contains("out of sight after 3.9 seconds"), "{words}");
    let zoom = test.clip(cx).zooms[0].clone();
    assert!(
        near(zoom.start, 1.0) && (zoom.end - 3.9).abs() < 0.05,
        "{zoom:?}"
    );
    assert_eq!(test.undo(cx).as_deref(), Some("Follow an object"));
    test.enter("zoom(0, fill)", "40", "enter", cx);
    test.enter("zoom(0, smoothing)", "0.5", "enter", cx);
    let track = |cx: &mut _| test.clip(cx).zooms[0].track.clone().unwrap();
    assert_eq!((track(cx).fill, track(cx).smoothing), (Some(40.0), 0.5));
    test.enter("zoom(0, fill)", "0", "enter", cx);
    assert_eq!(track(cx).fill, None);

    // A zoom that is there keeps its time.
    let clip = test.clip(cx).id;
    test.session.update(cx, |s, cx| {
        let change = |t: &mut Timeline| {
            t.remove_zoom(&clip, 0)?;
            let zoom = Zoom::around(2.0, t.clip(&clip).unwrap());
            t.add_zoom(&clip, zoom)
        };
        s.edit("Another zoom", change, cx);
    });
    cx.run_until_parked();
    let before = test.clip(cx).zooms[0].clone();
    test.press(("follow-zoom", 0usize), cx);
    let (from, to) = (
        test.on_picture(20.0, 30.0, cx),
        test.on_picture(50.0, 70.0, cx),
    );
    test.drag(from, to, cx);
    assert_eq!(test.worked(cx), None);
    let after = test.clip(cx).zooms[0].clone();
    assert_eq!((after.start, after.end), (before.start, before.end));
    assert_eq!((after.ramp_in, after.scale), (before.ramp_in, before.scale));
    assert!(after.track.unwrap().points.len() > 10);
}

#[gpui_kit::test]
fn what_stops_following_is_shown(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_moving(cx);
    test.session.update(cx, |s, _| {
        let tracking = Tracking {
            python: "/nowhere/python".into(),
            model: String::new(),
        };
        s.set_setting(TRACKING, &tracking);
    });
    test.seek(1.0, cx);
    test.press("follow-object", cx);
    test.click_picture(25.0, 50.0, cx);
    let failed = test.worked(cx);
    assert!(
        matches!(&failed, Some(JobState::Failed(e)) if e.contains("not on this computer")),
        "{failed:?}"
    );
    test.press(("stop-zoom-job", 1usize), cx);
    assert_eq!(test.worked(cx), None);
    assert!(test.clip(cx).zooms.is_empty());

    // Nothing happens on its own in a film.
    test.press("find-hotspots", cx);
    let found = test.worked(cx);
    assert!(matches!(found, Some(JobState::Noted(_))), "{found:?}");
}

#[gpui_kit::test]
fn zooms_are_made_sharper(cx: &mut TestAppContext) {
    let (test, cx) = &mut with_moving(cx);
    let made = moving(test.folder.path());
    let server = pretend::Server::new(&[("sharp.mp4", &std::fs::read(made).unwrap())]);
    let model =
        |name: &str| json!({"input": {"required": {"model": [[name]], "device": [["cuda:0"]]}}});
    server.state().memory = 32 << 30;
    server.state().nodes = json!({
        "SeedVR2VideoUpscaler": {}, "VHS_LoadVideo": {}, "VHS_VideoCombine": {},
        "SeedVR2LoadDiTModel": model("seedvr2_ema_3b_fp16.safetensors"),
        "SeedVR2LoadVAEModel": model("vae.safetensors"),
    });
    let comfy = ComfySettings {
        address: server.address.clone(),
    };
    test.session.update(cx, |s, cx| {
        s.set_setting(COMFY, &comfy);
        // Small enough projects need no more pixels than there are.
        let open = s.open.as_ref().unwrap();
        let clip = open.selected[0].clone();
        let larger = |t: &mut Timeline| {
            (t.width, t.height) = (640, 360);
            let zoom = Zoom::around(2.0, t.clip(&clip).unwrap());
            t.add_zoom(&clip, zoom)
        };
        s.edit("Larger", larger, cx);
    });
    cx.run_until_parked();
    test.press(("sharpen", 0usize), cx);
    let done = test.worked(cx);
    assert!(
        matches!(&done, Some(JobState::Noted(w)) if w.contains("640 x 360 pixels now")),
        "{done:?}"
    );
    let clip = test.clip(cx);
    let is_sharp = |cx: &mut _| {
        let timeline = test.timeline(cx);
        timeline.sharp_copy(&clip.id, &clip.zooms[0]).is_some()
    };
    assert!(is_sharp(cx));
    assert_eq!(test.undo(cx).as_deref(), Some("Make a zoom sharper"));
    test.press(("unsharpen", 0usize), cx);
    assert!(!is_sharp(cx));
}

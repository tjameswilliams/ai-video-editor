//! Hotspots, and zooms that follow something or are made sharper.

mod common;

use std::path::{Path, PathBuf};

use ave_connect::pretend;
use ave_core::hotspots::HotspotKind;
use ave_media::{FrameReader, MediaWriter, OutputSettings, Quality, nv12_frame, probe};
use ave_tools::{COMFY, ComfySettings, TRACKING, Tracking};
use common::{Setup, has, setup};
use serde_json::json;

/// Adds a video to the project as a clip. `draw` gets the brightness of each
/// frame, its number, and the bytes of a row.
fn with_video(
    size: (u32, u32),
    frames: usize,
    draw: impl Fn(&mut [u8], usize, usize),
) -> (Setup, String) {
    let mut s = setup();
    let path = s.folder.path().join("screen.mp4");
    let settings = OutputSettings {
        width: size.0,
        height: size.1,
        frame_rate: (10, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(&path, &settings).unwrap();
    for i in 0..frames {
        let mut frame = nv12_frame(size.0, size.1);
        let stride = frame.stride(0);
        frame.data_mut(1).fill(128);
        draw(frame.data_mut(0), i, stride);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
    s.add_file(&path, frames as f64 / 10.0, size);
    s.run("add_clip", json!({"media": "screen.mp4"}));
    let clip = s.clips(0).remove(0);
    (s, clip)
}

fn fill(data: &mut [u8], stride: usize, (x, y): (usize, usize), side: usize, light: u8) {
    for row in data.chunks_mut(stride).skip(y).take(side) {
        row[x..x + side].fill(light);
    }
}

#[test]
fn hotspots_are_marked_changed_and_removed() {
    let (mut s, clip) = Setup::with_clip();
    s.run("change_clip", json!({"clip": clip, "flip_h": true}));
    let text = s.run(
        "add_hotspot",
        json!({"clip": clip, "at": 1, "x": 20, "y": 30, "kind": "typing", "name": "The search"}),
    );
    has(&text, "hotspots: 1");
    let spot = s.timeline().tracks[0].clips[0].hotspots[0].clone();
    assert_eq!(
        (spot.time, spot.x, spot.y, spot.scale),
        (1.0, 80.0, 30.0, 1.8)
    );
    let text = s.run("get_details", json!({"id": clip}));
    has(
        &text,
        "Hotspot 0: typing at 1, 20, 30 \"The search\", 1.8 times",
    );
    has(
        &text,
        "Zoom from hotspots 0: 0.5 to 5, to 20, 30 at 1.8 times",
    );

    s.run(
        "change_hotspot",
        json!({"clip": clip, "number": 0, "kind": "click", "at": 2, "x": 25, "scale": 3}),
    );
    let spot = s.timeline().tracks[0].clips[0].hotspots[0].clone();
    assert_eq!((spot.time, spot.x, spot.y), (2.0, 75.0, 30.0));
    assert_eq!((spot.scale, spot.after), (3.0, 3.0));
    s.run(
        "change_hotspot",
        json!({"clip": clip, "number": 0, "on": false}),
    );
    let text = s.run("get_details", json!({"id": clip}));
    has(&text, "after, off");
    assert!(!text.contains("Zoom from"));

    let error = s.fails("change_hotspot", json!({"clip": clip, "number": 4}));
    has(&error, "no hotspot 4");
    let error = s.fails(
        "add_hotspot",
        json!({"clip": clip, "at": 9, "x": 1, "y": 1}),
    );
    has(&error, "from 0 to 6");
    s.run("remove_hotspot", json!({"clip": clip, "number": 0}));
    assert!(s.timeline().tracks[0].clips[0].hotspots.is_empty());
}

#[test]
fn hotspots_are_found_in_recordings() {
    // A button changes at 2 seconds, and somebody types from 5 to 8.
    let (mut s, clip) = with_video((640, 360), 120, |data, i, stride| {
        data.fill(200);
        if i >= 20 {
            fill(data, stride, (100, 60), 40, 60);
        }
        for letter in 0..(i.clamp(50, 80) - 50) / 4 {
            fill(data, stride, (400 + 18 * letter, 280), 16, 40);
        }
    });
    let text = s.run("find_hotspots", json!({"clip": clip, "only_look": true}));
    has(&text, "Found, but not marked");
    assert!(s.timeline().tracks[0].clips[0].hotspots.is_empty());
    let text = s.run("find_hotspots", json!({"clip": clip}));
    has(&text, "2 new hotspots");
    let spots = s.timeline().tracks[0].clips[0].hotspots.clone();
    let kinds: Vec<_> = spots.iter().map(|h| h.kind).collect();
    assert_eq!(kinds, [HotspotKind::Click, HotspotKind::Typing]);
    let near = |a: f64, b: f64| (a - b).abs() < 2.0;
    assert!(near(spots[0].x, 120.0 / 6.4) && near(spots[0].y, 80.0 / 3.6));
    assert!(near(spots[0].time, 1.5) && near(spots[1].time, 4.8));
    let text = s.run("find_hotspots", json!({"clip": clip}));
    has(&text, "hotspots already");

    let (mut s, clip) = Setup::with_clip();
    let text = s.run("find_hotspots", json!({"clip": clip}));
    has(&text, "no click, typing or scrolling");
}

/// Acts like a Python with SAM 2, and follows whatever is bright.
const PRETEND: &str = include_str!("common/pretend_tracker.py");

fn pretend_python(folder: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = folder.join("python");
    std::fs::write(&path, PRETEND).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

fn use_python(s: &Setup, python: &Path, model: &str) {
    let tracking = Tracking {
        python: python.to_string_lossy().into(),
        model: model.into(),
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(TRACKING, &tracking).unwrap();
}

/// A bright square that moves 4 pixels a frame to the right, until it is gone
/// after 4 seconds.
fn moving() -> (Setup, String) {
    let (s, clip) = with_video((320, 180), 60, |data, i, stride| {
        data.fill(40);
        if i < 40 {
            fill(data, stride, (20 + 4 * i, 70), 40, 230);
        }
    });
    let python = pretend_python(s.folder.path());
    use_python(&s, &python, "");
    (s, clip)
}

#[cfg(unix)]
#[test]
fn zooms_follow_what_moves_until_it_is_gone() {
    let (mut s, clip) = moving();
    let wish = json!({"clip": clip, "start": 1, "x": 25, "y": 50, "fill": 40});
    let text = s.run("follow_object", wish);
    has(&text, "from 1 to 3.9, until it was gone");
    let zoom = s.timeline().tracks[0].clips[0].zooms[0].clone();
    assert_eq!((zoom.start, zoom.scale), (1.0, 2.5));
    assert!((zoom.end - 3.9).abs() < 1e-9);
    let track = zoom.track.unwrap();
    assert_eq!((track.points.len(), track.fill), (30, Some(40.0)));
    for (i, point) in track.points.iter().enumerate() {
        let x = (40.0 + 4.0 * (10 + i) as f64) / 3.2;
        assert!((point.time - (1.0 + i as f64 * 0.1)).abs() < 1e-6);
        assert!((point.x - x).abs() < 0.8, "{i}: {} {x}", point.x);
        assert!((point.width - 12.5).abs() < 1.5);
    }
    let text = s.run("get_details", json!({"id": clip}));
    has(&text, "an object it follows at 2.5 times the size");
    has(&text, "fills 40%, smoothing 0.1");

    let calm = json!({"clip": clip, "number": 0, "fill": 0, "smoothing": 0.5});
    s.run("set_zoom", calm);
    let error = s.fails(
        "set_zoom",
        json!({"clip": clip, "number": 0, "smoothing": 5}),
    );
    has(&error, "value");
    let track = s.timeline().tracks[0].clips[0].zooms[0]
        .track
        .clone()
        .unwrap();
    assert_eq!((track.fill, track.smoothing), (None, 0.5));
    let error = s.fails(
        "follow_object",
        json!({"clip": clip, "start": 2, "x": 25, "y": 50}),
    );
    has(&error, "a zoom at this time already");
    s.run("set_zoom", json!({"clip": clip, "number": 0, "x": 10}));
    let zoom = &s.timeline().tracks[0].clips[0].zooms[0];
    assert_eq!((zoom.track.is_none(), zoom.x), (true, 10.0));
}

#[cfg(unix)]
#[test]
fn objects_are_followed_in_turned_and_reversed_clips() {
    let (mut s, clip) = moving();
    s.run(
        "change_clip",
        json!({"clip": clip, "flip_h": true, "reverse": true}),
    );
    // It shows up after 2 seconds, and is followed backwards through the file.
    let wish =
        json!({"clip": clip, "start": 2.5, "end": 4, "x": 45, "y": 50, "width": 20, "height": 30});
    let text = s.run("follow_object", wish);
    has(&text, "from 2.5 to 4, to the end");
    let track = s.timeline().tracks[0].clips[0].zooms[0]
        .track
        .clone()
        .unwrap();
    let (first, last) = (track.points[0], track.points[track.points.len() - 1]);
    assert!((first.time - 2.0).abs() < 1e-6 && (last.time - 3.5).abs() < 1e-6);
    assert!(last.x > first.x);
    // All in the file, not as it is shown.
    let x = (40.0 + 4.0 * 34.5) / 3.2;
    assert!((last.x - x).abs() < 1.5, "{} {x}", last.x);
}

#[cfg(unix)]
#[test]
fn what_went_wrong_with_following_is_told() {
    let (mut s, clip) = moving();
    let wish = |start: f64| json!({"clip": clip, "start": start, "x": 25, "y": 50});
    has(&s.fails("follow_object", wish(3.8)), "lost almost at once");
    has(&s.fails("follow_object", wish(5.9)), "room for at least");
    use_python(&s, &s.folder.path().join("python"), "broken");
    has(&s.fails("follow_object", wish(1.0)), "No such model");
    use_python(&s, Path::new("/nowhere/python"), "");
    has(&s.fails("follow_object", wish(1.0)), "not on this computer");
    has(&s.run("check_setup", json!({})), "Following Objects...");
}

fn write(path: &Path, size: (u32, u32), frames: usize, light: impl Fn(usize) -> u8) {
    let settings = OutputSettings {
        width: size.0,
        height: size.1,
        frame_rate: (10, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(path, &settings).unwrap();
    for i in 0..frames {
        let mut frame = nv12_frame(size.0, size.1);
        frame.data_mut(0).fill(light(i));
        frame.data_mut(1).fill(128);
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
}

/// A ComfyUI with SeedVR2 that makes white videos.
fn upscaler(s: &Setup) -> pretend::Server {
    let made = s.folder.path().join("made.mp4");
    write(&made, (640, 360), 60, |_| 235);
    let server = pretend::Server::new(&[("sharp.mp4", &std::fs::read(made).unwrap())]);
    let model = |names: serde_json::Value| json!({"input": {"required": {"model": [names], "device": [["cuda:0"]]}}});
    let mut state = server.state();
    state.memory = 32 << 30;
    state.nodes = json!({
        "SeedVR2VideoUpscaler": {}, "VHS_LoadVideo": {}, "VHS_VideoCombine": {},
        "SeedVR2LoadDiTModel": model(json!(["seedvr2_ema_3b_fp16.safetensors", "seedvr2_ema_7b_fp16.safetensors"])),
        "SeedVR2LoadVAEModel": model(json!(["vae.safetensors"])),
    });
    drop(state);
    let settings = ComfySettings {
        address: server.address.clone(),
    };
    let mut library = s.here.library.lock().unwrap();
    library.set_setting(COMFY, &settings).unwrap();
    drop(library);
    server
}

/// How bright the middle of the video is at a time.
fn light(s: &Setup, time: f64) -> u8 {
    let folder = s.here.library.lock().unwrap().file_path("");
    let locate = move |file: &str| folder.join(file);
    let stills = ave_export::stills(&s.timeline(), locate, &[time], 64).unwrap();
    let path = s.folder.path().join("still.png");
    stills[0].save(&path).unwrap();
    let picture = image::open(path).unwrap().to_luma8();
    picture
        .get_pixel(picture.width() / 2, picture.height() / 2)
        .0[0]
}

#[test]
fn zooms_are_made_sharper_until_they_change() {
    // Each frame is a little brighter than the one before.
    let (mut s, clip) = with_video((640, 360), 60, |data, i, _| data.fill(20 + 2 * i as u8));
    let server = upscaler(&s);
    // Between two frames of the project.
    s.run("move_item", json!({"id": clip, "to": 0.16}));
    let zoom = json!({"clip": clip, "start": 1.16, "end": 4.16, "x": 50, "y": 50, "scale": 4});
    s.run("set_zoom", zoom);
    let text = s.run("sharpen_zoom", json!({"clip": clip, "at": 2}));
    has(
        &text,
        "640 x 360 pixels now instead of 160 x 90, with seedvr2_ema_7b_fp16",
    );

    let state = server.state();
    let run = &state.runs[0];
    assert_eq!(run["4"]["inputs"]["resolution"], 360);
    assert_eq!(run["1"]["inputs"]["frame_load_cap"], 30);
    assert_eq!(run["1"]["inputs"]["video"], state.uploads[0].0);
    let uploaded = s.folder.path().join("uploaded.mp4");
    std::fs::write(&uploaded, &state.uploads[0].1).unwrap();
    drop(state);
    let info = probe(&uploaded).unwrap();
    assert!((info.duration - 3.0).abs() < 0.01, "{}", info.duration);
    assert_eq!(info.video.unwrap().shown_size(), (160, 90));
    // Its first frame is the one that the project shows then, and it is bright
    // to the edges.
    let frame = FrameReader::open(&uploaded).unwrap().frame_at(0.0).unwrap();
    let (data, stride) = frame.plane(0);
    let wanted = 20 + 2 * 10;
    for at in [0, 159, 89 * stride, 89 * stride + 159] {
        assert!(data[at].abs_diff(wanted) <= 3, "{} {wanted}", data[at]);
    }

    assert!(light(&s, 1.1) < 100 && light(&s, 4.3) < 200);
    assert!(light(&s, 1.2) > 240 && light(&s, 4.1) > 240);
    has(
        &s.run("get_details", json!({"id": clip})),
        "InOut, sharpened",
    );
    // The file is kept, though it is not among the media.
    let mut library = s.here.library.lock().unwrap();
    assert_eq!(library.remove_unused_files().unwrap().files, 0);
    assert_eq!(library.media(&s.here.project).unwrap().len(), 3);
    drop(library);

    s.run("set_zoom", json!({"clip": clip, "number": 0, "scale": 3}));
    assert!(light(&s, 2.0) < 100);
    s.run("set_zoom", json!({"clip": clip, "number": 0, "scale": 4}));
    assert!(light(&s, 2.0) > 240);
    s.run(
        "sharpen_zoom",
        json!({"clip": clip, "at": 2, "remove": true}),
    );
    assert!(light(&s, 2.0) < 100);
}

#[test]
fn sharpening_tries_again_with_less_memory() {
    let (mut s, clip) = Setup::with_clip();
    let zoom = json!({"clip": clip, "start": 1, "end": 3, "x": 50, "y": 50, "scale": 2});
    let server = upscaler(&s);
    let wish = json!({"clip": clip, "at": 2});
    has(&s.fails("sharpen_zoom", wish.clone()), "no zoom at 2");
    s.run("set_zoom", zoom);
    server.state().too_large = 2;
    s.run("sharpen_zoom", wish.clone());
    let state = server.state();
    let sizes: Vec<_> = state
        .runs
        .iter()
        .map(|r| &r["4"]["inputs"]["batch_size"])
        .collect();
    assert_eq!(sizes, [33, 13, 5]);
    assert_eq!(state.stops.iter().filter(|(p, _)| p == "/free").count(), 2);
    drop(state);
    server.state().too_large = 9;
    has(&s.fails("sharpen_zoom", wish.clone()), "ran out of memory");

    server.state().too_large = 0;
    server.state().fails = Some("No such luck".into());
    has(&s.fails("sharpen_zoom", wish), "No such luck");
}

#[test]
fn sharpening_tells_why_it_cannot() {
    let (mut s, clip) = with_video((1280, 720), 60, |data, _, _| data.fill(90));
    let zoom = json!({"clip": clip, "start": 1, "end": 3, "x": 50, "y": 50, "scale": 1.5});
    s.run("set_zoom", zoom);
    let wish = json!({"clip": clip, "at": 2});
    has(&s.fails("sharpen_zoom", wish.clone()), "sharp already");
    s.run("set_zoom", json!({"clip": clip, "number": 0, "scale": 4}));
    let server = pretend::Server::new(&[]);
    let settings = ComfySettings {
        address: server.address.clone(),
    };
    s.here
        .library
        .lock()
        .unwrap()
        .set_setting(COMFY, &settings)
        .unwrap();
    has(
        &s.fails("sharpen_zoom", wish.clone()),
        "Missing: SeedVR2VideoUpscaler",
    );
    s.run(
        "set_speed",
        json!({"clip": clip, "speed": 2, "ramp_in": 0.5}),
    );
    has(&s.fails("sharpen_zoom", json!({"clip": clip, "at": 1})), "");
}

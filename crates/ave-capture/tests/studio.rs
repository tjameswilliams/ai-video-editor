//! Records from a camera and a microphone that are not there.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ave_capture::pretend::Pretend;
use ave_capture::{Kind, Studio, Wish};
use ave_core::model::Rotation;
use ave_media::{FrameReader, SAMPLE_RATE, SoundReader, probe};

/// These are about time, so they do not run at once.
fn alone() -> MutexGuard<'static, ()> {
    static ONE: Mutex<()> = Mutex::new(());
    ONE.lock().unwrap_or_else(PoisonError::into_inner)
}

fn wish() -> Wish {
    Wish {
        camera: Some(("pretend-camera".into(), (640, 360))),
        microphone: Some("pretend-microphone".into()),
        turn: Rotation::None,
        frame_rate: 30.0,
    }
}

fn wait_for(what: &str, mut is_there: impl FnMut() -> bool) {
    let start = Instant::now();
    while !is_there() {
        assert!(start.elapsed() < Duration::from_secs(20), "no {what}");
        sleep(Duration::from_millis(5));
    }
}

#[test]
fn sound_and_picture_are_recorded_together() {
    let _alone = alone();
    let folder = tempfile::tempdir().unwrap();
    let equipment = Pretend::default();
    let mut studio = Studio::open(&equipment, &wish()).unwrap();
    studio.set_view_size((321, 180));
    wait_for("picture", || studio.view().is_some());
    assert_eq!(studio.view().unwrap().size(), (320, 180));
    assert_eq!(studio.size(), Some((640, 360)));
    assert_eq!(studio.elapsed(), None);

    studio.record(folder.path().join("Take")).unwrap();
    sleep(Duration::from_millis(2500));
    let elapsed = studio.elapsed().unwrap();
    assert!((2.4..3.5).contains(&elapsed), "{elapsed}");
    let finish = studio.finish().unwrap();
    assert_eq!(studio.elapsed(), None);
    let take = finish().unwrap();
    assert_eq!(studio.problem(), None);

    let info = probe(&take.path).unwrap();
    assert!(
        (info.duration - take.seconds).abs() < 0.05,
        "file {} s, take {} s",
        info.duration,
        take.seconds
    );
    assert!((take.seconds - elapsed).abs() < 0.3, "take {} s, elapsed {elapsed} s", take.seconds);
    let video = info.video.unwrap();
    assert_eq!((video.width, video.height), (640, 360));

    // The flash and the beep begin at the same time in the file too.
    let mut frames = FrameReader::open(&take.path).unwrap();
    let mut bright = |frame: u32| {
        let frame = frames.frame_at(f64::from(frame) / 30.0 + 0.01).unwrap();
        let (bytes, stride) = frame.plane(0);
        bytes[340 * stride + 630] > 180
    };
    let count = (take.seconds * 30.0) as u32;
    let seen: Vec<bool> = (0..count).map(&mut bright).collect();
    let flash = (1..seen.len()).find(|&i| seen[i] && !seen[i - 1]).unwrap() as f64 / 30.0;
    let mut samples = vec![[0.0; 2]; (take.seconds * f64::from(SAMPLE_RATE)) as usize];
    let mut reader = SoundReader::open(&take.path).unwrap();
    reader.read(0, &mut samples).unwrap();
    let parts = samples.chunks(240);
    let loud: Vec<bool> = parts
        .map(|part| part.iter().any(|s| s[0].abs() > 0.2))
        .collect();
    let beep = (1..loud.len()).find(|&i| loud[i] && !loud[i - 1]).unwrap() as f64 / 200.0;
    assert!((flash - beep).abs() < 0.035, "flash {flash}, beep {beep}");
}

#[test]
fn a_camera_on_its_side_is_turned() {
    let _alone = alone();
    let folder = tempfile::tempdir().unwrap();
    let turned = Wish {
        turn: Rotation::Clockwise90,
        microphone: None,
        ..wish()
    };
    let mut studio = Studio::open(&Pretend::default(), &turned).unwrap();
    wait_for("picture", || studio.is_ready());
    assert_eq!(studio.size(), Some((360, 640)));
    studio.record(folder.path().join("Take")).unwrap();
    sleep(Duration::from_millis(300));
    let take = studio.finish().unwrap()().unwrap();
    assert_eq!(take.size, Some((360, 640)));
    let info = probe(&take.path).unwrap();
    assert!(info.audio.is_none());
    // What was at the top left is at the top right now.
    let frame = FrameReader::open(&take.path)
        .unwrap()
        .frame_at(0.0)
        .unwrap();
    let (bytes, stride) = frame.plane(0);
    assert!(
        bytes[20 * stride + 340] > 225,
        "{}",
        bytes[20 * stride + 340]
    );
}

#[test]
fn only_sound_is_a_sound_file() {
    let _alone = alone();
    let folder = tempfile::tempdir().unwrap();
    let only_sound = Wish {
        camera: None,
        ..wish()
    };
    let mut studio = Studio::open(&Pretend::default(), &only_sound).unwrap();
    assert!(studio.is_ready());
    studio.record(folder.path().join("Take")).unwrap();
    sleep(Duration::from_millis(1200));
    assert!(studio.level().peak > 0.4);
    assert!(!studio.level().is_dead);
    let take = studio.finish().unwrap()().unwrap();
    let info = probe(&take.path).unwrap();
    assert!(info.video.is_none() && info.audio.is_some());
    assert!((info.duration - take.seconds).abs() < 0.01);
}

#[test]
fn a_microphone_that_is_off_is_noticed() {
    let _alone = alone();
    let equipment = Pretend::default();
    equipment.is_heard.store(false, Ordering::Relaxed);
    let only_sound = Wish {
        camera: None,
        ..wish()
    };
    let studio = Studio::open(&equipment, &only_sound).unwrap();
    assert!(!studio.level().is_dead);
    wait_for("warning", || studio.level().is_dead);
}

#[test]
fn closing_switches_everything_off_and_leaves_no_file() {
    let _alone = alone();
    let folder = tempfile::tempdir().unwrap();
    let equipment = Pretend::default();
    let mut studio = Studio::open(&equipment, &wish()).unwrap();
    wait_for("picture", || studio.is_ready());
    studio.record(folder.path().join("Take")).unwrap();
    sleep(Duration::from_millis(200));
    assert_eq!(Arc::strong_count(&equipment.running), 2);
    drop(studio);
    assert_eq!(Arc::strong_count(&equipment.running), 1);
    wait_for("empty folder", || {
        std::fs::read_dir(folder.path()).unwrap().count() == 0
    });
    let gone = Wish {
        microphone: Some("another".into()),
        ..wish()
    };
    assert!(Studio::open(&equipment, &gone).is_err());
}

/// Lists what is connected, which switches nothing on.
#[test]
#[ignore = "shows the cameras and microphones of this computer"]
fn list_devices() {
    let equipment = ave_capture::equipment();
    for kind in [Kind::Camera, Kind::Microphone] {
        for device in equipment.devices(kind) {
            println!("{kind:?}: {} {:?}", device.name, device.sizes);
        }
    }
}

/// Only says something about a release build.
#[test]
#[ignore = "takes a while and uses the whole computer"]
fn large_pictures_keep_up() {
    let _alone = alone();
    let folder = tempfile::tempdir().unwrap();
    let large = Wish {
        camera: Some(("pretend-camera".into(), (3840, 2160))),
        ..wish()
    };
    let mut studio = Studio::open(&Pretend::default(), &large).unwrap();
    studio.set_view_size((1280, 720));
    wait_for("picture", || studio.is_ready());
    studio.record(folder.path().join("Take")).unwrap();
    sleep(Duration::from_secs(8));
    assert_eq!(studio.problem(), None);
    let asked = Instant::now();
    let take = studio.finish().unwrap()().unwrap();
    println!(
        "{:.2} s, complete after {:?}",
        take.seconds,
        asked.elapsed()
    );
    assert!(asked.elapsed() < Duration::from_secs(1));
}

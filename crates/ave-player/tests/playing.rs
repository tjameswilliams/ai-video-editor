//! Plays small timelines without speakers and checks what is shown when.

use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, channel};
use std::thread::sleep;
use std::time::{Duration, Instant};

use ave_core::easing::Easing;
use ave_core::model::{Clip, Timeline, Track, Transition, TransitionKind};
use ave_media::{MediaWriter, OutputSettings, Quality, nv12_frame};
use ave_player::Player;
use tempfile::TempDir;

const SIZE: (u32, u32) = (64, 64);

/// 90 frames at 30 a second, in the colors `values` gives.
fn write_source(path: &Path, values: impl Fn(u8) -> [u8; 3]) {
    let settings = OutputSettings {
        width: SIZE.0,
        height: SIZE.1,
        frame_rate: (30, 1),
        quality: Quality::High,
        sound: false,
    };
    let mut writer = MediaWriter::create(path, &settings).unwrap();
    for i in 0..90 {
        let [y, u, v] = values(i);
        let mut frame = nv12_frame(SIZE.0, SIZE.1);
        frame.data_mut(0).fill(y);
        for pair in frame.data_mut(1).as_chunks_mut::<2>().0 {
            pair.copy_from_slice(&[u, v]);
        }
        writer.write_frame(&mut frame).unwrap();
    }
    writer.finish().unwrap();
}

fn clip(id: &str, start: f64, from: f64, to: f64) -> Clip {
    Clip {
        id: id.into(),
        file: "a.mp4".into(),
        start,
        media_duration: 3.0,
        trim_start: from,
        trim_end: to,
        ..Clip::default()
    }
}

fn timeline(clips: Vec<Clip>) -> Timeline {
    Timeline {
        width: SIZE.0,
        height: SIZE.1,
        tracks: vec![Track {
            clips,
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

struct Test {
    player: Player,
    woken: Receiver<()>,
    _folder: TempDir,
}

impl Test {
    fn new(timeline: Timeline) -> Self {
        Self::with_colors(timeline, |i| [20 + 2 * i, 128, 128])
    }

    fn with_colors(timeline: Timeline, values: impl Fn(u8) -> [u8; 3]) -> Self {
        let folder = TempDir::new().unwrap();
        write_source(&folder.path().join("a.mp4"), values);
        let media = folder.path().to_owned();
        let (send, woken) = channel();
        let wake = move || {
            let _ = send.send(());
        };
        let player =
            Player::new_silent(Arc::new(timeline), SIZE, move |file| media.join(file), wake);
        let test = Self {
            player,
            woken,
            _folder: folder,
        };
        test.wait();
        test
    }

    fn wait(&self) {
        let patience = Duration::from_secs(10);
        self.woken.recv_timeout(patience).expect("nothing happened");
    }

    fn seek(&self, time: f64) -> i32 {
        self.player.seek(time);
        self.wait();
        self.shown()
    }

    /// Which source frame is on screen, from its brightness. Black is below 0.
    fn shown(&self) -> i32 {
        let [y, ..] = self.player.frame().unwrap().values_at(30, 30);
        ((f64::from(y) * 219.0 / 255.0 + 16.0 - 20.0) / 2.0).round() as i32
    }

    /// Watches until playback stops. Returns each different frame once.
    fn watch(&self) -> Vec<i32> {
        let mut seen = vec![];
        let begun = Instant::now();
        while self.player.is_playing() {
            let frame = self.shown();
            if seen.last() != Some(&frame) {
                seen.push(frame);
            }
            assert!(begun.elapsed() < Duration::from_secs(20), "never ends");
            sleep(Duration::from_millis(2));
        }
        seen
    }
}

fn near(a: i32, b: i32) -> bool {
    (a - b).abs() <= 1
}

#[test]
fn the_frame_under_the_playhead_is_shown() {
    let test = Test::new(timeline(vec![
        clip("a", 0.0, 0.0, 1.0),
        clip("b", 1.5, 2.0, 3.0),
    ]));
    assert!(near(test.shown(), 0));
    assert!(near(test.seek(0.5), 15));
    assert!(near(test.seek(0.99), 29));
    assert!(test.seek(1.2) < 0, "the gap is black");
    assert!(near(test.seek(1.5), 60));
    assert!(near(test.seek(0.1), 3));
    assert!(near(test.seek(100.0), 89), "the end shows the last frame");
    assert_eq!(test.player.position(), 2.5);
}

#[test]
fn every_frame_plays_once_in_order_over_cuts_and_crossfades() {
    let mut timeline = timeline(vec![
        clip("a", 0.0, 0.0, 1.0),
        clip("b", 1.0, 1.0, 2.0),
        // Both show the same source frames while they overlap.
        clip("c", 1.5, 1.5, 3.0),
    ]);
    timeline.tracks[0].transitions.push(Transition {
        from: "b".into(),
        to: "c".into(),
        kind: TransitionKind::Crossfade,
        easing: Easing::Linear,
    });
    let test = Test::new(timeline);
    let begun = Instant::now();
    test.player.play();
    let seen = test.watch();
    let took = begun.elapsed().as_secs_f64();
    assert!(seen.is_sorted(), "{seen:?}");
    assert!((3.0..3.6).contains(&took), "took {took}");
    // Compression changes brightness a little, so a few look alike.
    let stats = test.player.stats();
    assert_eq!((stats.shown, stats.late), (90, 0));
    assert!(
        seen.len() > 80 && near(seen[seen.len() - 1], 89),
        "{seen:?}"
    );
    assert_eq!(test.player.position(), 3.0);

    test.player.play();
    sleep(Duration::from_millis(300));
    let again = test.player.position();
    assert!(again > 0.0 && again < 1.0, "starts over, not at {again}");
}

#[test]
fn pausing_jumping_and_editing_keep_the_playhead() {
    let whole = timeline(vec![clip("a", 0.0, 0.0, 3.0)]);
    let test = Test::new(whole.clone());
    test.player.play();
    sleep(Duration::from_millis(400));
    test.player.seek(2.0);
    assert!(test.player.is_playing());
    sleep(Duration::from_millis(300));
    let at = test.player.position();
    assert!((2.0..2.4).contains(&at), "{at}");

    let mut faded = whole.clone();
    faded.tracks[0].visible = false;
    test.player.set_timeline(Arc::new(faded));
    let at = test.player.position();
    assert!(test.player.is_playing() && (2.0..2.5).contains(&at), "{at}");
    sleep(Duration::from_millis(200));
    assert!(test.shown() < 0, "the hidden track is black");

    test.player.pause();
    test.wait();
    let at = test.player.position();
    sleep(Duration::from_millis(100));
    assert_eq!(test.player.position(), at);

    // A shorter timeline pulls the playhead in.
    test.player
        .set_timeline(Arc::new(timeline(vec![clip("a", 0.0, 0.0, 1.0)])));
    test.wait();
    assert_eq!(test.player.position(), 1.0);
    assert!(near(test.shown(), 29));
}

#[test]
fn many_jumps_end_on_the_last_one() {
    let test = Test::new(timeline(vec![clip("a", 0.0, 0.0, 3.0)]));
    for i in 0..200 {
        test.player.seek(f64::from(i * 7 % 90) / 30.0);
    }
    test.player.seek(2.0);
    let begun = Instant::now();
    while !near(test.shown(), 60) {
        assert!(begun.elapsed() < Duration::from_secs(5));
        sleep(Duration::from_millis(5));
    }
    sleep(Duration::from_millis(100));
    assert!(near(test.shown(), 60));
}

#[test]
fn a_missing_file_is_reported_and_the_rest_plays() {
    let mut missing = clip("b", 0.5, 0.0, 0.5);
    missing.file = "gone.mp4".into();
    let test = Test::new(timeline(vec![clip("a", 0.0, 0.0, 0.5), missing]));
    assert!(test.player.problems().is_empty());
    assert!(test.seek(0.7) < 0);
    let problems = test.player.problems();
    assert!(problems[0].contains("gone.mp4"), "{problems:?}");
    test.seek(0.0);
    assert!(test.player.problems().is_empty());
    test.player.play();
    let seen = test.watch();
    assert!(seen.len() > 10 && *seen.last().unwrap() < 0, "{seen:?}");
}

#[test]
fn a_new_size_is_drawn_at_once() {
    let test = Test::new(timeline(vec![clip("a", 0.0, 1.0, 2.0)]));
    test.player.set_size((101, 33));
    test.wait();
    assert_eq!(test.player.frame().unwrap().size(), (100, 32));
}

#[test]
fn colors_are_made_for_a_display_p3_window() {
    // Pure red and a mid gray, in the BT.709 values video files store.
    let red = Test::with_colors(timeline(vec![clip("a", 0.0, 0.0, 1.0)]), |_| [63, 102, 240]);
    let [y, u, v] = red.player.frame().unwrap().values_at(30, 30);
    // That red is (0.917, 0.200, 0.139) in Display P3.
    let (r, g, b) = (0.917, 0.200, 0.139);
    let luma = 0.299 * r + 0.587 * g + 0.114 * b;
    let want = [luma, 0.5 + (b - luma) / 1.772, 0.5 + (r - luma) / 1.402];
    for (got, want) in [y, u, v].into_iter().zip(want) {
        assert!((f64::from(got) - want * 255.0).abs() < 3.0, "{y} {u} {v}");
    }
    let gray = Test::with_colors(timeline(vec![clip("a", 0.0, 0.0, 1.0)]), |_| {
        [126, 128, 128]
    });
    let [y, u, v] = gray.player.frame().unwrap().values_at(30, 30);
    assert!(y.abs_diff(128) <= 1 && u.abs_diff(128) <= 1 && v.abs_diff(128) <= 1);
}

#[test]
fn short_clips_next_to_long_ones_never_stall() {
    // Far more files are coming up than are on screen, and the long clips wait
    // open while many short ones come and go.
    let track = |t: usize, length: f64| Track {
        clips: (0..(3.0 / length).round() as u32)
            .map(|i| {
                let at = f64::from(i) * length;
                clip(&format!("{t}-{i}"), at, at, at + length)
            })
            .collect(),
        ..Track::default()
    };
    let mixed = Timeline {
        width: SIZE.0,
        height: SIZE.1,
        tracks: vec![track(0, 1.0), track(1, 0.1), track(2, 0.1)],
        ..Timeline::default()
    };
    let test = Test::new(mixed);
    test.player.play();
    let seen = test.watch();
    assert!(seen.is_sorted(), "{seen:?}");
    assert!(near(*seen.last().unwrap(), 89), "{seen:?}");
    // And the player still answers.
    test.player.seek(0.5);
    let begun = Instant::now();
    while !near(test.shown(), 15) {
        assert!(begun.elapsed() < Duration::from_secs(5), "it is stuck");
        sleep(Duration::from_millis(5));
    }
}

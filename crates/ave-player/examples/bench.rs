//! Measures playback and jumping around without a window.
//!
//! cargo run --release -p ave-player --example bench -- <timeline.json> <media folder> [width height] [seconds]

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

use ave_core::model::Timeline;
use ave_player::Player;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [file, media, rest @ ..] = args.as_slice() else {
        panic!("give a timeline and a media folder");
    };
    let number = |i: usize, default: u32| rest.get(i).map_or(default, |v| v.parse().unwrap());
    let timeline: Timeline = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let timeline = Arc::new(timeline);
    let duration = timeline.duration();
    let size = (
        number(0, timeline.width as u32),
        number(1, timeline.height as u32),
    );
    let media = PathBuf::from(media);
    let (send, woken) = channel();
    let begun = Instant::now();
    let player = Player::new(
        timeline,
        size,
        move |f| media.join(f),
        move || {
            let _ = send.send(());
        },
    );
    woken.recv().unwrap();
    println!("first picture after {:.0?}", begun.elapsed());

    let mut times = Vec::new();
    for i in 1..=20 {
        let before = Instant::now();
        player.seek(duration * (f64::from(i) * 0.618).fract());
        woken.recv().unwrap();
        times.push(before.elapsed());
    }
    times.sort();
    println!("jumps: middle {:.0?}, slowest {:.0?}", times[10], times[19]);
    let (mut slowest, from) = (Duration::ZERO, duration * 0.3);
    player.seek(from);
    woken.recv().unwrap();
    let before = Instant::now();
    for i in 1..=60 {
        let one = Instant::now();
        player.seek(from + f64::from(i) / 30.0);
        woken.recv().unwrap();
        slowest = slowest.max(one.elapsed());
    }
    println!(
        "stepping forwards: {:.1?} a frame, slowest {slowest:.0?}",
        before.elapsed() / 60
    );
    let before = Instant::now();
    for i in (0..60).rev() {
        player.seek(from + f64::from(i) / 30.0);
        woken.recv().unwrap();
    }
    println!("stepping backwards: {:.1?} a frame", before.elapsed() / 60);

    player.seek(0.0);
    let seconds = f64::from(number(2, 15)).min(duration);
    let before = Instant::now();
    player.play();
    while player.position() <= 0.0 {
        std::thread::sleep(Duration::from_millis(1));
    }
    println!("sound starts {:.0?} after pressing play", before.elapsed());
    let begun = Instant::now();
    while player.is_playing() && player.position() < seconds {
        player.frame();
        std::thread::sleep(Duration::from_millis(2));
    }
    let (heard, real) = (player.position(), begun.elapsed().as_secs_f64());
    println!("played {heard:.2} s in {real:.2} s: {:?}", player.stats());
    for problem in player.problems() {
        println!("problem: {problem}");
    }
}

use ave_core::edit::EditError;
use ave_core::effects::{EffectKind, EffectOwner, EffectWindow};
use ave_core::hotspots::{Change, Hotspot, HotspotKind};
use ave_core::model::{Clip, Placement, Rotation, Timeline, Track};
use ave_core::plan::PreparedTimeline;
use ave_core::sharp::{SharpCopy, SharpFile};
use ave_core::zoom::{Zoom, ZoomView, to_shown, to_source_frame};

fn timeline(clip: Clip) -> Timeline {
    Timeline {
        tracks: vec![Track {
            id: "track".into(),
            clips: vec![Clip {
                id: "a".into(),
                file: "a.mp4".into(),
                ..clip
            }],
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

fn clip() -> Clip {
    Clip {
        media_duration: 60.0,
        trim_end: 60.0,
        ..Clip::default()
    }
}

fn click(time: f64, x: f64, y: f64) -> Hotspot {
    Hotspot::new(HotspotKind::Click, time, (x, y))
}

fn with(clip: Clip, hotspots: Vec<Hotspot>) -> Clip {
    Clip { hotspots, ..clip }
}

/// Start, end, scale, x and y of the zooms from hotspots.
fn zooms(clip: &Clip) -> Vec<[f64; 5]> {
    let round = |v: f64| (v * 1e6).round() / 1e6;
    let all = clip.hotspot_zooms().into_iter().map(|z| z.zoom);
    all.map(|z| [z.start, z.end, z.scale, z.x, z.y].map(round))
        .collect()
}

fn view(timeline: &Timeline, time: f64) -> ZoomView {
    let prepared = PreparedTimeline::new(timeline);
    let plan = prepared.frame_at(time);
    plan.layers[0].pictures().next().unwrap().zoom
}

fn zoom(start: f64, end: f64) -> Zoom {
    Zoom {
        start,
        end,
        ramp_in: 0.3,
        ramp_out: 0.3,
        x: 30.0,
        y: 40.0,
        scale: 3.0,
        easing: Default::default(),
        track: None,
    }
}

#[test]
fn a_hotspot_makes_a_zoom() {
    let one = with(clip(), vec![click(5.0, 70.0, 20.0)]);
    assert_eq!(zooms(&one), [[4.5, 8.0, 2.3, 70.0, 20.0]]);
    let t = timeline(one);
    assert_eq!(view(&t, 4.0), ZoomView::NONE);
    assert_eq!(view(&t, 6.0).scale, 2.3);
    assert_eq!(view(&t, 6.0).x, 70.0);

    let mut off = click(5.0, 70.0, 20.0);
    off.off = true;
    assert_eq!(zooms(&with(clip(), vec![off])), [] as [[f64; 5]; 0]);
}

#[test]
fn close_hotspots_share_a_zoom_that_shows_both() {
    // A gap of 2 seconds is too short to go out and in again.
    let near = with(
        clip(),
        vec![click(5.0, 30.0, 30.0), click(10.5, 40.0, 30.0)],
    );
    assert_eq!(zooms(&near), [[4.5, 13.5, 2.3, 35.0, 30.0]]);
    assert_eq!(near.hotspot_zooms()[0].hotspots, [0, 1]);

    let apart = with(
        clip(),
        vec![click(5.0, 30.0, 30.0), click(12.0, 40.0, 30.0)],
    );
    assert_eq!(zooms(&apart).len(), 2);

    // The wider of two kinds wins.
    let scroll = Hotspot::new(HotspotKind::Scroll, 6.0, (30.0, 30.0));
    let mixed = with(clip(), vec![click(5.0, 30.0, 30.0), scroll]);
    assert_eq!(zooms(&mixed)[0][2], 1.4);

    // At the usual closeness neither of these would be in view.
    let far = with(clip(), vec![click(5.0, 10.0, 50.0), click(6.0, 50.0, 50.0)]);
    let [_, _, scale, x, _] = zooms(&far)[0];
    assert_eq!(x, 30.0);
    let half = 50.0 / scale;
    assert!((27.9..=28.1).contains(&half), "{scale}");
}

#[test]
fn hotspots_that_do_not_fit_take_turns() {
    // Together they would hardly be any closer.
    let spots = vec![
        click(5.0, 10.0, 10.0),
        click(7.0, 90.0, 90.0),
        click(7.2, 10.0, 90.0),
    ];
    let clip = with(clip(), spots);
    let zooms = zooms(&clip);
    assert_eq!(zooms[0], [4.5, 6.5, 2.3, 10.0, 10.0]);
    assert_eq!(zooms[1], [6.5, 8.0, 2.3, 90.0, 90.0]);
    assert_eq!(zooms[2][0], 8.0);
    assert!((zooms[2][1] - 10.2).abs() < 1e-9 && zooms.len() == 3);

    // One after the other does not make it wider and wider either.
    let walk = (0..8).map(|i| click(5.0 + 3.0 * f64::from(i), 12.0 * f64::from(i), 50.0));
    let walk = with(clip.clone(), walk.collect());
    let scales = walk.hotspot_zooms().into_iter().map(|z| z.zoom.scale);
    assert!(scales.into_iter().all(|s| s >= 2.3 * 0.75));
}

#[test]
fn hotspots_stay_on_the_footage() {
    let spot = || vec![click(20.0, 70.0, 20.0)];
    let trimmed = Clip {
        trim_start: 10.0,
        ..with(clip(), spot())
    };
    assert_eq!(zooms(&trimmed), [[9.5, 13.0, 2.3, 70.0, 20.0]]);
    // The zoom lasts as long, however fast the clip plays.
    let fast = Clip {
        speed: 2.0,
        ..trimmed.clone()
    };
    assert_eq!(zooms(&fast), [[4.5, 8.0, 2.3, 70.0, 20.0]]);
    let backwards = Clip {
        reverse: true,
        trim_end: 30.0,
        ..trimmed.clone()
    };
    assert_eq!(zooms(&backwards), [[9.5, 13.0, 2.3, 70.0, 20.0]]);
    let turned = Clip {
        flip_h: true,
        rotation: Rotation::Clockwise90,
        ..trimmed
    };
    assert_eq!(zooms(&turned)[0][3..], [80.0, 30.0]);
}

#[test]
fn places_are_turned_back_and_forth() {
    use Rotation::*;
    for rotation in [None, Clockwise90, Half, Clockwise270] {
        for (flip_h, flip_v) in [(false, false), (true, false), (false, true), (true, true)] {
            let clip = Clip {
                rotation,
                flip_h,
                flip_v,
                ..clip()
            };
            let there = to_shown((10.0, 30.0), &clip);
            assert_eq!(to_source_frame(there, &clip), (10.0, 30.0));
        }
    }
}

#[test]
fn cutting_a_clip_keeps_how_its_hotspots_look() {
    for speed in [1.0, 2.0] {
        let hotspots = vec![click(10.0, 70.0, 20.0), click(14.0, 60.0, 30.0)];
        let whole = timeline(Clip {
            speed,
            ..with(clip(), hotspots)
        });
        let times: Vec<f64> = (0..300).map(|i| f64::from(i) * 0.1 + 0.05).collect();
        let before: Vec<_> = times.iter().map(|t| view(&whole, *t)).collect();
        // In a zoom, on a hotspot, and between the two.
        for cut in [5.0, 7.0, 10.0, 12.0] {
            let mut halves = whole.clone();
            halves.split("a", cut).unwrap();
            for (time, before) in times.iter().zip(&before) {
                let after = view(&halves, *time);
                let same = (after.scale - before.scale).abs() < 1e-6
                    && (after.x - before.x).abs() < 1e-6
                    && (after.y - before.y).abs() < 1e-6;
                assert!(same, "cut at {cut}, {time}: {before:?} {after:?}");
            }
        }
    }
}

#[test]
fn zooms_by_hand_go_first() {
    let mut own = with(clip(), vec![click(5.0, 70.0, 20.0)]);
    own.zooms = vec![zoom(3.0, 6.0)];
    assert_eq!(zooms(&own)[0][..2], [6.0, 8.0]);
    own.zooms = vec![zoom(3.0, 7.5)];
    assert_eq!(zooms(&own).len(), 0);
    own.zooms = vec![zoom(5.0, 5.5)];
    assert_eq!(zooms(&own)[0][..2], [5.5, 8.0]);
    assert_eq!(own.all_zooms().len(), 2);
}

#[test]
fn hotspots_are_checked_and_kept_in_order() {
    let mut t = timeline(Clip {
        trim_start: 2.0,
        trim_end: 30.0,
        ..clip()
    });
    assert_eq!(t.add_hotspot("a", click(9.0, 1.0, 1.0)), Ok(0));
    assert_eq!(t.add_hotspot("a", click(4.0, 2.0, 1.0)), Ok(0));
    let outside = t.add_hotspot("a", click(1.0, 1.0, 1.0));
    assert_eq!(outside, Err(EditError::OutsideClip));
    let off_screen = t.add_hotspot("a", click(5.0, 101.0, 1.0));
    assert_eq!(off_screen, Err(EditError::InvalidValue));
    let mut later = t.clip("a").unwrap().hotspots[0].clone();
    later.time = 20.0;
    assert_eq!(t.set_hotspot("a", 0, later), Ok(1));
    let xs = |t: &Timeline| -> Vec<f64> {
        let spots = t.clip("a").unwrap().hotspots.iter();
        spots.map(|h| h.x).collect()
    };
    assert_eq!(xs(&t), [1.0, 2.0]);
    t.remove_hotspot("a", 0).unwrap();
    assert_eq!(xs(&t), [2.0]);
    assert_eq!(t.remove_hotspot("a", 1), Err(EditError::HotspotNotFound));
}

#[test]
fn a_held_frame_keeps_the_zoom_of_a_hotspot() {
    let mut t = timeline(with(clip(), vec![click(5.0, 70.0, 20.0)]));
    let before = view(&t, 6.0);
    t.freeze_frame("a", 6.0, 2.0).unwrap();
    assert_eq!(view(&t, 7.0), before);
    let held = t.tracks[0].clips.iter().find(|c| c.freeze_at.is_some());
    assert!(held.unwrap().hotspots.is_empty());
}

fn sharpened(t: &mut Timeline, of: &Zoom, lengths: &[f64]) {
    let part = t.zoomed_part("a", of).unwrap();
    let files = lengths.iter().enumerate().map(|(i, duration)| SharpFile {
        file: format!("sharp-{i}.mp4"),
        duration: *duration,
    });
    let copy = SharpCopy {
        files: files.collect(),
        delay: 0.0,
        width: 1920,
        height: 1080,
        of: part.key,
    };
    t.add_sharp_copy("a", copy).unwrap();
}

/// The file drawn at a time, where in it, and how far it is zoomed.
fn drawn(t: &Timeline, time: f64) -> (String, f64, f64) {
    let prepared = PreparedTimeline::new(t);
    let plan = prepared.frame_at(time);
    let picture = plan.layers[0].pictures().next().unwrap();
    let at = (picture.source_time * 100.0).round() / 100.0;
    (
        picture.reel().file.clone(),
        at,
        picture.zoom_to_draw().scale,
    )
}

#[test]
fn a_sharper_copy_stands_in_while_the_zoom_plays() {
    let mut t = timeline(Clip {
        start: 10.0,
        trim_start: 3.0,
        zooms: vec![zoom(4.0, 9.0)],
        placement: Placement {
            width: 50.0,
            ..Placement::FULL
        },
        ..clip()
    });
    let of = t.clip("a").unwrap().zooms[0].clone();
    let part = t.zoomed_part("a", &of).unwrap().clip;
    assert_eq!(
        (part.start, part.trim_start, part.trim_end),
        (0.0, 7.0, 12.0)
    );
    assert_eq!((part.zooms[0].start, part.zooms[0].end), (0.0, 5.0));
    assert_eq!(part.placement, Placement::FULL);

    sharpened(&mut t, &of, &[2.5, 2.5]);
    assert_eq!(drawn(&t, 13.9).0, "a.mp4");
    assert_eq!(drawn(&t, 14.0), ("sharp-0.mp4".into(), 0.01, 1.0));
    assert_eq!(drawn(&t, 17.0), ("sharp-1.mp4".into(), 0.51, 1.0));
    assert_eq!(drawn(&t, 19.0).0, "a.mp4");
    let prepared = PreparedTimeline::new(&t);
    let reels: Vec<_> = prepared.reels().map(|c| (c.start, c.end())).collect();
    assert_eq!(reels, [(10.0, 67.0), (14.0, 16.5), (16.5, 19.0)]);
    assert_eq!(prepared.reels().nth(1).unwrap().placement.width, 50.0);
}

#[test]
fn a_copy_is_used_only_for_what_it_was_made_of() {
    let mut t = timeline(Clip {
        zooms: vec![zoom(4.0, 9.0)],
        ..clip()
    });
    let of = t.clip("a").unwrap().zooms[0].clone();
    sharpened(&mut t, &of, &[5.0]);
    let sharp = |t: &Timeline| drawn(t, t.tracks[0].clips[0].start + 6.0).0 == "sharp-0.mp4";
    let trial = |change: &dyn Fn(&mut Timeline)| {
        let mut t = t.clone();
        change(&mut t);
        sharp(&t)
    };
    // These do not change what is in the copy.
    assert!(trial(&|t| t.tracks[0].clips[0].start = 3.1));
    assert!(trial(&|t| t.tracks[0].clips[0].volume = 0.5));
    assert!(trial(&|t| t.tracks[0].clips[0].placement.width = 30.0));
    let owner = EffectOwner::Clip("a".into());
    let grade = |t: &mut Timeline| {
        t.set_effects(&owner, |e| e.look.enabled = true).unwrap();
    };
    assert!(trial(&grade));
    // A cut before the zoom leaves it alone.
    let mut halves = t.clone();
    halves.split("a", 2.0).unwrap();
    assert_eq!(drawn(&halves, 6.0).0, "sharp-0.mp4");

    // These do.
    assert!(!trial(&|t| t.tracks[0].clips[0].zooms[0].scale = 2.0));
    assert!(!trial(&|t| t.tracks[0].clips[0].flip_h = true));
    assert!(!trial(&|t| t.tracks[0].clips[0].speed = 1.1));
    let hide = |t: &mut Timeline| {
        t.set_effects(&owner, |e| e.region.enabled = true).unwrap();
    };
    assert!(!trial(&hide));

    // It comes back with the zoom it was made of.
    let mut changed = t.clone();
    let mut wide = of.clone();
    wide.scale = 2.0;
    changed.set_zoom("a", 0, wide).unwrap();
    assert!(
        changed
            .sharp_copy("a", &changed.clip("a").unwrap().zooms[0])
            .is_none()
    );
    changed.set_zoom("a", 0, of.clone()).unwrap();
    assert!(sharp(&changed));
    changed.remove_sharp_copy("a", &of).unwrap();
    assert!(!sharp(&changed));
}

#[test]
fn a_hidden_region_is_in_the_copy_and_not_drawn_again() {
    let mut t = timeline(Clip {
        start: 1.0,
        zooms: vec![zoom(4.0, 9.0)],
        ..clip()
    });
    let track = EffectOwner::Track("track".into());
    let both = |e: &mut ave_core::effects::Effects| {
        e.region.enabled = true;
        e.look.enabled = true;
    };
    t.set_effects(&track, both).unwrap();
    let window = |start, end| EffectWindow {
        effect: EffectKind::Region,
        start,
        end,
        ramp_in: 0.0,
        ramp_out: 0.0,
        easing: Default::default(),
    };
    t.add_effect_window(&track, window(6.0, 8.0)).unwrap();
    let of = t.clip("a").unwrap().zooms[0].clone();
    let part = t.zoomed_part("a", &of).unwrap().clip;
    assert!(part.effects.is_enabled(EffectKind::Region));
    assert!(!part.effects.is_enabled(EffectKind::Look));
    let of_part = &part.effect_windows[0];
    assert_eq!((of_part.start, of_part.end), (1.0, 3.0));

    sharpened(&mut t, &of, &[5.0]);
    let prepared = PreparedTimeline::new(&t);
    let effects = |time: f64| -> Vec<EffectKind> {
        let plan = prepared.frame_at(time);
        let picture = plan.layers[0].pictures().next().unwrap();
        picture.active_effects.iter().map(|(k, _)| *k).collect()
    };
    assert_eq!(effects(7.0), [EffectKind::Look]);

    // Outside the zoom, the region says nothing about the copy.
    t.remove_effect_window(&track, 0).unwrap();
    t.add_effect_window(&track, window(20.0, 30.0)).unwrap();
    let part = t.zoomed_part("a", &of).unwrap().clip;
    assert!(!part.effects.is_enabled(EffectKind::Region));
    assert!(part.effect_windows.is_empty());
}

#[test]
fn clips_with_changing_speed_cannot_be_sharpened() {
    let mut t = timeline(Clip {
        speed: 2.0,
        speed_ramp_in: 1.0,
        zooms: vec![zoom(4.0, 9.0)],
        ..clip()
    });
    let of = t.clip("a").unwrap().zooms[0].clone();
    assert!(t.zoomed_part("a", &of).is_none());
    t.tracks[0].clips[0].speed_ramp_in = 0.0;
    assert!(t.zoomed_part("a", &of).is_some());
}

/// Nothing but the given changes, by their number.
fn changes(count: usize, some: &[(usize, Change)]) -> Vec<Change> {
    let mut all = vec![Change::default(); count];
    for (i, change) in some {
        all[*i] = *change;
    }
    all
}

fn spot(x: f64, y: f64) -> Change {
    Change {
        x,
        y,
        share: 0.01,
        rows: 0.05,
        width: 8.0,
        height: 8.0,
    }
}

const PAGE: Change = Change {
    x: 50.0,
    y: 50.0,
    share: 0.5,
    rows: 0.9,
    width: 100.0,
    height: 100.0,
};

/// Kind, seconds in the file, x and y.
fn found(clip: &Clip, changes: &[Change]) -> Vec<(HotspotKind, f64, f64, f64)> {
    let all = clip.find_hotspots(changes).into_iter();
    all.map(|h| (h.kind, h.time, h.x, h.y)).collect()
}

#[test]
fn clicks_typing_and_scrolling_are_told_apart() {
    let mut some = vec![(4, spot(20.0, 30.0)), (5, spot(22.0, 30.0))];
    some.extend((20..28).map(|i| (i, spot(60.0, 70.0))));
    some.extend((40..44).map(|i| (i, PAGE)));
    // Another page, and something too small to matter.
    some.push((60, PAGE));
    let mut tiny = spot(10.0, 10.0);
    tiny.share = 0.0005;
    some.push((70, tiny));
    let changes = changes(100, &some);
    let clip = clip();
    assert_eq!(clip.looks().len(), 121);
    let all = found(&clip, &changes);
    assert_eq!(
        all,
        [
            (HotspotKind::Click, 2.0, 21.0, 30.0),
            (HotspotKind::Typing, 10.0, 60.0, 70.0),
            (HotspotKind::Scroll, 20.0, 50.0, 50.0),
        ]
    );
    // Typing for 4 seconds is in view until a while after.
    assert_eq!(clip.find_hotspots(&changes)[1].after, 5.5);

    // Two places at once are two events.
    let jump = changes_at_two_places();
    assert_eq!(found(&clip, &jump).len(), 2);
}

#[test]
fn small_letters_are_typing_when_they_follow_each_other() {
    let letters = |x: f64, y: f64| Change {
        x,
        y,
        share: 0.0002,
        rows: 0.0,
        width: 3.0,
        height: 2.0,
    };
    // With a pause, and a letter that is taken back.
    let typed = [(10, 30.0), (11, 32.5), (13, 35.0), (14, 34.0), (15, 38.0)];
    let mut some: Vec<_> = typed.map(|(i, x)| (i, letters(x, 20.0))).into();
    // A cursor that blinks, and a pointer that moves.
    some.extend((20..30).map(|i| (i, letters(60.0, 50.0))));
    some.extend((35..40).map(|i| (i, letters(10.0 + i as f64, 2.0 * i as f64))));
    let found = found(&clip(), &changes(80, &some));
    assert_eq!(found, [(HotspotKind::Typing, 5.0, 34.0, 20.0)]);
}

fn changes_at_two_places() -> Vec<Change> {
    changes(50, &[(4, spot(20.0, 30.0)), (5, spot(80.0, 30.0))])
}

#[test]
fn hotspots_are_found_on_the_footage() {
    let click = changes(20, &[(4, spot(20.0, 30.0))]);
    let fast = Clip {
        trim_start: 10.0,
        speed: 2.0,
        ..clip()
    };
    assert_eq!(fast.looks()[..3], [10.0, 11.0, 12.0]);
    assert_eq!(found(&fast, &click)[0].1, 14.0);
    let backwards = Clip {
        reverse: true,
        ..clip()
    };
    assert_eq!(found(&backwards, &click)[0].1, 58.0);
    let mut with_one = clip();
    with_one.hotspots = clip().find_hotspots(&click);
    assert!(with_one.has_hotspot_near(&with_one.hotspots[0]));
}

#[test]
fn films_have_no_clicks() {
    let film = vec![PAGE; 60];
    assert_eq!(found(&clip(), &film), []);
}

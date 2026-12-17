//! Graphics: adding, changing and copying them, and how they come and go.

use ave_core::clipboard::InTheWay;
use ave_core::edit::{Edge, EditError};
use ave_core::model::{Clip, Overlay, Placement, Timeline, Track, TrackKind};
use ave_core::overlays::{Motion, MotionKind, Pose};
use ave_core::plan::{Layer, PreparedTimeline};

fn title(start: f64, end: f64) -> Overlay {
    Overlay {
        component: "text.basic".into(),
        start,
        end,
        ..Overlay::default()
    }
}

fn with_video() -> Timeline {
    let clip = Clip {
        id: "v".into(),
        media_duration: 20.0,
        trim_end: 20.0,
        ..Clip::default()
    };
    Timeline {
        tracks: vec![Track {
            id: "video".into(),
            clips: vec![clip],
            ..Track::default()
        }],
        ..Timeline::default()
    }
}

fn motion(kind: MotionKind, seconds: f64) -> Motion {
    Motion { kind, seconds }
}

#[test]
fn new_graphics_go_in_front_where_there_is_room() {
    let mut t = with_video();
    let first = t.add_overlay(title(1.0, 5.0)).unwrap();
    assert_eq!(t.tracks[0].kind, TrackKind::Graphics);
    assert_eq!(t.tracks[1].id, "video");
    // After the first there is room on the same track, at the same time not.
    t.add_overlay(title(5.0, 7.0)).unwrap();
    assert_eq!(t.tracks.len(), 2);
    let over = t.add_overlay(title(4.0, 6.0)).unwrap();
    assert_eq!(t.tracks.len(), 3);
    assert_eq!(t.tracks[0].overlays[0].id, over);
    assert_eq!(t.tracks[1].overlays[0].id, first);
    assert_eq!(t.tracks[0].name, "Graphics 2");

    // A locked or hidden track takes nothing new.
    t.tracks[0].locked = true;
    t.tracks[1].visible = false;
    t.add_overlay(title(50.0, 51.0)).unwrap();
    assert_eq!(t.tracks.len(), 4);
}

#[test]
fn graphics_move_and_trim_within_limits() {
    let mut t = with_video();
    let id = t.add_overlay(title(2.0, 5.0)).unwrap();
    assert_eq!(t.move_overlay(&id, -3.0, None), Ok(0.0));
    assert_eq!(t.overlay(&id).unwrap().end, 3.0);
    assert_eq!(t.trim_overlay(&id, Edge::End, -5.0), Ok(0.1));
    assert_eq!(t.trim_overlay(&id, Edge::End, 8.0), Ok(8.0));
    assert_eq!(t.trim_overlay(&id, Edge::Start, 1.0), Ok(1.0));

    let other = t.add_track(TrackKind::Graphics, "Other");
    t.move_overlay(&id, 4.0, Some(&other)).unwrap();
    assert!(t.tracks[0].overlays.is_empty());
    assert_eq!(t.tracks[2].overlays[0].start, 4.0);
    let wrong = t.move_overlay(&id, 4.0, Some("video"));
    assert_eq!(wrong, Err(EditError::WrongTrackKind));

    t.tracks[2].locked = true;
    let locked = Err(EditError::TrackLocked);
    assert_eq!(t.move_overlay(&id, 0.0, None), locked);
    assert_eq!(t.trim_overlay(&id, Edge::End, 9.0), locked);
    assert_eq!(t.delete(&[&id]), Err(EditError::TrackLocked));
    t.tracks[2].locked = false;
    t.delete(&[&id]).unwrap();
    assert_eq!(t.overlay(&id), None);
    let gone = Err(EditError::GraphicNotFound);
    assert_eq!(t.move_overlay(&id, 0.0, None), gone);
}

#[test]
fn impossible_changes_are_refused_and_change_nothing() {
    let mut t = with_video();
    let id = t.add_overlay(title(2.0, 5.0)).unwrap();
    let before = t.clone();
    let wrong: [fn(&mut Overlay); 6] = [
        |o| o.opacity = 1.5,
        |o| o.rotation = f64::NAN,
        |o| o.end = o.start,
        |o| o.start = -1.0,
        |o| o.enter.seconds = 100.0,
        |o| o.placement.width = 0.0,
    ];
    for change in wrong {
        assert_eq!(t.change_overlay(&id, change), Err(EditError::InvalidValue));
    }
    assert_eq!(t, before);
    t.change_overlay(&id, |o| {
        o.id = "other".into();
        o.rotation = 45.0;
    })
    .unwrap();
    assert_eq!(t.overlay(&id).unwrap().rotation, 45.0);
    let backwards = t.add_overlay(title(5.0, 2.0));
    assert_eq!(backwards, Err(EditError::InvalidValue));
}

#[test]
fn copied_graphics_never_cover_others() {
    let mut t = with_video();
    let a = t.add_overlay(title(0.0, 2.0)).unwrap();
    let copies = t.duplicate(std::slice::from_ref(&a)).unwrap();
    assert_eq!(t.overlay(&copies[0]).unwrap().start, 2.0);
    assert_eq!(t.tracks.len(), 2);
    // The place after it is taken now, and what is there stays.
    let again = t.duplicate(std::slice::from_ref(&a)).unwrap();
    assert_eq!(t.overlay(&copies[0]).unwrap().start, 2.0);
    assert_eq!(t.tracks.len(), 3);
    // The new track is in front, not behind the video.
    assert_eq!(t.tracks[0].overlays[0].id, again[0]);
    assert_eq!(t.tracks[2].id, "video");
}

#[test]
fn clips_and_graphics_are_copied_together() {
    let mut t = with_video();
    let a = t.add_overlay(title(3.0, 5.0)).unwrap();
    let copied = t.copy(&["v".into(), a]).unwrap();
    let pasted = t.paste(&copied, 30.0, InTheWay::Keep).unwrap();
    assert_eq!(pasted.len(), 2);
    assert_eq!(t.clip(&pasted[0]).unwrap().start, 30.0);
    assert_eq!(t.overlay(&pasted[1]).unwrap().start, 33.0);
    let mut other = Timeline::default();
    other.paste(&copied, 0.0, InTheWay::Keep).unwrap();
    assert_eq!(other.tracks[0].kind, TrackKind::Graphics);
    assert_eq!(other.tracks[1].kind, TrackKind::Video);
}

#[test]
fn graphics_come_and_go() {
    let overlay = Overlay {
        enter: motion(MotionKind::Left, 1.0),
        exit: motion(MotionKind::Scale, 2.0),
        opacity: 0.5,
        ..title(10.0, 20.0)
    };
    let at = |time| overlay.pose_at(time);
    let near = |a: Pose, b: Pose| {
        let all = |p: Pose| [p.opacity, p.shift.0, p.shift.1, p.scale];
        let close = all(a).iter().zip(all(b)).all(|(x, y)| (x - y).abs() < 1e-9);
        assert!(close, "{a:?} is not {b:?}");
    };
    let pose = |opacity, x, scale| Pose {
        opacity,
        shift: (x, 0.0),
        scale,
    };
    near(at(0.0), pose(0.0, -0.3, 1.0));
    near(at(0.5), pose(0.25, -0.075, 1.0));
    near(at(1.0), pose(0.5, 0.0, 1.0));
    near(at(8.0), pose(0.5, 0.0, 1.0));
    near(at(9.0), pose(0.25, 0.0, 0.75));
    near(at(10.0), pose(0.0, 0.0, 0.0));

    // With less time than both need, each takes its share.
    let short = Overlay {
        end: 11.5,
        ..overlay.clone()
    };
    near(short.pose_at(0.5), pose(0.5, 0.0, 1.0));
    near(short.pose_at(1.0), pose(0.25, 0.0, 0.75));

    // No motion takes no time, whatever it says.
    let still = Overlay {
        enter: motion(MotionKind::None, 3.0),
        ..overlay
    };
    near(still.pose_at(0.0), pose(0.5, 0.0, 1.0));
}

#[test]
fn the_plan_says_how_large_a_graphic_is_in_the_project() {
    let mut t = with_video();
    let placement = Placement {
        width: 50.0,
        height: 10.0,
        ..Placement::FULL
    };
    t.add_overlay(Overlay {
        placement,
        ..title(1.0, 2.0)
    })
    .unwrap();
    let prepared = PreparedTimeline::new(&t);
    let plan = prepared.frame_at(1.5);
    let Layer::Graphic(graphic) = &plan.layers[1] else {
        panic!("the graphic should be in front");
    };
    assert_eq!(graphic.size, (960.0, 108.0));
    assert_eq!(graphic.local_time, 0.5);
    assert_eq!(graphic.pose.opacity, 1.0);
}

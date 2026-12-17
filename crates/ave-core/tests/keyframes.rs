//! Graphics that are cut, and that move between keyframes.

use ave_core::easing::Easing;
use ave_core::edit::{Edge, EditError};
use ave_core::keyframes::Spot;
use ave_core::model::{Overlay, Placement, Timeline};
use ave_core::overlays::{Motion, MotionKind};
use ave_core::plan::{Layer, PreparedTimeline};
use serde_json::json;

fn with(overlay: Overlay) -> (Timeline, String) {
    let mut t = Timeline::default();
    let id = t.add_overlay(overlay).unwrap();
    (t, id)
}

fn title(start: f64, end: f64) -> Overlay {
    Overlay {
        component: "text.basic".into(),
        start,
        end,
        ..Overlay::default()
    }
}

/// What can be seen of every graphic at a time: its moment, its length, where it
/// is and how strong.
fn seen(t: &Timeline, time: f64) -> Vec<(f64, f64, Placement, f64)> {
    let prepared = PreparedTimeline::new(t);
    let layers = prepared.frame_at(time).layers;
    let graphics = layers.iter().map(|layer| match layer {
        Layer::Graphic(g) => {
            let round = |v: f64| (v * 1e6).round() / 1e6;
            let place = g.path.here();
            let place = Placement {
                x: round(place.x),
                ..place
            };
            let length = g.overlay.whole();
            (
                round(g.local_time),
                round(length),
                place,
                round(g.pose.opacity),
            )
        }
        _ => panic!("there are only graphics"),
    });
    graphics.collect()
}

fn at_x(x: f64) -> impl Fn(&mut Spot) {
    move |spot| spot.placement.x = x
}

#[test]
fn a_cut_through_a_graphic_cannot_be_seen() {
    let (mut t, id) = with(Overlay {
        enter: Motion::FADE,
        exit: Motion::FADE,
        ..title(2.0, 12.0)
    });
    t.set_keyframe(&id, 3.0, None, at_x(20.0)).unwrap();
    t.set_keyframe(&id, 9.0, None, at_x(80.0)).unwrap();
    let times = [2.0, 2.2, 3.5, 4.9, 5.0, 5.1, 7.0, 7.9, 8.0, 10.0, 11.8];
    let before = times.map(|time| seen(&t, time));
    let middle = t.split(&id, 5.0).unwrap();
    let last = t.split(&middle, 8.0).unwrap();
    assert_eq!(times.map(|time| seen(&t, time)), before);
    let kinds = [&id, &middle, &last].map(|id| {
        let o = t.overlay(id).unwrap();
        (o.start, o.end, o.enter.kind, o.exit.kind)
    });
    let (none, fade) = (MotionKind::None, MotionKind::Fade);
    let parts = [
        (2.0, 5.0, fade, none),
        (5.0, 8.0, none, none),
        (8.0, 12.0, none, fade),
    ];
    assert_eq!(kinds, parts);
    assert_eq!(t.split(&id, 4.95), Err(EditError::OutsideGraphic));
    assert_eq!(t.split(&id, 6.0), Err(EditError::OutsideGraphic));
    t.tracks[0].locked = true;
    assert_eq!(t.split(&id, 3.0), Err(EditError::TrackLocked));
}

#[test]
fn what_was_cut_off_comes_back_when_an_edge_is_pulled() {
    let (mut t, id) = with(title(2.0, 12.0));
    let tail = t.split(&id, 5.0).unwrap();
    t.delete(&[&id]).unwrap();
    t.trim_overlay(&tail, Edge::Start, 4.0).unwrap();
    assert_eq!(seen(&t, 6.0)[0].0, 4.0);
    assert_eq!(seen(&t, 6.0)[0].1, 10.0);
    // Further than it ever went, it starts anew from there.
    t.trim_overlay(&tail, Edge::Start, 1.0).unwrap();
    assert_eq!(t.overlay(&tail).unwrap().before, 0.0);
    assert_eq!(seen(&t, 6.0)[0].0, 5.0);
    // Without a cut, it ends in its own way wherever the edge is.
    t.trim_overlay(&tail, Edge::End, 8.0).unwrap();
    assert_eq!(seen(&t, 6.0)[0].1, 7.0);
}

#[test]
fn captions_stay_with_the_sound_when_they_are_trimmed() {
    let properties = json!({"spans": []}).as_object().unwrap().clone();
    let (mut t, id) = with(Overlay {
        properties,
        ..title(2.0, 12.0)
    });
    t.trim_overlay(&id, Edge::Start, 4.0).unwrap();
    t.trim_overlay(&id, Edge::End, 9.0).unwrap();
    assert_eq!(seen(&t, 6.0)[0].0, 4.0);
    assert_eq!(seen(&t, 6.0)[0].1, 10.0);
    t.trim_overlay(&id, Edge::Start, 1.0).unwrap();
    assert_eq!(seen(&t, 6.0)[0].0, 4.0);
    assert_eq!(seen(&t, 1.0)[0].0, -1.0);
}

#[test]
fn graphics_move_between_keyframes() {
    let (mut t, id) = with(title(2.0, 12.0));
    let x = |t: &Timeline, time: f64| (seen(t, time)[0].2.x * 1e3).round() / 1e3;
    t.set_keyframe(&id, 4.0, None, at_x(10.0)).unwrap();
    let linear = Some(Easing::Linear);
    assert_eq!(t.set_keyframe(&id, 8.0, linear, at_x(50.0)), Ok(1));
    assert_eq!(
        [2.0, 4.0, 5.0, 8.0, 11.0].map(|time| x(&t, time)),
        [10.0, 10.0, 20.0, 50.0, 50.0]
    );
    // One between them starts from where the graphic is then.
    assert_eq!(t.set_keyframe(&id, 6.0, linear, |s| s.opacity = 0.5), Ok(1));
    assert_eq!((x(&t, 6.0), seen(&t, 5.0)[0].3), (30.0, 0.75));
    // In the same frame, it is the same one.
    assert_eq!(t.set_keyframe(&id, 6.01, None, at_x(40.0)), Ok(1));
    assert_eq!(t.overlay(&id).unwrap().keyframes.len(), 3);
    assert_eq!(x(&t, 6.0), 40.0);
    assert_eq!(
        t.set_keyframe(&id, 1.0, None, |_| {}),
        Err(EditError::OutsideGraphic)
    );
    let wrong = t.set_keyframe(&id, 3.0, None, |s| s.opacity = 2.0);
    assert_eq!(wrong, Err(EditError::InvalidValue));
    // Changes only count where the playhead is.
    t.change_spot(&id, 8.0, at_x(60.0)).unwrap();
    assert_eq!((x(&t, 4.0), x(&t, 8.0)), (10.0, 60.0));

    let frame = 1.0 / t.frame_rate;
    assert_eq!(t.move_keyframe(&id, 1, 9.0), Ok(8.0 - frame));
    assert_eq!(t.move_keyframe(&id, 1, 7.0), Ok(7.0));
    assert_eq!(x(&t, 7.0), 40.0);
    assert_eq!(
        t.move_keyframe(&id, 3, 7.0),
        Err(EditError::KeyframeNotFound)
    );

    // They stay at their time when an edge moves, and go along with the rest.
    t.trim_overlay(&id, Edge::Start, 5.5).unwrap();
    assert_eq!(x(&t, 7.0), 40.0);
    t.move_overlay(&id, 15.5, None).unwrap();
    assert_eq!(x(&t, 17.0), 40.0);

    t.remove_keyframe(&id, 0).unwrap();
    t.remove_keyframe(&id, 0).unwrap();
    assert_eq!(x(&t, 16.0), 60.0);
    t.remove_keyframe(&id, 0).unwrap();
    let left = t.overlay(&id).unwrap();
    assert_eq!((left.keyframes.len(), left.placement.x), (0, 60.0));
    t.change_spot(&id, 0.0, at_x(70.0)).unwrap();
    assert_eq!(
        (t.overlay(&id).unwrap().keyframes.len(), x(&t, 16.0)),
        (0, 70.0)
    );
}

#[test]
fn a_graphic_stays_where_it_is_when_all_keyframes_go() {
    let (mut t, id) = with(title(0.0, 10.0));
    t.set_keyframe(&id, 0.0, None, at_x(0.0)).unwrap();
    t.set_keyframe(&id, 10.0, Some(Easing::Linear), at_x(100.0))
        .unwrap();
    t.remove_keyframes(&id, 2.5).unwrap();
    let overlay = t.overlay(&id).unwrap();
    assert_eq!((overlay.placement.x, overlay.keyframes.len()), (25.0, 0));
}

#[test]
fn graphics_of_older_projects_are_read() {
    let old = json!({"component": "text.basic", "start": 1.0, "end": 2.0});
    let old: Overlay = serde_json::from_value(old).unwrap();
    assert_eq!(old, title(1.0, 2.0));
}

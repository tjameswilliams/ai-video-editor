use ave_core::easing::Easing;
use ave_core::effects::{Effect, EffectKind, EffectWindow, Glitch, Vhs};
use ave_core::model::{Clip, Overlay, Timeline, Track, TrackKind, TransitionKind};
use ave_core::plan::{Layer, PreparedTimeline};
use ave_core::transitions::TransitionError;

fn clip(id: &str, start: f64, duration: f64) -> Clip {
    Clip {
        id: id.into(),
        start,
        trim_end: duration,
        ..Clip::default()
    }
}

fn video(clips: Vec<Clip>) -> Track {
    Track {
        clips,
        ..Track::default()
    }
}

fn timeline(tracks: Vec<Track>) -> Timeline {
    Timeline {
        tracks,
        ..Timeline::default()
    }
}

/// What is drawn at `t`, back to front.
fn drawn(timeline: &Timeline, t: f64) -> Vec<String> {
    let prepared = PreparedTimeline::new(timeline);
    let describe = |layer: &Layer| match layer {
        Layer::Picture(p) => p.clip.id.clone(),
        Layer::Transition { from, to, .. } => format!("{}>{}", from.clip.id, to.clip.id),
        Layer::Graphic(graphic) => graphic.overlay.id.clone(),
    };
    prepared.frame_at(t).layers.iter().map(describe).collect()
}

fn crossfade(
    t: &mut Timeline,
    from: &str,
    to: &str,
    duration: f64,
) -> Result<f64, TransitionError> {
    t.set_transition(
        from,
        to,
        TransitionKind::Crossfade,
        Easing::Linear,
        duration,
    )
}

#[test]
fn first_track_is_drawn_in_front() {
    let title = Overlay {
        id: "title".into(),
        start: 1.0,
        end: 2.0,
        ..Overlay::default()
    };
    let graphics = Track {
        kind: TrackKind::Graphics,
        overlays: vec![title],
        ..Track::default()
    };
    let t = timeline(vec![
        graphics,
        video(vec![clip("pip", 0.0, 5.0)]),
        video(vec![clip("main", 0.0, 5.0)]),
    ]);
    assert_eq!(drawn(&t, 0.5), ["main", "pip"]);
    assert_eq!(drawn(&t, 1.0), ["main", "pip", "title"]);
    assert_eq!(drawn(&t, 2.0), ["main", "pip"]);
    assert_eq!(drawn(&t, 5.0), [""; 0]);
}

#[test]
fn hidden_and_audio_tracks_draw_nothing() {
    let hidden = Track {
        visible: false,
        ..video(vec![clip("hidden", 0.0, 5.0)])
    };
    let audio = Track {
        kind: TrackKind::Audio,
        ..video(vec![clip("music", 0.0, 5.0)])
    };
    assert!(drawn(&timeline(vec![hidden, audio]), 1.0).is_empty());
}

#[test]
fn earlier_clip_wins_an_overlap_without_a_transition() {
    // Listed out of order on purpose: start time decides, not list order.
    let t = timeline(vec![video(vec![clip("b", 2.0, 4.0), clip("a", 0.0, 4.0)])]);
    assert_eq!(drawn(&t, 3.0), ["a"]);
    assert_eq!(drawn(&t, 4.0), ["b"]);
    assert_eq!(t.duration(), 6.0);
}

#[test]
fn transition_blends_both_clips_over_the_overlap() {
    let mut t = timeline(vec![video(vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)])]);
    crossfade(&mut t, "a", "b", 1.0).unwrap();
    assert_eq!(t.duration(), 7.0);
    assert_eq!(drawn(&t, 2.9), ["a"]);
    assert_eq!(drawn(&t, 3.5), ["a>b"]);
    assert_eq!(drawn(&t, 4.0), ["b"]);

    let prepared = PreparedTimeline::new(&t);
    let plan = prepared.frame_at(3.25);
    let Layer::Transition {
        progress, from, to, ..
    } = &plan.layers[0]
    else {
        panic!("expected a transition")
    };
    assert_eq!(*progress, 0.25);
    let frame = |time: f64| (time * 4.0).floor() / 4.0;
    assert_eq!(
        (frame(from.source_time), frame(to.source_time)),
        (3.25, 0.25)
    );
}

#[test]
fn the_nearest_source_frame_is_shown() {
    let shown = |clip: &Clip, project_rate: f64, source_rate: f64| -> Vec<i32> {
        let frames = 0..(clip.duration() * project_rate).round() as i32;
        let time = |n: i32| clip.frame_time(f64::from(n) / project_rate, project_rate);
        frames.map(|n| (time(n) * source_rate) as i32).collect()
    };
    let mut c = clip("a", 0.0, 0.2);
    assert_eq!(shown(&c, 30.0, 30.0), [0, 1, 2, 3, 4, 5]);
    // Twice the frames: every other one, in step with the sound.
    assert_eq!(shown(&c, 30.0, 60.0), [0, 2, 4, 6, 8, 10]);
    // Film rate repeats a frame now and then.
    assert_eq!(shown(&c, 30.0, 24.0), [0, 1, 1, 2, 3, 4]);
    c.reverse = true;
    assert_eq!(shown(&c, 30.0, 30.0), [5, 4, 3, 2, 1, 0]);
    // A cut between frames never lets the next shot show.
    c.reverse = false;
    c.trim_end = 0.11;
    let last = c.frame_time(0.1, 30.0);
    assert!(last < 0.11, "{last}");
}

#[test]
fn transition_moves_every_track_and_removing_it_restores_them() {
    let music = Track {
        kind: TrackKind::Audio,
        ..video(vec![clip("intro", 0.0, 8.0), clip("b-sound", 4.0, 4.0)])
    };
    let original = timeline(vec![
        video(vec![
            clip("a", 0.0, 4.0),
            clip("b", 4.0, 4.0),
            clip("c", 8.0, 4.0),
        ]),
        music,
    ]);
    let mut t = original.clone();
    crossfade(&mut t, "a", "b", 1.0).unwrap();
    let starts = |t: &Timeline| {
        t.tracks
            .iter()
            .flat_map(|t| &t.clips)
            .map(|c| c.start)
            .collect::<Vec<_>>()
    };
    assert_eq!(starts(&t), [0.0, 3.0, 7.0, 0.0, 3.0]);

    // Setting it again resizes it and does not stack.
    crossfade(&mut t, "a", "b", 2.0).unwrap();
    assert_eq!(starts(&t), [0.0, 2.0, 6.0, 0.0, 2.0]);
    assert_eq!(t.tracks[0].transitions.len(), 1);

    assert!(t.remove_transition("a", "b"));
    assert_eq!(t, original);
    assert!(!t.remove_transition("a", "b"));
}

#[test]
fn transition_moves_graphics_and_effect_windows_with_the_picture() {
    let title = |id: &str, start, end| Overlay {
        id: id.into(),
        start,
        end,
        ..Overlay::default()
    };
    let window = |start, end| EffectWindow {
        effect: EffectKind::Vhs,
        start,
        end,
        ramp_in: 0.0,
        ramp_out: 0.0,
        easing: Easing::Linear,
    };
    let graphics = Track {
        kind: TrackKind::Graphics,
        overlays: vec![title("early", 1.0, 6.0), title("late", 5.0, 6.0)],
        ..Track::default()
    };
    let mut main = video(vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)]);
    main.effect_windows = vec![window(0.0, 2.0), window(5.0, 7.0)];
    let mut t = timeline(vec![graphics, main]);
    crossfade(&mut t, "a", "b", 1.0).unwrap();

    let spans: Vec<_> = t.tracks[0]
        .overlays
        .iter()
        .map(|o| (o.start, o.end))
        .collect();
    assert_eq!(
        spans,
        [(1.0, 6.0), (4.0, 5.0)],
        "only items starting after the cut move"
    );
    let spans: Vec<_> = t.tracks[1]
        .effect_windows
        .iter()
        .map(|w| (w.start, w.end))
        .collect();
    assert_eq!(spans, [(0.0, 2.0), (4.0, 6.0)]);
}

#[test]
fn transitions_on_both_sides_of_a_short_clip_never_touch() {
    let mut t = timeline(vec![video(vec![
        clip("a", 0.0, 5.0),
        clip("b", 5.0, 1.0),
        clip("c", 6.0, 5.0),
    ])]);
    crossfade(&mut t, "a", "b", 3.0).unwrap();
    crossfade(&mut t, "b", "c", 3.0).unwrap();
    let clips = &t.tracks[0].clips;
    assert!(
        clips[2].start > clips[0].end(),
        "c started at {} before a ended at {}",
        clips[2].start,
        clips[0].end()
    );
}

#[test]
fn transition_rejects_clips_it_cannot_join() {
    let mut t = timeline(vec![
        video(vec![
            clip("a", 0.0, 2.0),
            clip("b", 2.0, 2.0),
            clip("c", 4.0, 2.0),
        ]),
        video(vec![clip("other", 2.0, 2.0)]),
    ]);
    let before = t.clone();
    assert_eq!(
        crossfade(&mut t, "a", "c", 0.5),
        Err(TransitionError::NotAdjacent)
    );
    assert_eq!(
        crossfade(&mut t, "b", "a", 0.5),
        Err(TransitionError::NotAdjacent)
    );
    assert_eq!(
        crossfade(&mut t, "a", "other", 0.5),
        Err(TransitionError::ClipNotFound)
    );
    assert_eq!(
        crossfade(&mut t, "a", "b", 0.0),
        Err(TransitionError::InvalidDuration)
    );
    assert_eq!(
        crossfade(&mut t, "a", "b", f64::NAN),
        Err(TransitionError::InvalidDuration)
    );
    assert_eq!(t, before);
}

#[test]
fn reversed_clip_plays_its_trim_backwards() {
    let c = Clip {
        trim_start: 2.0,
        trim_end: 6.0,
        speed: 2.0,
        reverse: true,
        ..clip("a", 10.0, 0.0)
    };
    assert_eq!(c.duration(), 2.0);
    assert_eq!(c.local_to_source(0.0), 6.0);
    assert_eq!(c.local_to_source(0.5), 5.0);
    assert_eq!(c.source_to_local(5.0), 0.5);
}

#[test]
fn clip_effects_override_the_track_and_bring_their_own_windows() {
    let window = |start: f64, end: f64| EffectWindow {
        effect: EffectKind::Glitch,
        start,
        end,
        ramp_in: 0.0,
        ramp_out: 0.0,
        easing: Easing::Linear,
    };
    let glitch = |amount: f32| {
        Effect::on(Glitch {
            amount,
            ..Glitch::default()
        })
    };
    let mut own = clip("own", 10.0, 5.0);
    own.effects.glitch = glitch(0.9);
    own.effect_windows = vec![window(1.0, 2.0)];
    let mut track = video(vec![clip("plain", 0.0, 10.0), own]);
    track.effects.glitch = glitch(0.2);
    track.effects.vhs = Effect::on(Vhs::default());
    track.effect_windows = vec![window(4.0, 6.0)];
    let t = timeline(vec![track]);
    let prepared = PreparedTimeline::new(&t);
    let at = |time: f64| match &prepared.frame_at(time).layers[0] {
        Layer::Picture(p) => (
            p.effects.glitch.params.amount,
            p.active_effects.iter().map(|(k, _)| *k).collect::<Vec<_>>(),
        ),
        other => panic!("unexpected {other:?}"),
    };
    use EffectKind::{Glitch as G, Vhs as V};
    assert_eq!(at(1.0), (0.2, vec![V]));
    assert_eq!(at(5.0), (0.2, vec![G, V]));
    assert_eq!(at(10.5), (0.9, vec![V]));
    assert_eq!(at(11.5), (0.9, vec![G, V]));
}

#[test]
fn solo_silences_the_other_tracks() {
    let named = |name: &str, kind, solo, muted| Track {
        name: name.into(),
        kind,
        solo,
        muted,
        ..Track::default()
    };
    let heard = |t: &Timeline| {
        t.audible_tracks()
            .map(|t| t.name.clone())
            .collect::<Vec<_>>()
    };
    let mut t = timeline(vec![
        named("titles", TrackKind::Graphics, true, false),
        named("camera", TrackKind::Video, false, false),
        named("music", TrackKind::Audio, false, false),
        named("noise", TrackKind::Audio, false, true),
    ]);
    assert_eq!(heard(&t), ["camera", "music"]);
    t.tracks[2].solo = true;
    assert_eq!(heard(&t), ["music"]);
}

#[test]
fn timeline_survives_saving_and_loading() {
    let mut t = timeline(vec![video(vec![clip("a", 0.0, 4.0), clip("b", 4.0, 4.0)])]);
    t.tracks[0].effects.vhs = Effect::on(Vhs::default());
    crossfade(&mut t, "a", "b", 1.0).unwrap();
    let saved = serde_json::to_string(&t).unwrap();
    assert_eq!(serde_json::from_str::<Timeline>(&saved).unwrap(), t);
}

#[test]
fn saving_and_loading_is_exact() {
    for i in 1..2000 {
        let start = i as f64 / 3.0 + 1.0 / (i as f64 * 7.0);
        let before = timeline(vec![video(vec![clip("c", start, start * 1.1)])]);
        let json = serde_json::to_vec(&before).unwrap();
        assert_eq!(serde_json::from_slice::<Timeline>(&json).unwrap(), before);
    }
}

//! The panel with the settings of the selected clip or track.

mod effects;
mod group;
mod track;
mod zooms;

pub use effects::EASINGS;

use std::sync::Arc;

use ave_core::easing::Easing;
use ave_core::edit::{EditError, MAX_SPEED, MIN_SPEED, SpeedChange};
use ave_core::effects::{EffectKind, EffectOwner};
use ave_core::model::{
    Clip, Id, Placement, Rotation, Timeline, Track, TrackKind, Transition, TransitionKind,
};
use ave_core::settings::{ClipSetting, MAX_VOLUME};
use ave_core::tracks::TrackSetting;
use ave_tools::Where;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    AnyElement, Context, Div, ElementId, Entity, EventEmitter, FocusHandle, FontWeight,
    SharedString, Subscription, Window, div, px, rgb,
};

use crate::Cancel;
use crate::layout::clock;
use crate::menus::sound_name;
use crate::session::Session;
use crate::theme;
use crate::widgets::{caption, choice, number_box};
use crate::works::Works;
use crate::zoomer::Zoomer;
use effects::{ColorField, WindowNumber};
use group::MIXED;
use track::NameField;
use zooms::{SpotNumber, ZoomNumber, set_spot};

/// The speeds the original offers.
const SPEEDS: [f64; 6] = [0.25, 0.5, 1.0, 1.5, 2.0, 4.0];
const ROTATIONS: [(&str, Rotation); 4] = [
    ("0°", Rotation::None),
    ("90°", Rotation::Clockwise90),
    ("180°", Rotation::Half),
    ("270°", Rotation::Clockwise270),
];
const TRANSITIONS: [(&str, TransitionKind); 12] = [
    ("Crossfade", TransitionKind::Crossfade),
    ("Fade through black", TransitionKind::FadeBlack),
    ("Wipe left", TransitionKind::WipeLeft),
    ("Wipe right", TransitionKind::WipeRight),
    ("Wipe up", TransitionKind::WipeUp),
    ("Wipe down", TransitionKind::WipeDown),
    ("Slide left", TransitionKind::SlideLeft),
    ("Slide right", TransitionKind::SlideRight),
    ("Slide up", TransitionKind::SlideUp),
    ("Slide down", TransitionKind::SlideDown),
    ("Zoom in", TransitionKind::ZoomIn),
    ("Push", TransitionKind::Push),
];
/// How long a new transition is, in seconds.
const TRANSITION_LENGTH: f64 = 1.0;
/// Nothing in a clip is expected to take longer.
const HOUR: f64 = 3600.0;

pub enum Event {
    /// People want to take silence out of something.
    Silence(Where),
}

impl EventEmitter<Event> for Inspector {}

pub struct Inspector {
    session: Entity<Session>,
    zoomer: Entity<Zoomer>,
    works: Entity<Works>,
    /// Takes the keys back after something was typed here.
    window_focus: FocusHandle,
    /// The clip or track the fields belong to.
    target: Option<EffectOwner>,
    /// The clips they belong to if several are selected.
    group: Vec<Id>,
    name: Option<NameField>,
    /// Shows a clip's effects instead of its other settings.
    show_effects: bool,
    fields: Vec<Field>,
    colors: Vec<ColorField>,
    /// What the panel was last drawn from.
    seen: Option<Seen>,
    _subscriptions: [Subscription; 3],
}

/// Everything in the session that the panel depends on. During playback the
/// session reports every frame, and drawing the panel again would be wasted.
#[derive(Clone)]
struct Seen {
    timeline: Arc<Timeline>,
    selected: Vec<Id>,
    track: Option<Id>,
    files: usize,
    /// Whether the playhead is over the selected clip.
    under: bool,
}

impl Seen {
    fn new(session: &Session) -> Option<Self> {
        let open = session.open.as_ref()?;
        let clip = open.selected.last().and_then(|id| open.timeline.clip(id));
        let at = open.player.position();
        Some(Self {
            timeline: open.timeline.clone(),
            selected: open.selected.clone(),
            track: open.track.clone(),
            files: open.media.len(),
            under: clip.is_some_and(|c| c.start <= at && at < c.end()),
        })
    }

    fn is_same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.timeline, &other.timeline)
            && self.selected == other.selected
            && self.track == other.track
            && self.files == other.files
            && self.under == other.under
    }
}

/// A number that can be typed, and for most also dragged.
struct Field {
    number: Number,
    /// The clip's value when the field was last brought up to date.
    value: f64,
    input: Entity<InputState>,
    slider: Option<Entity<SliderState>>,
    _subscriptions: Vec<Subscription>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Number {
    Volume,
    Speed,
    RampIn,
    RampOut,
    FadeIn,
    FadeOut,
    X,
    Y,
    Size,
    /// Length of the transition with a neighbor.
    Transition(Side),
    /// One of the clip's zooms, by its place in the list.
    Zoom(usize, ZoomNumber),
    /// The same for its hotspots.
    Spot(usize, SpotNumber),
    /// One of an effect's settings, by its place in the list.
    Effect(EffectKind, usize),
    /// When an effect applies, by its place in the list.
    Window(usize, WindowNumber),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Side {
    Before,
    After,
}

/// How a number is shown and what can be entered.
struct Style {
    label: &'static str,
    unit: &'static str,
    decimals: usize,
    range: (f64, f64),
    /// Lowest, highest and step. The slider covers the useful part of the range.
    slider: Option<(f32, f32, f32)>,
}

fn style(
    label: &'static str,
    unit: &'static str,
    decimals: usize,
    range: (f64, f64),
    slider: Option<(f32, f32, f32)>,
) -> Style {
    Style {
        label,
        unit,
        decimals,
        range,
        slider,
    }
}

impl Number {
    fn style(self) -> Style {
        let ramp = Some((0.0, 5.0, 0.1));
        let percent = Some((0.0, 100.0, 1.0));
        match self {
            Self::Volume => {
                let most = MAX_VOLUME * 100.0;
                style("Volume", "%", 0, (0.0, most), Some((0.0, 200.0, 5.0)))
            }
            Self::Speed => {
                let range = (MIN_SPEED, MAX_SPEED);
                style("Speed", "x", 2, range, Some((0.25, 4.0, 0.05)))
            }
            Self::RampIn => style("Ease in", "s", 2, (0.0, HOUR), ramp),
            Self::RampOut => style("Ease out", "s", 2, (0.0, HOUR), ramp),
            Self::FadeIn => style("Fade in", "s", 2, (0.0, HOUR), ramp),
            Self::FadeOut => style("Fade out", "s", 2, (0.0, HOUR), ramp),
            Self::X => style("Across", "%", 1, (-500.0, 600.0), percent),
            Self::Y => style("Down", "%", 1, (-500.0, 600.0), percent),
            Self::Size => style("Size", "%", 1, (1.0, 5000.0), Some((5.0, 400.0, 1.0))),
            Self::Transition(_) => style("Length", "s", 2, (0.1, HOUR), Some((0.1, 5.0, 0.1))),
            Self::Zoom(_, part) => part.style(),
            Self::Spot(_, part) => part.style(),
            Self::Effect(kind, i) => {
                let setting = &effects::settings(kind)[i];
                let shown = setting.shown;
                let (low, high) = shown.range;
                let slider = Some((low as f32, high as f32, shown.step));
                style(
                    setting.label,
                    shown.unit,
                    shown.decimals,
                    shown.range,
                    slider,
                )
            }
            Self::Window(_, part) => style(part.label(), "s", 2, (0.0, HOUR), None),
        }
    }

    /// What undo calls a change.
    fn change(self) -> String {
        let what = match self {
            Self::Volume => "Change volume",
            Self::Speed | Self::RampIn | Self::RampOut => "Change speed",
            Self::FadeIn | Self::FadeOut => "Change fade",
            Self::X | Self::Y => "Change position",
            Self::Size => "Change size",
            Self::Transition(_) => "Change transition",
            Self::Zoom(..) => "Change zoom",
            Self::Spot(..) => "Change hotspot",
            Self::Window(..) => "Change time range",
            Self::Effect(kind, _) => return format!("Change effect: {}", effects::name(kind)),
        };
        what.into()
    }

    fn id(self) -> String {
        format!("{self:?}").to_lowercase()
    }

    fn text(self, value: f64) -> String {
        if matches!(self, Self::Zoom(_, ZoomNumber::Fill)) && value == 0.0 {
            return "Off".into();
        }
        if value == MIXED {
            return "Mixed".into();
        }
        let Style { unit, decimals, .. } = self.style();
        let digits = format!("{value:.decimals$}");
        let digits = match digits.contains('.') {
            true => digits.trim_end_matches('0').trim_end_matches('.'),
            false => &digits,
        };
        let digits = if digits == "-0" { "0" } else { digits };
        format!("{digits}{unit}")
    }

    /// Reads what was typed, with or without the unit.
    fn parse(self, text: &str) -> Option<f64> {
        let Style { unit, range, .. } = self.style();
        let text = text.trim().to_lowercase().replace(',', ".");
        let digits = text.strip_suffix(unit).unwrap_or(&text).trim();
        let value: f64 = digits.parse().ok()?;
        value.is_finite().then(|| value.clamp(range.0, range.1))
    }
}

/// The selected clip and what is around it.
#[derive(Clone, Copy)]
struct Subject<'a> {
    timeline: &'a Timeline,
    track: &'a Track,
    clip: &'a Clip,
}

impl<'a> Subject<'a> {
    fn find(timeline: &'a Timeline, id: &str) -> Option<Self> {
        let mut tracks = timeline.tracks.iter();
        tracks.find_map(|track| {
            Some(Self {
                timeline,
                track,
                clip: track.clip(id)?,
            })
        })
    }

    fn is_video(&self) -> bool {
        self.track.kind == TrackKind::Video
    }

    /// Plays footage, rather than holding one frame.
    fn plays(&self) -> bool {
        self.clip.freeze_at.is_none()
    }

    /// The clip next to this one on its track, and their transition.
    fn neighbor(&self, side: Side) -> Option<(&'a Clip, Option<&'a Transition>)> {
        let clips = self.track.clips.iter().filter(|c| c.id != self.clip.id);
        let here = self.clip.start;
        let by_start = |a: &&Clip, b: &&Clip| a.start.total_cmp(&b.start);
        let other = match side {
            Side::Before => clips.filter(|c| c.start < here).max_by(by_start),
            Side::After => clips.filter(|c| c.start > here).min_by(by_start),
        }?;
        let (from, to) = self.pair(side, other);
        let mut all = self.track.transitions.iter();
        Some((other, all.find(|t| t.from == from.id && t.to == to.id)))
    }

    /// The two clips in the order they play.
    fn pair(&self, side: Side, other: &'a Clip) -> (&'a Clip, &'a Clip) {
        match side {
            Side::Before => (other, self.clip),
            Side::After => (self.clip, other),
        }
    }

    /// The numbers that make sense for this clip, with their values as shown.
    /// `shape` is the size of the picture as seen, and `spot` the hotspot whose
    /// settings are shown.
    fn numbers(&self, shape: (f64, f64), spot: Option<usize>) -> Vec<(Number, f64)> {
        let clip = self.clip;
        let mut numbers = vec![
            (Number::FadeIn, clip.fade_in),
            (Number::FadeOut, clip.fade_out),
        ];
        if self.plays() {
            numbers.push((Number::Volume, clip.volume * 100.0));
            numbers.push((Number::Speed, clip.speed));
            if clip.speed != 1.0 {
                numbers.push((Number::RampIn, clip.speed_ramp_in));
                numbers.push((Number::RampOut, clip.speed_ramp_out));
            }
        }
        for side in [Side::Before, Side::After] {
            if let Some((_, Some(transition))) = self.neighbor(side)
                && let Some((start, end)) = transition.span(self.track)
            {
                numbers.push((Number::Transition(side), end - start));
            }
        }
        if self.is_video() {
            let frame = (self.timeline.width, self.timeline.height);
            numbers.extend([
                (Number::X, clip.placement.x),
                (Number::Y, clip.placement.y),
                (
                    Number::Size,
                    clip.placement.scale(clip.rotation.turn(shape), frame),
                ),
            ]);
            // A held frame keeps the zoom it was taken with.
            let zooms = clip.zooms.iter().filter(|_| self.plays()).enumerate();
            for (i, zoom) in zooms {
                let parts = ZoomNumber::ALL.into_iter();
                numbers
                    .extend(parts.filter_map(|part| Some((Number::Zoom(i, part), part.of(zoom)?))));
            }
            let spot = spot.and_then(|i| Some((i, clip.hotspots.get(i)?)));
            if let Some((i, spot)) = spot.filter(|_| self.plays()) {
                let parts = SpotNumber::ALL.into_iter();
                numbers.extend(parts.map(|part| (Number::Spot(i, part), part.of(spot, clip))));
            }
        }
        numbers
    }
}

/// Gives one number of a clip or track a new value, as shown.
fn set_number(
    timeline: &mut Timeline,
    target: &EffectOwner,
    number: Number,
    value: f64,
) -> Result<(), EditError> {
    match number {
        Number::Effect(kind, i) => {
            let setting = &effects::settings(kind)[i];
            return timeline.set_effects(target, |e| setting.set(e, value));
        }
        Number::Window(i, part) => {
            return effects::set_window(timeline, target, i, |w| *part.of(w) = value);
        }
        _ => {}
    }
    let id = match target {
        EffectOwner::Clip(id) => id,
        EffectOwner::Track(id) if number == Number::Volume => {
            return timeline.set_track(id, TrackSetting::Volume(value / 100.0));
        }
        EffectOwner::Track(_) => return Err(EditError::ClipNotFound),
    };
    let subject = Subject::find(timeline, id).ok_or(EditError::ClipNotFound)?;
    let clip = subject.clip;
    let placement = clip.placement;
    let mut speed = speed_of(clip);
    let setting = match number {
        Number::Volume => ClipSetting::Volume(value / 100.0),
        Number::FadeIn => ClipSetting::FadeIn(value),
        Number::FadeOut => ClipSetting::FadeOut(value),
        Number::X => ClipSetting::Placement(Placement {
            x: value,
            ..placement
        }),
        Number::Y => ClipSetting::Placement(Placement {
            y: value,
            ..placement
        }),
        Number::Size => ClipSetting::Placement(placement.scaled(value)),
        Number::Speed | Number::RampIn | Number::RampOut => {
            match number {
                Number::Speed => speed.speed = value,
                Number::RampIn => speed.ramp_in = value,
                _ => speed.ramp_out = value,
            }
            return timeline.set_speed(id, speed);
        }
        Number::Transition(side) => return join(timeline, id, side, None, value),
        Number::Zoom(i, part) => {
            let mut zoom = clip.zooms.get(i).ok_or(EditError::ZoomNotFound)?.clone();
            part.set(&mut zoom, value);
            return timeline.set_zoom(id, i, zoom).map(drop);
        }
        Number::Spot(i, part) => return set_spot(timeline, id, i, part, value),
        Number::Effect(..) | Number::Window(..) => unreachable!("handled above"),
    };
    timeline.set_clip(id, setting)
}

fn set_numbers(
    timeline: &mut Timeline,
    targets: &[EffectOwner],
    number: Number,
    value: f64,
) -> Result<(), EditError> {
    let mut targets = targets.iter();
    targets.try_for_each(|target| set_number(timeline, target, number, value))
}

fn speed_of(clip: &Clip) -> SpeedChange {
    SpeedChange {
        speed: clip.speed,
        ramp_in: clip.speed_ramp_in,
        ramp_out: clip.speed_ramp_out,
        preserve_pitch: clip.preserve_pitch,
    }
}

/// Adds a transition with a neighbor or changes the one that is there. Without
/// a kind, it keeps the one it has.
fn join(
    timeline: &mut Timeline,
    id: &str,
    side: Side,
    kind: Option<TransitionKind>,
    length: f64,
) -> Result<(), EditError> {
    let subject = Subject::find(timeline, id).ok_or(EditError::ClipNotFound)?;
    let (other, now) = subject.neighbor(side).ok_or(EditError::ClipNotFound)?;
    let (from, to) = subject.pair(side, other);
    let (from, to) = (from.id.clone(), to.id.clone());
    let kind = kind.or(now.map(|t| t.kind)).unwrap_or_default();
    let easing = now.map_or(Easing::default(), |t| t.easing);
    timeline.set_transition(&from, &to, kind, easing, length)?;
    Ok(())
}

impl Inspector {
    pub fn new(
        session: Entity<Session>,
        zoomer: Entity<Zoomer>,
        works: Entity<Works>,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let changed = cx.observe_in(&session, window, |this, _, window, cx| {
            let seen = Seen::new(this.session.read(cx));
            let same = match (&seen, &this.seen) {
                (Some(now), Some(before)) => now.is_same(before),
                (None, None) => true,
                _ => false,
            };
            if !same {
                this.seen = seen;
                this.refresh(window, cx);
            }
        });
        let worked = cx.observe_in(&zoomer, window, |this, _, window, cx| {
            this.refresh(window, cx);
        });
        Self {
            session,
            _subscriptions: [changed, worked, cx.observe(&works, |_, _, cx| cx.notify())],
            zoomer,
            works,
            window_focus,
            target: None,
            group: vec![],
            name: None,
            show_effects: false,
            fields: vec![],
            colors: vec![],
            seen: None,
        }
    }

    /// Brings the fields in line with the selected clip. What is being typed
    /// stays, unless the clip's value changes.
    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let target = open.and_then(|o| o.target());
        let group = open.map_or(vec![], group::group);
        if self.target != target || self.group != group {
            // Clicking another clip must not throw away what was typed.
            self.commit_typed(window, cx);
            self.commit_colors(cx);
            self.commit_name(window, cx);
            self.target = target;
            self.group = group;
            self.fields.clear();
            self.colors.clear();
        }
        let open = self.session.read(cx).open.as_ref();
        let wanted = open.zip(self.target.as_ref()).map(|(open, target)| {
            let mut numbers = effects::numbers(&open.timeline, target);
            if let EffectOwner::Clip(id) = target
                && let Some(subject) = Subject::find(&open.timeline, id)
            {
                let spot = self.zoomer.read(cx).spot(id);
                numbers.extend(subject.numbers(open.shape(subject.clip), spot));
            }
            if let EffectOwner::Track(id) = target {
                let track = open.timeline.tracks.iter().find(|t| t.id == *id);
                let sounds = track.filter(|t| t.kind != TrackKind::Graphics);
                numbers.extend(sounds.map(|t| (Number::Volume, t.volume * 100.0)));
            }
            numbers
        });
        let several = open.map(|open| group::numbers(open, &self.group));
        let wanted = wanted.or(several).unwrap_or_default();
        self.fields
            .retain(|f| wanted.iter().any(|(number, _)| *number == f.number));
        for (number, value) in wanted {
            match self.fields.iter_mut().find(|f| f.number == number) {
                Some(field) if field.value == value => {}
                Some(field) => field.show(value, window, cx),
                None => {
                    let field = self.field(number, value, window, cx);
                    self.fields.push(field);
                }
            }
        }
        self.refresh_colors(window, cx);
        self.refresh_name(window, cx);
        cx.notify();
    }

    fn field(
        &self,
        number: Number,
        value: f64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Field {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(number.text(value)));
        let typed = cx.subscribe_in(&input, window, move |this, _, event, window, cx| {
            match event {
                InputEvent::PressEnter { .. } => {
                    this.commit_typed(window, cx);
                    this.window_focus.focus(window, cx);
                }
                InputEvent::Blur => this.commit_typed(window, cx),
                // Typing replaces the number, as in other editors.
                InputEvent::Focus => {
                    if let Some(field) = this.fields.iter().find(|f| f.number == number) {
                        field.input.update(cx, |i, cx| i.select_all(window, cx));
                    }
                }
                InputEvent::Change => {}
            }
        });
        // The window only draws this panel again when the panel itself asks.
        let mut subscriptions = vec![typed, cx.observe(&input, |_, _, cx| cx.notify())];
        let slider = number.style().slider.map(|(min, max, step)| {
            let slider = cx.new(|_| {
                SliderState::new()
                    .min(min)
                    .max(max)
                    .step(step)
                    .default_value(on_slider(value, min))
            });
            let dragged =
                cx.subscribe_in(
                    &slider,
                    window,
                    move |this, _, event, window, cx| match event {
                        SliderEvent::Change(value) => {
                            let value = from_slider(value.start());
                            this.set_text(number, value, window, cx);
                            this.preview(number, value, cx);
                        }
                        SliderEvent::Release(value) => {
                            this.set(number, from_slider(value.start()), window, cx);
                        }
                    },
                );
            subscriptions.push(dragged);
            subscriptions.push(cx.observe(&slider, |_, _, cx| cx.notify()));
            slider
        });
        Field {
            number,
            value,
            input,
            slider,
            _subscriptions: subscriptions,
        }
    }

    fn set_text(
        &mut self,
        number: Number,
        value: f64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(field) = self.fields.iter().find(|f| f.number == number) {
            let text = number.text(value);
            field
                .input
                .update(cx, |i, cx| i.set_value(text, window, cx));
        }
    }

    /// What the fields belong to.
    fn targets(&self) -> Vec<EffectOwner> {
        match &self.target {
            Some(target) => vec![target.clone()],
            None => self.group.iter().cloned().map(EffectOwner::Clip).collect(),
        }
    }

    fn preview(&mut self, number: Number, value: f64, cx: &mut Context<Self>) {
        let targets = self.targets();
        self.session.update(cx, |s, cx| {
            s.preview(|t| set_numbers(t, &targets, number, value), cx);
        });
    }

    fn set(&mut self, number: Number, value: f64, window: &mut Window, cx: &mut Context<Self>) {
        let targets = self.targets();
        if let (Number::Spot(i, part), [EffectOwner::Clip(id)]) = (number, targets.as_slice()) {
            // Its place in the list can change.
            self.zoomer.update(cx, |z, cx| {
                let change = |spot: &mut _, clip: &_| part.set(spot, clip, value);
                z.change_spot(&number.change(), id, i, change, cx);
            });
        } else {
            self.session.update(cx, |s, cx| {
                let change = |t: &mut Timeline| set_numbers(t, &targets, number, value);
                s.edit(&number.change(), change, cx);
            });
        }
        // The clip may have ended up with another value than was asked for, or
        // with the one it had.
        self.forget(number);
        self.refresh(window, cx);
    }

    /// Makes the next refresh write a field's text again.
    fn forget(&mut self, number: Number) {
        if let Some(field) = self.fields.iter_mut().find(|f| f.number == number) {
            field.value = f64::NAN;
        }
    }

    /// Applies what was typed in a field, or puts back what was there.
    fn commit_typed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let typed = self.fields.iter().find_map(|field| {
            let text = field.input.read(cx).value();
            let changed = !field.value.is_nan() && text.as_ref() != field.number.text(field.value);
            changed.then(|| (field.number, field.number.parse(&text)))
        });
        let Some((number, value)) = typed else { return };
        match value {
            Some(value) => self.set(number, value, window, cx),
            None => self.put_back(window, cx),
        }
    }

    fn put_back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        for field in &mut self.fields {
            let value = field.value;
            field.show(value, window, cx);
        }
        self.put_back_name(window, cx);
    }

    /// Makes one change to the clip that is not a number.
    fn change(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut Timeline, &str) -> Result<(), EditError>,
        cx: &mut Context<Self>,
    ) {
        let Some(EffectOwner::Clip(id)) = self.target.clone() else {
            return;
        };
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| change(t, &id), cx);
        });
    }

    fn set_clip(&mut self, label: &str, setting: ClipSetting, cx: &mut Context<Self>) {
        self.change(label, |t, id| t.set_clip(id, setting), cx);
    }

    /// A number with its name, its slider if it has one, and its text.
    fn row(&self, number: Number) -> Option<Div> {
        let field = self.fields.iter().find(|f| f.number == number)?;
        let label = number.style().label;
        let names = match number {
            Number::Effect(..) => 70.0,
            _ => 54.0,
        };
        Some(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(caption(label).flex_none().w(px(names)))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .px_1()
                        .children(field.slider.as_ref().map(|slider| {
                            Slider::new(slider).accessibility_label(format!("{label} slider"))
                        })),
                )
                .child(self.entry(field)),
        )
    }

    fn entry(&self, field: &Field) -> Div {
        number_box(&field.input, field.number.id(), field.number.style().label)
    }

    /// Two short numbers next to each other.
    fn pair(&self, a: Number, b: Number) -> Div {
        let half = |number| {
            let field = self.fields.iter().find(|f| f.number == number)?;
            Some(
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(caption(number.style().label))
                    .child(self.entry(field)),
            )
        };
        div().flex().gap_3().children(half(a)).children(half(b))
    }

    fn rows(&self, numbers: &[Number]) -> Vec<Div> {
        numbers.iter().filter_map(|n| self.row(*n)).collect()
    }

    fn header(&self, subject: &Subject, cx: &mut Context<Self>) -> Div {
        let clip = subject.clip;
        let open = self.session.read(cx).open.as_ref();
        let item = open.and_then(|o| o.media.iter().find(|m| m.file == clip.file));
        let name = item.map_or(clip.file.clone(), |m| m.details.name.clone());
        let under = self.seen.as_ref().is_some_and(|s| s.under);
        let id = clip.id.clone();
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(
                div()
                    .truncate()
                    .font_weight(FontWeight::MEDIUM)
                    .child(SharedString::from(name)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(caption(match subject.plays() {
                        true => clock(clip.duration()),
                        false => format!("{}, held frame", clock(clip.duration())),
                    }))
                    .when(subject.is_video() && subject.plays(), |row| {
                        row.child(
                            Button::new("freeze")
                                .outline()
                                .xsmall()
                                .label("Freeze frame")
                                .tooltip("Hold the frame at the playhead for 3 seconds")
                                .disabled(!under)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.session.update(cx, |s, cx| s.freeze(&id, cx));
                                })),
                        )
                    }),
            )
    }

    fn put_sound_back(&self, cx: &mut Context<Self>) -> Div {
        let button = Button::new("sound-back")
            .outline()
            .xsmall()
            .label("Put it back")
            .tooltip("Hear it from this clip again, and delete its own clip")
            .on_click(cx.listener(|this, _, _, cx| {
                this.change("Put the sound back", Timeline::restore_audio, cx);
            }));
        div().flex().child(button)
    }

    /// Takes the sound out of a video clip, or locks sound that was taken out.
    fn sound_tools(&self, subject: &Subject, cx: &mut Context<Self>) -> Option<Div> {
        let clip = subject.clip;
        if subject.is_video() {
            if clip.audio_muted {
                return None;
            }
            let open = self.session.read(cx).open.as_ref();
            let name = sound_name(open.map_or(&[], |o| &o.media), clip);
            let extract = Button::new("extract-sound")
                .outline()
                .xsmall()
                .label("Extract the sound")
                .tooltip("Give the sound a clip of its own")
                .on_click(cx.listener(move |this, _, _, cx| {
                    let take = |t: &mut Timeline, id: &str| t.extract_audio(id, &name).map(drop);
                    this.change("Extract the sound", take, cx);
                }));
            return Some(div().flex().child(extract));
        }
        clip.linked_clip.as_ref()?;
        let lock = Checkbox::new("lock-sound")
            .label("Follows its video")
            .xsmall()
            .checked(clip.locked)
            .on_click(cx.listener(|this, on: &bool, _, cx| {
                let on = *on;
                let label = if on {
                    "Lock the sound"
                } else {
                    "Unlock the sound"
                };
                this.change(label, |t, id| t.set_clip_lock(id, on), cx);
            }));
        Some(div().child(lock))
    }

    fn sound_and_speed(&self, subject: &Subject, cx: &mut Context<Self>) -> Vec<Div> {
        let clip = subject.clip;
        let mut sections = vec![];
        if subject.plays() {
            sections.push(
                section("Sound")
                    .children(self.rows(&[Number::Volume]))
                    .children(self.sound_tools(subject, cx))
                    .when(clip.audio_muted, |s| {
                        s.child(caption("The sound was moved to its own clip"))
                            .child(self.put_sound_back(cx))
                    }),
            );
            let presets = SPEEDS.iter().enumerate().map(|(i, &speed)| {
                choice(Button::new(("preset", i)), clip.speed == speed)
                    .xsmall()
                    .label(Number::Speed.text(speed))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.set(Number::Speed, speed, window, cx);
                    }))
            });
            let presets: Vec<_> = presets.collect();
            sections.push(
                section("Speed")
                    .children(self.rows(&[Number::Speed]))
                    .child(div().flex().gap_1().children(presets))
                    .children(self.rows(&[Number::RampIn, Number::RampOut]))
                    .when(clip.speed != 1.0, |s| {
                        s.child(
                            Checkbox::new("pitch")
                                .label("Keep the pitch of the sound")
                                .xsmall()
                                .checked(clip.preserve_pitch)
                                .on_click(cx.listener(|this, keep: &bool, _, cx| {
                                    let keep = *keep;
                                    let change = |t: &mut Timeline, id: &str| {
                                        let clip = t.clip(id).ok_or(EditError::ClipNotFound)?;
                                        let speed = SpeedChange {
                                            preserve_pitch: keep,
                                            ..speed_of(clip)
                                        };
                                        t.set_speed(id, speed)
                                    };
                                    this.change("Change speed", change, cx);
                                })),
                        )
                    }),
            );
        }
        sections.push(section("Fades").children(self.rows(&[Number::FadeIn, Number::FadeOut])));
        sections
    }

    fn picture(&self, subject: &Subject, cx: &mut Context<Self>) -> Div {
        let clip = subject.clip;
        let flip = |id: &'static str, label: &'static str, on: bool, setting: ClipSetting| {
            choice(Button::new(id), on)
                .xsmall()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_clip("Flip", setting, cx);
                }))
        };
        let flips = [
            flip(
                "flip-h",
                "Horizontal",
                clip.flip_h,
                ClipSetting::FlipH(!clip.flip_h),
            ),
            flip(
                "flip-v",
                "Vertical",
                clip.flip_v,
                ClipSetting::FlipV(!clip.flip_v),
            ),
        ];
        let turns = ROTATIONS.iter().enumerate().map(|(i, &(label, rotation))| {
            choice(Button::new(("turn", i)), clip.rotation == rotation)
                .xsmall()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_clip("Rotate", ClipSetting::Rotation(rotation), cx);
                }))
        });
        let turns: Vec<_> = turns.collect();
        let frame = (subject.timeline.width, subject.timeline.height);
        let open = self.session.read(cx).open.as_ref();
        let shape = open.map_or((1.0, 1.0), |o| o.shape(clip));
        let shape = clip.rotation.turn(shape);
        let filling = Placement::filling(shape, frame);
        let place = |id: &'static str, label: &'static str, tip: &'static str, at: Placement| {
            choice(Button::new(id), clip.placement == at)
                .xsmall()
                .label(label)
                .tooltip(tip)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.set_clip("Change size", ClipSetting::Placement(at), cx);
                }))
        };
        let fit = place(
            "fit-frame",
            "Fit",
            "Show the whole picture",
            Placement::FULL,
        );
        // For a picture of the frame's own shape, both are the same.
        let fill = (filling != Placement::FULL)
            .then(|| place("fill-frame", "Fill", "Cover the whole frame", filling));
        section("Picture")
            .children(self.rows(&[Number::Size, Number::X, Number::Y]))
            .child(options("Frame").child(fit).children(fill))
            .child(options("Rotate").children(turns))
            .child(options("Flip").children(flips))
            .when(subject.plays(), |s| {
                s.child(
                    Checkbox::new("reverse")
                        .label("Play backwards (sound stays forwards)")
                        .xsmall()
                        .checked(clip.reverse)
                        .on_click(cx.listener(|this, on: &bool, _, cx| {
                            this.set_clip("Reverse", ClipSetting::Reverse(*on), cx);
                        })),
                )
            })
    }

    fn transitions(&self, subject: &Subject, cx: &mut Context<Self>) -> Option<Div> {
        let sides = [(Side::Before, "Before"), (Side::After, "After")];
        let parts = sides.into_iter().filter_map(|(side, label)| {
            let (other, transition) = subject.neighbor(side)?;
            let id = |what: &str| SharedString::from(format!("{what}-{}", label.to_lowercase()));
            let Some(transition) = transition else {
                return Some(
                    options(label).child(
                        Button::new(id("join"))
                            .outline()
                            .xsmall()
                            .icon(IconName::Plus)
                            .label("Transition")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let add = |t: &mut Timeline, id: &str| {
                                    join(t, id, side, None, TRANSITION_LENGTH)
                                };
                                this.change("Add transition", add, cx);
                            })),
                    ),
                );
            };
            let (from, to) = subject.pair(side, other);
            let (from, to) = (from.id.clone(), to.id.clone());
            let kind = transition.kind;
            let length = transition.span(subject.track).map_or(0.0, |(a, b)| b - a);
            let menu = dropdown(id("kind"), &TRANSITIONS, kind, cx, move |this, kind, cx| {
                let change = |t: &mut Timeline, id: &str| join(t, id, side, Some(kind), length);
                this.change("Change transition", change, cx);
            });
            let remove = Button::new(id("unjoin"))
                .ghost()
                .xsmall()
                .icon(IconName::Close)
                .tooltip("Remove the transition")
                .accessibility_label(format!("Remove the transition {}", label.to_lowercase()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let remove = |t: &mut Timeline, _: &str| {
                        t.remove_transition(&from, &to);
                        Ok(())
                    };
                    this.change("Remove transition", remove, cx);
                }));
            Some(
                div()
                    .flex()
                    .flex_col()
                    .gap_1p5()
                    .child(
                        options(label)
                            .child(menu)
                            .child(div().flex_1())
                            .child(remove),
                    )
                    .children(self.row(Number::Transition(side))),
            )
        });
        let parts: Vec<_> = parts.collect();
        (!parts.is_empty()).then(|| section("Transitions").children(parts))
    }

    fn content(&self, cx: &mut Context<Self>) -> Div {
        let note = |text: &'static str| {
            div()
                .p_3()
                .text_xs()
                .text_color(rgb(theme::FAINT))
                .child(text)
        };
        let Some(open) = &self.session.read(cx).open else {
            return div();
        };
        if open.selected.len() > 1 {
            return self.several(open, cx);
        }
        let timeline: Arc<Timeline> = open.timeline.clone();
        let target = self.target.as_ref();
        if let Some(EffectOwner::Track(id)) = target {
            return self.track(&timeline, id, cx);
        }
        let clip = target.and_then(|target| match target {
            EffectOwner::Clip(id) => Subject::find(&timeline, id),
            EffectOwner::Track(_) => None,
        });
        let Some(subject) = clip else {
            return note("Select a clip to change its settings");
        };
        if subject.track.locked {
            return note("This clip is on a locked track. Unlock the track to change it");
        }
        let page = div()
            .p_3()
            .flex()
            .flex_col()
            .gap_4()
            .child(self.header(&subject, cx))
            .when(subject.is_video(), |c| c.child(self.pages(&subject, cx)));
        if self.show_effects && subject.is_video() {
            let owner = EffectOwner::Clip(subject.clip.id.clone());
            return page.child(self.effects(&timeline, &owner, cx));
        }
        page.children(self.sound_and_speed(&subject, cx))
            .when(subject.is_video(), |c| c.child(self.picture(&subject, cx)))
            .children(self.transitions(&subject, cx))
            .when(subject.is_video() && subject.plays(), |c| {
                c.child(self.hotspots(&subject, cx))
                    .child(self.zooms(&subject, cx))
            })
    }

    /// Switches between a clip's effects and its other settings.
    fn pages(&self, subject: &Subject, cx: &mut Context<Self>) -> Div {
        let on = |kind: &&EffectKind| subject.clip.effects.is_enabled(**kind);
        let count = EffectKind::ALL.iter().filter(on).count();
        let effects = match count {
            0 => "Effects".to_string(),
            _ => format!("Effects ({count})"),
        };
        let page = |id: &'static str, label: String, effects: bool| {
            choice(Button::new(id), self.show_effects == effects)
                .xsmall()
                .flex_1()
                .label(label)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.show_effects = effects;
                    cx.notify();
                }))
        };
        div()
            .flex()
            .gap_1()
            .child(page("show-settings", "Settings".into(), false))
            .child(page("show-effects", effects, true))
    }
}

pub fn section(title: &'static str) -> Div {
    div().flex().flex_col().gap_1p5().child(
        div()
            .text_xs()
            .font_weight(FontWeight::SEMIBOLD)
            .child(title),
    )
}

/// A row of buttons with a name in front.
fn options(label: &'static str) -> Div {
    div()
        .flex()
        .items_center()
        .gap_1()
        .child(caption(label).flex_none().w(px(58.0)))
}

/// A button that shows what is chosen and opens the other options.
fn dropdown<T, F>(
    id: impl Into<ElementId>,
    options: &'static [(&'static str, T)],
    now: T,
    cx: &Context<Inspector>,
    choose: F,
) -> AnyElement
where
    T: Copy + PartialEq + 'static,
    F: Fn(&mut Inspector, T, &mut Context<Inspector>) + Clone + 'static,
{
    let name = options.iter().find(|(_, option)| *option == now);
    let this = cx.entity();
    Button::new(id)
        .outline()
        .xsmall()
        .label(name.map_or("", |(name, _)| name))
        .dropdown_caret(true)
        .dropdown_menu(move |menu, _, _| {
            options.iter().fold(menu, |menu, &(name, option)| {
                let (this, choose) = (this.clone(), choose.clone());
                let item = PopupMenuItem::new(name).checked(option == now);
                menu.item(item.on_click(move |_, _, cx| {
                    this.update(cx, |this, cx| choose(this, option, cx));
                }))
            })
        })
        .into_any_element()
}

/// Sliders count in `f32`, which turns 0.3 into 0.30000001.
pub fn from_slider(value: f32) -> f64 {
    (f64::from(value) * 1000.0).round() / 1000.0
}

/// Where a slider stands. At its start if the clips have different values.
fn on_slider(value: f64, start: f32) -> f32 {
    if value == MIXED { start } else { value as f32 }
}

impl Field {
    /// Shows a value that was changed elsewhere.
    fn show(&mut self, value: f64, window: &mut Window, cx: &mut gpui_kit::App) {
        self.value = value;
        let text = self.number.text(value);
        self.input.update(cx, |i, cx| i.set_value(text, window, cx));
        if let Some(slider) = &self.slider {
            let low = self.number.style().range.0 as f32;
            slider.update(cx, |s, cx| s.set_value(on_slider(value, low), window, cx));
        }
    }
}

impl Render for Inspector {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("inspector")
            .size_full()
            .overflow_y_scroll()
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                this.put_back(window, cx);
                this.window_focus.focus(window, cx);
            }))
            .child(self.content(cx))
    }
}

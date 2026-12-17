//! The panel with the settings of the selected graphic.

use ave_core::edit::{Edge, EditError};
use ave_core::keyframes::Spot;
use ave_core::model::{Id, Overlay, Timeline, new_id};
use ave_core::overlays::{MAX_MOTION, Motion, MotionKind};
use ave_core::transcript::{Word, retimed};
use ave_graphics::script::{NAME, SCRIPT};
use ave_graphics::{Color, Field, Graphic, Kind, graphic_of};
use ave_store::{Edit, MediaKind};
use ave_tools::{heard, is_audiogram, track_of};
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::color_picker::{ColorPickerEvent, ColorPickerState, ColorSelect};
use gpui_kit::component::input::{Input, InputEvent, InputState, Textarea, TextareaState};
use gpui_kit::component::menu::{DropdownMenu, PopupMenuItem};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::{Disableable, IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    App, Context, Div, Entity, EventEmitter, FocusHandle, FontWeight, Hsla, Rgba, SharedString,
    Subscription, TestSupportExt, Window, div, px, rgb,
};
use serde_json::{Value, json};

use crate::Cancel;
use crate::ai::{Ai, Target, Wish};
use crate::inspector::{EASINGS, from_slider, section};
use crate::layout::clock;
use crate::session::{Session, frame_start};
use crate::theme;
use crate::timeline::graphic_name;
use crate::widgets::{caption, number_box, options, picker};
use crate::works::Works;

const MOTIONS: [(&str, MotionKind); 7] = [
    ("None", MotionKind::None),
    ("Fade", MotionKind::Fade),
    ("Left", MotionKind::Left),
    ("Right", MotionKind::Right),
    ("Top", MotionKind::Top),
    ("Bottom", MotionKind::Bottom),
    ("Scale", MotionKind::Scale),
];
const WEIGHTS: [(&str, &str); 9] = [
    ("Thin", "100"),
    ("Extra light", "200"),
    ("Light", "300"),
    ("Normal", "normal"),
    ("Medium", "500"),
    ("Semibold", "600"),
    ("Bold", "bold"),
    ("Extra bold", "800"),
    ("Black", "900"),
];
const SHADOWS: [(&str, &str); 4] = [
    ("None", ""),
    ("Soft", "0 2px 8px rgba(0,0,0,0.5)"),
    ("Strong", "0 2px 8px rgba(0,0,0,0.85)"),
    ("Sharp", "3px 3px 0px rgba(0,0,0,0.9)"),
];
/// Every computer has something for these.
const PLAIN_FONTS: [(&str, &str); 3] = [
    ("Sans serif", "sans-serif"),
    ("Serif", "serif"),
    ("Monospace", "monospace"),
];
/// A slider with more steps than this cannot be aimed.
const MOST_STEPS: f64 = 1000.0;
/// In the name of a graphic that is kept in a style guide.
const MOST_LETTERS: usize = 40;

/// One value of a graphic. All of them are read and written as JSON, like the
/// settings that differ per graphic.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Slot {
    Start,
    End,
    X,
    Y,
    Width,
    Height,
    Rotation,
    Opacity,
    EnterSeconds,
    ExitSeconds,
    /// When a keyframe is.
    KeyTime(usize),
    Setting(&'static str),
    /// In a list: its setting, which item, and the item's setting.
    Item(&'static str, usize, &'static str),
}

struct Range {
    least: f64,
    most: f64,
    step: f64,
    unit: &'static str,
    slider: bool,
}

enum Widget {
    Number(Entity<InputState>, Option<Entity<SliderState>>),
    Text(Entity<InputState>),
    LongText(Entity<TextareaState>),
    Color(Entity<ColorPickerState>),
}

struct Entry {
    slot: Slot,
    /// As last shown. Null when it has to be shown again.
    value: Value,
    /// A color that was chosen but not yet made into an edit, as the picker
    /// reports every movement.
    chosen: Option<Value>,
    widget: Widget,
    _subscriptions: Vec<Subscription>,
}

pub enum Event {
    /// People want to see the script of this graphic.
    Script(Id),
}

impl EventEmitter<Event> for GraphicForm {}

pub struct GraphicForm {
    session: Entity<Session>,
    ai: Entity<Ai>,
    works: Entity<Works>,
    /// What the AI should change about a graphic with a script.
    wish: Entity<TextareaState>,
    /// Where the keys go when a field is done.
    window_focus: FocusHandle,
    target: Option<Id>,
    /// The moment that the fields are about.
    moment: f64,
    entries: Vec<Entry>,
    seen: Option<Seen>,
    /// Everything typed without leaving a field is undone together.
    typing: String,
    /// The graphic that was kept in a style guide last.
    kept: Option<Kept>,
    _subscriptions: Vec<Subscription>,
}

/// A graphic that was kept, and what there is to tell about it.
struct Kept {
    graphic: Id,
    guide: String,
    name: String,
}

#[derive(PartialEq)]
struct Seen {
    overlay: Overlay,
    /// The moment that the fields are about if it has keyframes, and which one
    /// is there.
    moment: f64,
    key: Option<usize>,
    locked: bool,
    /// The pictures of the project, as file and name.
    pictures: Vec<(String, String)>,
    /// The style guides, as id and name.
    guides: Vec<(Id, String)>,
}

impl Seen {
    fn new(session: &Session) -> Option<Self> {
        let open = session.open.as_ref()?;
        let overlay = open.graphic()?.clone();
        let pictures = open.media.iter().filter(|m| m.kind == MediaKind::Image);
        let now = frame_start(&open.timeline, open.player.position());
        let moves = !overlay.keyframes.is_empty();
        // Others look the same wherever the playhead is.
        let moment = open.timeline.moment_of(&overlay.id, now).filter(|_| moves);
        let moment = moment.unwrap_or(overlay.start);
        Some(Self {
            moment,
            key: open.timeline.keyframe_at(&overlay.id, now),
            locked: open.timeline.track_of(&overlay.id)?.locked,
            pictures: pictures
                .map(|m| (m.file.clone(), m.details.name.clone()))
                .collect(),
            guides: session
                .guides
                .iter()
                .map(|g| (g.id.clone(), g.name.clone()))
                .collect(),
            overlay,
        })
    }
}

/// Whole numbers without a decimal point, so that 24 and 24.0 are the same.
fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 1e15 {
        (value as i64).into()
    } else {
        value.into()
    }
}

fn rounded(value: f64) -> Value {
    number((value * 1000.0).round() / 1000.0)
}

/// What people call a graphic with a script.
static NAME_FIELD: Field = Field {
    key: NAME,
    label: "Name",
    kind: Kind::Text("AI graphic"),
};

fn setting(graphic: &Graphic, key: &str) -> Option<&'static Field> {
    graphic.fields.iter().find(|f| f.key == key)
}

/// The settings of the items in a list.
fn item_fields(field: &'static Field) -> &'static [Field] {
    match field.kind {
        Kind::List { fields, .. } => fields,
        _ => &[],
    }
}

/// A list as it is now, also when the project does not mention it.
fn items(overlay: &Overlay, field: &Field) -> Vec<Value> {
    let given = overlay.properties.get(field.key).and_then(Value::as_array);
    let given = given.cloned();
    given.unwrap_or_else(|| field.start().as_array().cloned().unwrap_or_default())
}

impl Slot {
    fn id(self) -> String {
        match self {
            Self::Setting(key) => format!("setting-{key}"),
            Self::Item(list, i, key) => format!("setting-{list}-{i}-{key}"),
            Self::KeyTime(i) => format!("keyframe-{i}"),
            _ => format!("graphic-{self:?}").to_lowercase(),
        }
    }

    fn field(self, overlay: &Overlay) -> Option<&'static Field> {
        if self == Self::Setting(NAME) {
            return (overlay.component == SCRIPT).then_some(&NAME_FIELD);
        }
        let graphic = graphic_of(&overlay.component, &overlay.properties)?;
        match self {
            Self::Setting(key) => setting(graphic, key),
            Self::Item(list, _, key) => item_fields(setting(graphic, list)?)
                .iter()
                .find(|f| f.key == key),
            _ => None,
        }
    }

    fn label(self, overlay: &Overlay) -> &'static str {
        match self {
            Self::Start => "Start",
            Self::End => "End",
            Self::X => "X",
            Self::Y => "Y",
            Self::Width => "Width",
            Self::Height => "Height",
            Self::Rotation => "Rotation",
            Self::Opacity => "Opacity",
            Self::EnterSeconds => "Enter time",
            Self::ExitSeconds => "Exit time",
            Self::KeyTime(_) => "Keyframe",
            Self::Setting(_) | Self::Item(..) => self.field(overlay).map_or("", |f| f.label),
        }
    }

    /// What numbers it takes. Nothing if it is not a number.
    fn range(self, overlay: &Overlay) -> Option<Range> {
        let range = |least, most, step, unit, slider| Range {
            least,
            most,
            step,
            unit,
            slider,
        };
        Some(match self {
            Self::Start | Self::End | Self::KeyTime(_) => range(0.0, f64::MAX, 0.1, " s", false),
            Self::X | Self::Y => range(-1000.0, 1000.0, 0.1, "%", false),
            Self::Width | Self::Height => range(0.1, 1000.0, 0.1, "%", false),
            Self::Rotation => range(-360.0, 360.0, 1.0, "°", true),
            Self::Opacity => range(0.0, 100.0, 1.0, "%", true),
            Self::EnterSeconds | Self::ExitSeconds => range(0.0, MAX_MOTION, 0.1, " s", true),
            Self::Setting(_) | Self::Item(..) => match self.field(overlay)?.kind {
                Kind::Number {
                    least, most, step, ..
                } => range(least, most, step, "", (most - least) / step <= MOST_STEPS),
                _ => return None,
            },
        })
    }

    /// What it is at a moment on the timeline.
    fn read(self, overlay: &Overlay, moment: f64) -> Value {
        let spot = overlay.spot_at(moment);
        let place = spot.placement;
        match self {
            Self::Start => rounded(overlay.start),
            Self::End => rounded(overlay.end),
            Self::X => rounded(place.x),
            Self::Y => rounded(place.y),
            Self::Width => rounded(place.width),
            Self::Height => rounded(place.height),
            Self::Rotation => rounded(spot.rotation),
            Self::Opacity => rounded(spot.opacity * 100.0),
            Self::EnterSeconds => rounded(overlay.enter.seconds),
            Self::ExitSeconds => rounded(overlay.exit.seconds),
            Self::KeyTime(i) => match overlay.keyframes.get(i) {
                Some(keyframe) => rounded(overlay.origin() + keyframe.time),
                None => Value::Null,
            },
            Self::Setting(_) | Self::Item(..) => {
                let Some(field) = self.field(overlay) else {
                    return Value::Null;
                };
                let given = match self {
                    Self::Item(list, i, key) => {
                        let graphic = graphic_of(&overlay.component, &overlay.properties);
                        let list = graphic.and_then(|g| setting(g, list));
                        let items = list.map(|list| items(overlay, list)).unwrap_or_default();
                        items.get(i).and_then(|item| item.get(key)).cloned()
                    }
                    _ => overlay.properties.get(field.key).cloned(),
                };
                let start = field.start();
                let fits = |v: &Value| {
                    v.is_string() == start.is_string()
                        && v.is_number() == start.is_number()
                        && v.is_boolean() == start.is_boolean()
                };
                let value = given.filter(fits).unwrap_or(start);
                match value.as_f64() {
                    Some(value) => rounded(value),
                    None => value,
                }
            }
        }
    }

    fn write(
        self,
        timeline: &mut Timeline,
        id: &str,
        moment: f64,
        value: &Value,
    ) -> Result<(), EditError> {
        let as_number = || value.as_f64().ok_or(EditError::InvalidValue);
        match self {
            Self::Start => {
                return timeline
                    .trim_overlay(id, Edge::Start, as_number()?)
                    .map(drop);
            }
            Self::End => return timeline.trim_overlay(id, Edge::End, as_number()?).map(drop),
            Self::KeyTime(i) => return timeline.move_keyframe(id, i, as_number()?).map(drop),
            _ => {}
        }
        let given = match self {
            Self::Setting(_) | Self::Item(..) => 0.0,
            _ => as_number()?,
        };
        let place: Option<fn(&mut Spot) -> &mut f64> = match self {
            Self::X => Some(|s| &mut s.placement.x),
            Self::Y => Some(|s| &mut s.placement.y),
            Self::Width => Some(|s| &mut s.placement.width),
            Self::Height => Some(|s| &mut s.placement.height),
            Self::Rotation => Some(|s| &mut s.rotation),
            Self::Opacity => Some(|s| &mut s.opacity),
            _ => None,
        };
        if let Some(place) = place {
            let scale = if self == Self::Opacity { 100.0 } else { 1.0 };
            return timeline.change_spot(id, moment, |spot| *place(spot) = given / scale);
        }
        timeline.change_overlay(id, |o| match self {
            Self::EnterSeconds => o.enter.seconds = given,
            Self::ExitSeconds => o.exit.seconds = given,
            Self::Setting(key) => {
                o.properties.insert(key.into(), value.clone());
            }
            Self::Item(list, i, key) => {
                change_list(o, list, |items| {
                    let Some(Value::Object(item)) = items.get_mut(i) else {
                        return;
                    };
                    item.insert(key.into(), value.clone());
                    if let (Some(text), Some(words)) = (value.as_str(), item.get_mut("words"))
                        && key == "text"
                    {
                        *words = retimed_words(words, text);
                    }
                });
            }
            _ => {}
        })
    }

    fn change(self, overlay: &Overlay) -> String {
        match self {
            Self::Start | Self::End => "Trim graphic".into(),
            Self::X | Self::Y => "Move graphic".into(),
            Self::Width | Self::Height => "Resize graphic".into(),
            Self::KeyTime(_) => "Move keyframe".into(),
            _ => format!("Change {}", self.label(overlay).to_lowercase()),
        }
    }
}

fn change_list(overlay: &mut Overlay, list: &str, change: impl FnOnce(&mut Vec<Value>)) {
    let graphic = graphic_of(&overlay.component, &overlay.properties);
    if let Some(field) = graphic.and_then(|g| setting(g, list)) {
        let mut items = items(overlay, field);
        change(&mut items);
        overlay.properties.insert(list.into(), items.into());
    }
}

/// The words of a phrase in captions after its text was changed. They keep their
/// times where they can.
fn retimed_words(words: &Value, text: &str) -> Value {
    let old = words.as_array().into_iter().flatten().filter_map(|w| {
        Some(Word {
            text: w["text"].as_str()?.into(),
            start: w["start"].as_f64()?,
            end: w["end"].as_f64()?,
        })
    });
    let new = retimed(&old.collect::<Vec<_>>(), text).into_iter();
    new.map(|w| json!({"text": w.text, "start": w.start, "end": w.end}))
        .collect()
}

/// The settings that people can change here. Captions of a track get their words
/// from its transcript, and can have hundreds of phrases.
fn own_fields(overlay: &Overlay) -> impl Iterator<Item = &'static Field> + use<> {
    let graphic = graphic_of(&overlay.component, &overlay.properties);
    let has_transcript = track_of(overlay).is_some();
    let fields = graphic.map_or(&[][..], |g| g.fields).iter();
    fields.filter(move |f| !(has_transcript && f.key == "spans"))
}

/// At most two decimals.
fn number_text(value: &Value, unit: &str) -> String {
    let value = value.as_f64().unwrap_or_default();
    let value = (value * 100.0).round() / 100.0;
    // Without a minus sign in front of zero.
    format!("{}{unit}", if value == 0.0 { 0.0 } else { value })
}

fn read_number(text: &str, range: &Range) -> Option<Value> {
    let text = text.trim();
    let text = text.strip_suffix(range.unit.trim()).unwrap_or(text);
    let value: f64 = text.trim().replace(',', ".").parse().ok()?;
    let fits = value.is_finite().then_some(value)?;
    Some(number(fits.clamp(range.least, range.most)))
}

fn to_screen(text: &str) -> Option<Hsla> {
    let color = Color::parse(text).filter(|c| !c.is_clear())?;
    let [r, g, b, a] = color.0;
    Some(Rgba { r, g, b, a }.into())
}

fn from_screen(color: Hsla) -> Value {
    let Rgba { r, g, b, a } = color.into();
    Color([r, g, b, a]).css().into()
}

impl Entry {
    /// Shows a value that was changed elsewhere.
    fn show(&mut self, value: Value, unit: &str, window: &mut Window, cx: &mut App) {
        let text = value.as_str().unwrap_or_default().to_owned();
        match &self.widget {
            Widget::Number(input, slider) => {
                let text = number_text(&value, unit);
                input.update(cx, |i, cx| i.set_value(text, window, cx));
                if let Some(slider) = slider {
                    let value = value.as_f64().unwrap_or_default() as f32;
                    slider.update(cx, |s, cx| s.set_value(value, window, cx));
                }
            }
            Widget::Text(input) => input.update(cx, |i, cx| i.set_value(text, window, cx)),
            Widget::LongText(input) => input.update(cx, |i, cx| i.set_value(text, window, cx)),
            Widget::Color(picker) => picker.update(cx, |p, cx| match to_screen(&text) {
                Some(color) => p.set_value(color, window, cx),
                None => p.clear_value(window, cx),
            }),
        }
        self.chosen = None;
        self.value = value;
    }
}

impl GraphicForm {
    pub fn new(
        session: Entity<Session>,
        ai: Entity<Ai>,
        works: Entity<Works>,
        window_focus: FocusHandle,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let changed = cx.observe_in(&session, window, |this, _, window, cx| {
            let seen = Seen::new(this.session.read(cx));
            if seen != this.seen {
                this.seen = seen;
                this.refresh(window, cx);
            }
        });
        let wish = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .placeholder("Make the title bigger")
        });
        let asked = cx.subscribe_in(&wish, window, |this, _, event, window, cx| match event {
            InputEvent::PressEnter {
                secondary: true, ..
            } => this.ask(window, cx),
            _ => cx.notify(),
        });
        let worked = cx.observe(&ai, |_, _, cx| cx.notify());
        let listened = cx.observe(&works, |_, _, cx| cx.notify());
        Self {
            session,
            ai,
            works,
            wish,
            window_focus,
            target: None,
            moment: 0.0,
            entries: vec![],
            seen: None,
            typing: new_id(),
            kept: None,
            _subscriptions: vec![changed, asked, worked, listened],
        }
    }

    /// Brings the fields in line with the selected graphic.
    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let target = self.seen.as_ref().map(|s| s.overlay.id.clone());
        let moment = self.seen.as_ref().map_or(0.0, |s| s.moment);
        if self.target != target || self.moment != moment {
            // Clicking something else must not throw away what was typed.
            self.commit(cx);
            self.moment = moment;
        }
        if self.target != target {
            self.target = target;
            self.entries.clear();
            self.typing = new_id();
            self.wish.update(cx, |w, cx| w.set_value("", window, cx));
        }
        let Some(overlay) = self.seen.as_ref().map(|s| s.overlay.clone()) else {
            cx.notify();
            return;
        };
        let wanted = wanted(&overlay);
        self.entries.retain(|e| wanted.contains(&e.slot));
        for slot in wanted {
            let value = slot.read(&overlay, moment);
            let unit = slot.range(&overlay).map_or("", |r| r.unit);
            match self.entries.iter_mut().find(|e| e.slot == slot) {
                Some(entry) if entry.value == value => {}
                Some(entry) => entry.show(value, unit, window, cx),
                None => {
                    if let Some(entry) = self.entry(slot, value, &overlay, window, cx) {
                        self.entries.push(entry);
                    }
                }
            }
        }
        cx.notify();
    }

    /// Makes the widget for a value, if it needs one that remembers things.
    fn entry(
        &self,
        slot: Slot,
        value: Value,
        overlay: &Overlay,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Entry> {
        let text = value.as_str().unwrap_or_default().to_owned();
        // The window only draws this panel again when the panel itself asks.
        let mut subscriptions = vec![];
        let widget = if let Some(range) = slot.range(overlay) {
            let text = number_text(&value, range.unit);
            let input = cx.new(|cx| InputState::new(window, cx).default_value(text));
            subscriptions.push(cx.observe(&input, |_, _, cx| cx.notify()));
            subscriptions.push(cx.subscribe_in(
                &input,
                window,
                move |this, input, event, window, cx| match event {
                    InputEvent::PressEnter { .. } => {
                        this.commit(cx);
                        this.refresh(window, cx);
                        this.window_focus.focus(window, cx);
                    }
                    InputEvent::Blur => {
                        this.commit(cx);
                        this.refresh(window, cx);
                    }
                    // Typing replaces the number, as in other editors.
                    InputEvent::Focus => input.update(cx, |i, cx| i.select_all(window, cx)),
                    InputEvent::Change => {}
                },
            ));
            let slider = range.slider.then(|| {
                let value = value.as_f64().unwrap_or_default() as f32;
                let slider = cx.new(|_| {
                    SliderState::new()
                        .min(range.least as f32)
                        .max(range.most as f32)
                        .step(range.step as f32)
                        .default_value(value)
                });
                subscriptions.push(cx.observe(&slider, |_, _, cx| cx.notify()));
                subscriptions.push(cx.subscribe_in(
                    &slider,
                    window,
                    move |this, _, event, _, cx| match event {
                        SliderEvent::Change(to) => {
                            this.show(slot, &number(from_slider(to.start())), cx);
                        }
                        SliderEvent::Release(to) => {
                            this.set(slot, number(from_slider(to.start())), cx);
                        }
                    },
                ));
                slider
            });
            Widget::Number(input, slider)
        } else {
            match slot.field(overlay)?.kind {
                Kind::Text(_) => {
                    let input = cx.new(|cx| InputState::new(window, cx).default_value(text));
                    subscriptions.push(cx.observe(&input, |_, _, cx| cx.notify()));
                    subscriptions.push(cx.subscribe_in(
                        &input,
                        window,
                        move |this, input, event, window, cx| {
                            let text = input.read(cx).value();
                            this.typed(slot, event, text, cx);
                            if matches!(event, InputEvent::PressEnter { .. }) {
                                this.window_focus.focus(window, cx);
                            }
                        },
                    ));
                    Widget::Text(input)
                }
                Kind::LongText(_) => {
                    let input = cx.new(|cx| {
                        TextareaState::new(window, cx)
                            .auto_grow(2, 12)
                            .default_value(text)
                    });
                    subscriptions.push(cx.observe(&input, |_, _, cx| cx.notify()));
                    subscriptions.push(cx.subscribe(&input, move |this, input, event, cx| {
                        let text = input.read(cx).value();
                        this.typed(slot, event, text, cx);
                    }));
                    Widget::LongText(input)
                }
                Kind::Color(_) => {
                    let picker = cx.new(|cx| {
                        let picker = ColorPickerState::new(window, cx);
                        match to_screen(&text) {
                            Some(color) => picker.default_value(color),
                            None => picker,
                        }
                    });
                    subscriptions.push(cx.subscribe(&picker, move |this, _, event, cx| {
                        if let ColorPickerEvent::Change(Some(color)) = event {
                            this.choose_color(slot, from_screen(*color), cx);
                        }
                    }));
                    subscriptions.push(cx.observe(&picker, |this, picker, cx| {
                        if !picker.read(cx).is_open() {
                            this.commit_colors(cx);
                        }
                        cx.notify();
                    }));
                    Widget::Color(picker)
                }
                _ => return None,
            }
        };
        Some(Entry {
            slot,
            value,
            chosen: None,
            widget,
            _subscriptions: subscriptions,
        })
    }

    /// Text shows in the preview while it is typed.
    fn typed(
        &mut self,
        slot: Slot,
        event: &InputEvent,
        text: SharedString,
        cx: &mut Context<Self>,
    ) {
        match event {
            InputEvent::Change => {
                let value = Value::from(text.as_ref());
                let group = self.typing.clone();
                if self.remember(slot, &value) {
                    self.edit(slot, &value, Some(&group), cx);
                }
            }
            InputEvent::Focus | InputEvent::Blur => self.typing = new_id(),
            InputEvent::PressEnter { .. } => {}
        }
    }

    /// Notes what a widget shows. Returns whether that is something else.
    fn remember(&mut self, slot: Slot, value: &Value) -> bool {
        let Some(entry) = self.entries.iter_mut().find(|e| e.slot == slot) else {
            return true;
        };
        let changed = entry.value != *value;
        entry.value = value.clone();
        changed
    }

    fn choose_color(&mut self, slot: Slot, color: Value, cx: &mut Context<Self>) {
        if self.remember(slot, &color) {
            if let Some(entry) = self.entries.iter_mut().find(|e| e.slot == slot) {
                entry.chosen = Some(color.clone());
            }
            self.show(slot, &color, cx);
        }
    }

    /// Makes the color that was chosen last into an edit.
    fn commit_colors(&mut self, cx: &mut Context<Self>) {
        let chosen = |e: &mut Entry| Some((e.slot, e.chosen.take()?));
        while let Some((slot, color)) = self.entries.iter_mut().find_map(chosen) {
            self.edit(slot, &color, None, cx);
        }
    }

    /// Applies what was typed in number fields, and the chosen colors.
    fn commit(&mut self, cx: &mut Context<Self>) {
        self.commit_colors(cx);
        let Some(overlay) = self.current(cx) else {
            return;
        };
        let mut typed = vec![];
        for entry in &mut self.entries {
            let Widget::Number(input, _) = &entry.widget else {
                continue;
            };
            let Some(range) = entry.slot.range(&overlay) else {
                continue;
            };
            let text = input.read(cx).value();
            if !entry.value.is_null() && text.as_ref() != number_text(&entry.value, range.unit) {
                // It may end up as another value than was asked for.
                entry.value = Value::Null;
                typed.extend(read_number(&text, &range).map(|value| (entry.slot, value)));
            }
        }
        for (slot, value) in typed {
            self.edit(slot, &value, None, cx);
        }
    }

    /// The graphic the fields are about, which may not be selected any more.
    fn current(&self, cx: &App) -> Option<Overlay> {
        let open = self.session.read(cx).open.as_ref()?;
        open.timeline.overlay(self.target.as_ref()?).cloned()
    }

    /// Shows a value in the preview without saving it.
    fn show(&self, slot: Slot, value: &Value, cx: &mut Context<Self>) {
        if let Some(id) = &self.target {
            let moment = self.moment;
            let change = |t: &mut Timeline| slot.write(t, id, moment, value);
            self.session.update(cx, |s, cx| s.preview(change, cx));
        }
    }

    fn set(&mut self, slot: Slot, value: Value, cx: &mut Context<Self>) {
        self.edit(slot, &value, None, cx);
    }

    fn edit(&self, slot: Slot, value: &Value, group: Option<&str>, cx: &mut Context<Self>) {
        if let Some(overlay) = self.current(cx) {
            let label = slot.change(&overlay);
            let moment = self.moment;
            let change = |t: &mut Timeline| slot.write(t, &overlay.id, moment, value);
            let label = Edit {
                label: &label,
                group,
            };
            self.session
                .update(cx, |s, cx| s.edit_in_group(label, change, cx));
        }
    }

    fn change(&self, label: &str, change: impl FnOnce(&mut Overlay), cx: &mut Context<Self>) {
        if let Some(id) = &self.target {
            self.session.update(cx, |s, cx| {
                s.edit(label, |t| t.change_overlay(id, change), cx);
            });
        }
    }

    fn find(&self, slot: Slot) -> Option<&Entry> {
        self.entries.iter().find(|e| e.slot == slot)
    }

    /// A number's text, without its name or slider.
    fn number_input(&self, slot: Slot, overlay: &Overlay) -> Option<Div> {
        let Widget::Number(input, _) = &self.find(slot)?.widget else {
            return None;
        };
        Some(number_box(input, slot.id(), slot.label(overlay)))
    }

    /// Two numbers next to each other.
    fn pair(&self, a: Slot, b: Slot, overlay: &Overlay) -> Div {
        let half = |slot: Slot| {
            div()
                .flex_1()
                .flex()
                .items_center()
                .justify_between()
                .child(caption(slot.label(overlay)))
                .children(self.number_input(slot, overlay))
        };
        div().flex().gap_3().child(half(a)).child(half(b))
    }

    /// A value with its name and whatever it is changed with.
    fn row(&self, slot: Slot, overlay: &Overlay, cx: &mut Context<Self>) -> Div {
        let label = slot.label(overlay);
        let id = SharedString::from(slot.id());
        let control = div().flex_1().min_w_0().flex().items_center().gap_2();
        let named = |control: Div| {
            let name = caption(label).flex_none().w(px(76.0)).truncate();
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(name)
                .child(control)
        };
        match self.find(slot).map(|e| (&e.widget, &e.value)) {
            Some((Widget::Number(_, slider), _)) => {
                let slider = slider.as_ref().map(|slider| {
                    Slider::new(slider).accessibility_label(format!("{label} slider"))
                });
                return named(
                    control
                        .child(div().flex_1().min_w_0().px_1().children(slider))
                        .children(self.number_input(slot, overlay)),
                );
            }
            Some((Widget::Text(input), _)) => {
                let input = Input::new(input).id(id).aria_label(label).xsmall();
                return named(control.child(input));
            }
            // Under its name, for more room.
            Some((Widget::LongText(input), _)) => {
                let input = Textarea::new(input).aria_label(label).xsmall();
                let input = div().id(id).test_support().child(input);
                return div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(caption(label))
                    .child(input);
            }
            Some((Widget::Color(picker), value)) => {
                // Some have a color of their own choosing when none is given.
                let is_optional = slot.field(overlay).is_some_and(|f| f.start() == "");
                let cleared = if is_optional { "" } else { "transparent" };
                let is_clear = to_screen(value.as_str().unwrap_or_default()).is_none();
                let clear = Button::new(SharedString::from(format!("clear-{id}")))
                    .ghost()
                    .xsmall()
                    .icon(IconName::Close)
                    .tooltip("No color")
                    .accessibility_label(format!("No {}", label.to_lowercase()))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.set(slot, cleared.into(), cx);
                    }));
                let picker = ColorSelect::new(picker)
                    .placeholder("None")
                    .accessibility_label(label)
                    .xsmall();
                return named(
                    control
                        .child(div().flex_1().min_w_0().child(picker))
                        .when(!is_clear, |c| c.child(clear)),
                );
            }
            None => {}
        }
        let Some(field) = slot.field(overlay) else {
            return div();
        };
        let now = slot.read(overlay, self.moment);
        let options = |options: &[(&str, &str)]| -> Vec<(String, Value)> {
            let option = |(name, value): &(&str, &str)| (name.to_string(), (*value).into());
            options.iter().map(option).collect()
        };
        match field.kind {
            Kind::Toggle(_) => {
                let toggle = Checkbox::new(id)
                    .label(label)
                    .xsmall()
                    .checked(now == true)
                    .on_click(cx.listener(move |this, on: &bool, _, cx| {
                        this.set(slot, (*on).into(), cx);
                    }));
                div().child(toggle)
            }
            Kind::Choice { options: all, .. } => {
                let option = |(value, name): &(&str, &str)| (name.to_string(), (*value).into());
                let all = all.iter().map(option).collect();
                named(control.child(self.menu(slot, label, now, all, cx)))
            }
            Kind::Weight(_) => {
                // Both ways to write these two are in use.
                let now = match now.as_str() {
                    Some("400") => "normal".into(),
                    Some("700") => "bold".into(),
                    _ => now,
                };
                named(control.child(self.menu(slot, label, now, options(&WEIGHTS), cx)))
            }
            Kind::Shadow(_) => {
                let mut all = options(&SHADOWS);
                let graphic = graphic_of(&overlay.component, &overlay.properties);
                let mut first = graphic.map(Graphic::start).unwrap_or_default();
                let standard = first.remove(field.key).unwrap_or_else(|| field.start());
                let is_known = |all: &[(String, Value)], value: &Value| {
                    all.iter().any(|(_, option)| option == value)
                };
                // The one it starts with stays within reach.
                for (name, value) in [("Standard", standard), ("Custom", now.clone())] {
                    if !is_known(&all, &value) {
                        all.push((name.into(), value));
                    }
                }
                named(control.child(self.menu(slot, label, now, all, cx)))
            }
            Kind::Font(_) => {
                let mut all = options(&PLAIN_FONTS);
                let fonts = ave_graphics::font_names().into_iter();
                all.extend(fonts.map(|name| (name.clone(), name.into())));
                named(control.child(self.menu(slot, label, now, all, cx)))
            }
            Kind::Picture => {
                let pictures = self.seen.iter().flat_map(|s| &s.pictures);
                let all: Vec<_> = pictures
                    .map(|(file, name)| (name.clone(), file.as_str().into()))
                    .collect();
                if all.is_empty() {
                    return named(control.child(caption("Import a picture first")));
                }
                named(control.child(self.menu(slot, label, now, all, cx)))
            }
            _ => div(),
        }
    }

    /// A button that shows what is chosen and opens the other options.
    fn menu(
        &self,
        slot: Slot,
        label: &str,
        now: Value,
        options: Vec<(String, Value)>,
        cx: &Context<Self>,
    ) -> Div {
        let name = options.iter().find(|(_, value)| *value == now);
        let shown = match (name, now.as_str()) {
            (Some((name, _)), _) => name.clone(),
            // Of fonts to try in order, the first says enough.
            (None, Some(other)) => match first_font(other) {
                "" => "None".into(),
                first => first.into(),
            },
            (None, None) => String::new(),
        };
        let this = cx.entity();
        let many = options.len() > 12;
        let button = Button::new(SharedString::from(slot.id()))
            .outline()
            .xsmall()
            .max_w_full()
            .label(shown.clone())
            .accessibility_label(format!("{label}: {shown}"))
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                let menu = if many {
                    menu.scrollable(true).max_h(px(320.0))
                } else {
                    menu
                };
                options.iter().fold(menu, |menu, (name, value)| {
                    let (this, value) = (this.clone(), value.clone());
                    let item = PopupMenuItem::new(name.clone()).checked(value == now);
                    menu.item(item.on_click(move |_, _, cx| {
                        this.update(cx, |this, cx| this.set(slot, value.clone(), cx));
                    }))
                })
            });
        div().min_w_0().overflow_hidden().child(button)
    }

    fn motion(&self, entering: bool, overlay: &Overlay, cx: &mut Context<Self>) -> Div {
        let (name, motion, slot) = match entering {
            true => ("Enter", overlay.enter, Slot::EnterSeconds),
            false => ("Exit", overlay.exit, Slot::ExitSeconds),
        };
        let now = MOTIONS.iter().find(|(_, kind)| *kind == motion.kind);
        let this = cx.entity();
        let choose = move |kind: MotionKind, cx: &mut App| {
            let change = |o: &mut Overlay| {
                let motion = if entering { &mut o.enter } else { &mut o.exit };
                motion.kind = kind;
                if motion.seconds == 0.0 {
                    motion.seconds = Motion::FADE.seconds;
                }
            };
            let label = format!("Change {}", name.to_lowercase());
            this.update(cx, |this, cx| this.change(&label, change, cx));
        };
        let button = Button::new(name)
            .outline()
            .xsmall()
            .label(now.map_or("", |(name, _)| name))
            .accessibility_label(format!("{name} animation"))
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                MOTIONS.iter().fold(menu, |menu, &(name, kind)| {
                    let choose = choose.clone();
                    let item = PopupMenuItem::new(name).checked(kind == motion.kind);
                    menu.item(item.on_click(move |_, _, cx| choose(kind, cx)))
                })
            });
        div()
            .flex()
            .items_center()
            .gap_2()
            .child(caption(name).flex_none().w(px(76.0)))
            .child(div().flex_1().flex().child(button))
            .when(motion.kind != MotionKind::None, |row| {
                row.children(self.number_input(slot, overlay))
            })
    }

    /// Where the graphic is at which time.
    fn keyframes(&self, seen: &Seen, cx: &mut Context<Self>) -> Div {
        let overlay = &seen.overlay;
        let id = overlay.id.clone();
        let count = overlay.keyframes.len();
        let rows = overlay.keyframes.iter().enumerate().map(|(i, keyframe)| {
            let time = overlay.origin() + keyframe.time;
            let is_here = seen.key == Some(i);
            let visit = Button::new(("visit-keyframe", i))
                .ghost()
                .xsmall()
                .label(if is_here { "\u{25c6}" } else { "\u{25c7}" })
                .tooltip("Go there")
                .accessibility_label(format!("Go to keyframe {}", i + 1))
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.session.update(cx, |s, cx| s.go_to(time, cx));
                }));
            let this = cx.entity();
            // The first one is where it starts, so there is no way to it.
            let easing = (i > 0).then(|| {
                let id = id.clone();
                picker(
                    ("keyframe-easing", i),
                    format!("Easing to keyframe {}", i + 1),
                    options(&EASINGS),
                    Some(&keyframe.easing),
                    move |easing, _, cx| {
                        let change = |t: &mut Timeline| t.set_keyframe_easing(&id, i, easing);
                        this.update(cx, |this, cx| this.make("Change easing", change, cx));
                    },
                )
            });
            let of = id.clone();
            let remove = Button::new(("remove-keyframe", i))
                .ghost()
                .xsmall()
                .icon(IconName::Close)
                .tooltip("Remove")
                .accessibility_label(format!("Remove keyframe {}", i + 1))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let remove = |t: &mut Timeline| t.remove_keyframe(&of, i);
                    this.make("Remove keyframe", remove, cx);
                }));
            div()
                .flex()
                .items_center()
                .gap_1()
                .child(visit)
                .children(self.number_input(Slot::KeyTime(i), overlay))
                .child(div().flex_1().min_w_0().flex().children(easing))
                .child(remove)
        });
        let rows: Vec<_> = rows.collect();
        let (of, moment) = (id.clone(), seen.moment);
        let clear = Button::new("clear-keyframes")
            .ghost()
            .xsmall()
            .label("Remove all")
            .on_click(cx.listener(move |this, _, _, cx| {
                let clear = |t: &mut Timeline| t.remove_keyframes(&of, moment);
                this.make("Remove keyframes", clear, cx);
            }));
        let add = Button::new("add-keyframe")
            .outline()
            .xsmall()
            .icon(IconName::Plus)
            .label("Add keyframe")
            .tooltip("Keeps where it is at the playhead")
            .disabled(seen.key.is_some())
            .on_click(cx.listener(|this, _, _, cx| this.add_keyframe(cx)));
        section("Keyframes")
            .children(rows)
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(add)
                    .when(count > 1, |row| row.child(clear)),
            )
            .child(caption(match count {
                0 => "To move, turn, resize or fade it from one moment to another",
                1 => "Go to another time and change its place to make it move there",
                _ => "Changes to its place count at the playhead",
            }))
    }

    /// What an audiogram listens to.
    fn sound(&self, overlay: &Overlay, cx: &mut Context<Self>) -> Div {
        let open = self.session.read(cx).open.as_ref();
        let tracks = open.into_iter().flat_map(|o| &o.timeline.tracks);
        let tracks = tracks.filter(|t| !t.clips.is_empty());
        let mut choices = vec![("Everything heard".into(), None)];
        choices.extend(tracks.map(|t| (SharedString::from(t.name.clone()), Some(t.id.clone()))));
        let now = heard(overlay).map(|track| track.map(Id::from));
        let is_busy = self.works.read(cx).has(std::slice::from_ref(&overlay.id));
        let listen = {
            let (works, id) = (self.works.clone(), overlay.id.clone());
            move |track: Option<Id>, cx: &mut App| {
                let is_busy = works.read(cx).has(std::slice::from_ref(&id));
                if !is_busy {
                    works.update(cx, |w, cx| w.listen_again(id.clone(), track, cx));
                }
            }
        };
        let choose = listen.clone();
        let pick = move |track, _: &mut Window, cx: &mut App| choose(track, cx);
        let about = match now {
            None => "This is an example. Choose what it should listen to",
            Some(_) => "After you edit the sound, let it listen again",
        };
        let again = now.clone().map(|track| {
            Button::new("listen-again")
                .outline()
                .xsmall()
                .label("Listen again")
                .loading(is_busy)
                .on_click(move |_, _, cx| listen(track.clone(), cx))
        });
        section("Sound")
            .child(
                div()
                    .flex()
                    .gap_1()
                    .child(picker(
                        "audiogram-sound",
                        "Sound to show",
                        choices,
                        now.as_ref(),
                        pick,
                    ))
                    .children(again),
            )
            .child(caption(about))
    }

    fn add_keyframe(&mut self, cx: &mut Context<Self>) {
        self.commit(cx);
        let (Some(id), Some(open)) = (&self.target, &self.session.read(cx).open) else {
            return;
        };
        let now = frame_start(&open.timeline, open.player.position());
        let add = |t: &mut Timeline| t.set_keyframe(id, now, None, |_| {});
        self.make("Add keyframe", add, cx);
    }

    fn make<T>(
        &self,
        label: &str,
        change: impl FnOnce(&mut Timeline) -> Result<T, EditError>,
        cx: &mut Context<Self>,
    ) {
        self.session.update(cx, |s, cx| s.edit(label, change, cx));
    }

    fn list(&self, field: &'static Field, overlay: &Overlay, cx: &mut Context<Self>) -> Div {
        let (key, fields) = (field.key, item_fields(field));
        let count = items(overlay, field).len();
        let cards = (0..count).map(|i| {
            // To the place of the one before or after it.
            let swap = |name: &str, icon: IconName, with: Option<usize>| {
                let way = name.to_lowercase();
                Button::new(SharedString::from(format!("{way}-{key}-{i}")))
                    .ghost()
                    .xsmall()
                    .icon(icon)
                    .tooltip(format!("Move {way}"))
                    .accessibility_label(format!("Move item {} {way}", i + 1))
                    .disabled(with.is_none_or(|other| other >= count))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let Some(other) = with else { return };
                        let swap = |o: &mut Overlay| {
                            change_list(o, key, |items| {
                                if i.max(other) < items.len() {
                                    items.swap(i, other);
                                }
                            });
                        };
                        this.change("Move item", swap, cx);
                    }))
            };
            let up = swap("Up", IconName::ChevronUp, i.checked_sub(1));
            let down = swap("Down", IconName::ChevronDown, Some(i + 1));
            let remove = Button::new(SharedString::from(format!("remove-{key}-{i}")))
                .ghost()
                .xsmall()
                .icon(IconName::Close)
                .tooltip("Remove")
                .accessibility_label(format!("Remove item {}", i + 1))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let remove = |o: &mut Overlay| {
                        change_list(o, key, |items| {
                            items.remove(i);
                        });
                    };
                    this.change("Remove item", remove, cx);
                }));
            let rows = fields.iter().map(|f| Slot::Item(key, i, f.key));
            let rows: Vec<_> = rows.map(|slot| self.row(slot, overlay, cx)).collect();
            div()
                .flex()
                .flex_col()
                .gap_1p5()
                .p_2()
                .rounded(px(4.0))
                .bg(rgb(theme::CANVAS))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .child(caption(format!("{}", i + 1)).flex_1())
                        .child(up)
                        .child(down)
                        .child(remove),
                )
                .children(rows)
        });
        let cards: Vec<_> = cards.collect();
        let add = Button::new(SharedString::from(format!("add-{key}")))
            .outline()
            .xsmall()
            .icon(IconName::Plus)
            .label("Add")
            .accessibility_label(format!("Add to {}", field.label.to_lowercase()))
            .on_click(cx.listener(move |this, _, _, cx| {
                let add = |o: &mut Overlay| {
                    change_list(o, key, |items| items.push(Graphic::new_item(fields)));
                };
                this.change("Add item", add, cx);
            }));
        section(field.label)
            .children(cards)
            .child(div().flex().child(add))
    }

    /// Has the AI change the graphic.
    fn ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let request = self.wish.read(cx).value().trim().to_string();
        let project = self.session.read(cx).open.as_ref().map(|o| o.id.clone());
        let (Some(project), Some(id)) = (project, self.target.clone()) else {
            return;
        };
        if request.is_empty() || self.ai.read(cx).is_working() {
            return;
        }
        self.commit(cx);
        let wish = Wish {
            project,
            request,
            target: Target::Graphic(id),
        };
        self.ai.update(cx, |ai, cx| ai.start(wish, cx));
        self.wish.update(cx, |w, cx| w.set_value("", window, cx));
        self.window_focus.focus(window, cx);
    }

    /// What graphics with a script have: their name, and ways to change it.
    fn script(&self, overlay: &Overlay, cx: &mut Context<Self>) -> Div {
        let ai = self.ai.read(cx);
        let progress = ai.progress_of(&overlay.id);
        let is_empty = self.wish.read(cx).value().trim().is_empty();
        let is_working = ai.is_working();
        let id = overlay.id.clone();
        section("Written by AI")
            .child(self.row(Slot::Setting(NAME), overlay, cx))
            .child(caption("What should change?"))
            .child(
                div().id("ai-wish").test_support().child(
                    Textarea::new(&self.wish)
                        .aria_label("What should change?")
                        .xsmall(),
                ),
            )
            .child(
                div()
                    .flex()
                    .gap_2()
                    .child(
                        Button::new("ai-change")
                            .primary()
                            .xsmall()
                            .label("Change it")
                            .tooltip("Command Return")
                            .disabled(is_empty || is_working)
                            .on_click(cx.listener(|this, _, window, cx| this.ask(window, cx))),
                    )
                    .child(
                        Button::new("edit-script")
                            .ghost()
                            .xsmall()
                            .label("Edit script...")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.commit(cx);
                                cx.emit(Event::Script(id.clone()));
                            })),
                    ),
            )
            .children(progress.map(caption))
    }

    /// Keeps the graphic in a style guide, to use it again.
    fn keeper(&self, seen: &Seen, cx: &mut Context<Self>) -> Option<Div> {
        let overlay = &seen.overlay;
        if seen.guides.is_empty() || track_of(overlay).is_some() {
            return None;
        }
        let this = cx.entity();
        let guides = seen.guides.clone();
        // There is often no room left under the button to tell.
        let kept = self.kept.as_ref().filter(|kept| kept.graphic == overlay.id);
        let (label, tip) = match kept {
            Some(kept) => (format!("Saved to {}", kept.guide), kept.name.clone()),
            None => (
                "Save to style guide".into(),
                "Keeps a copy of it there, to use it in other projects".into(),
            ),
        };
        let button = Button::new("save-to-guide")
            .outline()
            .xsmall()
            .max_w_full()
            .label(label)
            .tooltip(tip)
            .dropdown_caret(true)
            .dropdown_menu(move |menu, _, _| {
                let menu = menu.scrollable(true).max_h(px(320.0));
                guides.iter().fold(menu, |menu, (id, name)| {
                    let (this, id, guide) = (this.clone(), id.clone(), name.clone());
                    let item = PopupMenuItem::new(name.clone());
                    menu.item(item.on_click(move |_, _, cx| {
                        this.update(cx, |this, cx| this.keep(&id, &guide, cx));
                    }))
                })
            });
        Some(div().flex().child(button))
    }

    fn keep(&mut self, guide: &str, guide_name: &str, cx: &mut Context<Self>) {
        self.commit(cx);
        let open = self.session.read(cx).open.as_ref();
        let Some(overlay) = open.and_then(|o| o.graphic()).cloned() else {
            return;
        };
        let name: String = graphic_name(&overlay).chars().take(MOST_LETTERS).collect();
        let kept = self
            .session
            .update(cx, |s, cx| s.keep_graphic(&overlay, guide, name.trim(), cx));
        self.kept = kept.map(|name| Kept {
            graphic: overlay.id,
            guide: guide_name.into(),
            name: format!("It is called {name} there"),
        });
        cx.notify();
    }

    fn content(&self, cx: &mut Context<Self>) -> Div {
        let Some(seen) = &self.seen else {
            return div();
        };
        let Seen {
            overlay, locked, ..
        } = seen;
        if *locked {
            return div()
                .p_3()
                .text_xs()
                .text_color(rgb(theme::FAINT))
                .child("This graphic is on a locked track. Unlock the track to change it");
        }
        let graphic = graphic_of(&overlay.component, &overlay.properties);
        let is_script = overlay.component == SCRIPT;
        let name = match graphic {
            _ if is_script => graphic_name(overlay),
            Some(graphic) => graphic.name.into(),
            None => overlay.component.clone(),
        };
        let (lists, plain): (Vec<_>, Vec<_>) = own_fields(overlay)
            .filter(|f| !matches!(f.kind, Kind::Numbers))
            .partition(|f| matches!(f.kind, Kind::List { .. }));
        let rows = plain.iter().map(|f| Slot::Setting(f.key));
        let rows: Vec<_> = rows.map(|slot| self.row(slot, overlay, cx)).collect();
        let lists: Vec<_> = lists.iter().map(|f| self.list(f, overlay, cx)).collect();
        div()
            .p_3()
            .flex()
            .flex_col()
            .gap_4()
            .child(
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
                    .child(caption(clock(overlay.duration()))),
            )
            .when(is_script, |page| page.child(self.script(overlay, cx)))
            .when(is_audiogram(overlay), |page| {
                page.child(self.sound(overlay, cx))
            })
            .when(!rows.is_empty(), |page| {
                page.child(section("Look").children(rows))
            })
            .children(lists)
            .when(track_of(overlay).is_some(), |page| {
                page.child(section("Words").child(caption(
                    "They come from the transcript. Correct them there, then click Update captions",
                )))
            })
            .child(
                section("Place")
                    .child(self.pair(Slot::X, Slot::Y, overlay))
                    .child(self.pair(Slot::Width, Slot::Height, overlay))
                    .child(self.row(Slot::Rotation, overlay, cx))
                    .child(self.row(Slot::Opacity, overlay, cx)),
            )
            .child(self.keyframes(seen, cx))
            .child(
                section("Time")
                    .child(self.pair(Slot::Start, Slot::End, overlay))
                    .child(self.motion(true, overlay, cx))
                    .child(self.motion(false, overlay, cx)),
            )
            .children(self.keeper(seen, cx))
    }
}

/// The first of a list of fonts.
fn first_font(fonts: &str) -> &str {
    fonts
        .split(',')
        .next()
        .unwrap_or_default()
        .trim()
        .trim_matches(['"', '\''])
}

/// Every value of a graphic that is shown, in no particular order.
fn wanted(overlay: &Overlay) -> Vec<Slot> {
    let mut slots = vec![
        Slot::Start,
        Slot::End,
        Slot::X,
        Slot::Y,
        Slot::Width,
        Slot::Height,
        Slot::Rotation,
        Slot::Opacity,
        Slot::EnterSeconds,
        Slot::ExitSeconds,
    ];
    if overlay.component == SCRIPT {
        slots.push(Slot::Setting(NAME));
    }
    for field in own_fields(overlay) {
        slots.push(Slot::Setting(field.key));
        let fields = item_fields(field);
        if !fields.is_empty() {
            for i in 0..items(overlay, field).len() {
                slots.extend(fields.iter().map(|f| Slot::Item(field.key, i, f.key)));
            }
        }
    }
    slots.extend((0..overlay.keyframes.len()).map(Slot::KeyTime));
    slots
}

impl Render for GraphicForm {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("graphic-form")
            .size_full()
            .overflow_y_scroll()
            .on_action(cx.listener(|this, _: &Cancel, window, cx| {
                // Numbers go back to what they were.
                for entry in &mut this.entries {
                    if matches!(entry.widget, Widget::Number(..)) {
                        entry.value = Value::Null;
                    }
                }
                this.refresh(window, cx);
                this.window_focus.focus(window, cx);
            }))
            .child(self.content(cx))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_setting_reads_back_what_is_written() {
        for graphic in ave_graphics::LIBRARY {
            let mut timeline = Timeline::default();
            let overlay = Overlay {
                component: graphic.id.into(),
                end: 5.0,
                ..Overlay::default()
            };
            let id = timeline.add_overlay(overlay).unwrap();
            for slot in wanted(timeline.overlay(&id).unwrap()) {
                let overlay = timeline.overlay(&id).unwrap();
                let value = match slot.read(overlay, 0.0) {
                    Value::String(_) => "other".into(),
                    Value::Bool(on) => (!on).into(),
                    Value::Number(_) if slot == Slot::Start => 1.into(),
                    Value::Number(_) => 2.5.into(),
                    _ => continue,
                };
                slot.write(&mut timeline, &id, 0.0, &value).unwrap();
                let overlay = timeline.overlay(&id).unwrap();
                assert_eq!(slot.read(overlay, 0.0), value, "{} {slot:?}", graphic.id);
            }
        }
    }

    #[test]
    fn numbers_are_read_as_people_write_them() {
        let overlay = Overlay::default();
        let read = |text: &str| read_number(text, &Slot::Opacity.range(&overlay).unwrap());
        assert_eq!(read("50%"), Some(50.into()));
        assert_eq!(read(" 12,5 % "), Some(12.5.into()));
        assert_eq!(read("900"), Some(100.into()));
        assert_eq!(read("half"), None);
        assert_eq!(number_text(&number(-0.001), "°"), "0°");
        assert_eq!(number_text(&12.346.into(), " s"), "12.35 s");
    }
}

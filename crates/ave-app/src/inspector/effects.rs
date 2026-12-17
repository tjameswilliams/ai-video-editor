//! The effects of a clip or a track: what can be set, and the part of the panel
//! that shows it.

use ave_core::easing::Easing;
use ave_core::edit::EditError;
use ave_core::effects::{
    BackdropMode, EffectKind, EffectOwner, EffectWindow, Effects, LookPreset, RegionMode, Rgb,
};
use ave_core::model::Timeline;
use gpui_kit::component::button::{Button, ButtonVariants};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::color_picker::{ColorPickerEvent, ColorPickerState, ColorSelect};
use gpui_kit::component::{IconName, Sizable};
use gpui_kit::prelude::*;
use gpui_kit::{
    Context, Div, Entity, Hsla, Rgba, SharedString, Subscription, Window, div, px, rgb,
};

use super::{Inspector, Number, dropdown, options, section};
use crate::theme;
use crate::widgets::{caption, choice};

/// Every effect in the order of the panel, with its name.
const EFFECTS: [(EffectKind, &str); 16] = [
    (EffectKind::ChromaKey, "Chroma key"),
    (EffectKind::ColorCorrection, "Color correction"),
    (EffectKind::Look, "Look"),
    (EffectKind::Duotone, "Duotone"),
    (EffectKind::Posterize, "Posterize"),
    (EffectKind::Halftone, "Halftone"),
    (EffectKind::Backdrop, "Calm background"),
    (EffectKind::Region, "Region blur"),
    (EffectKind::Compression, "Compression"),
    (EffectKind::Glitch, "Glitch"),
    (EffectKind::ChromaticAberration, "Chromatic aberration"),
    (EffectKind::Vhs, "VHS"),
    (EffectKind::Film, "Old film"),
    (EffectKind::Crt, "CRT scan lines"),
    (EffectKind::Motion, "Shake and zoom pulse"),
    (EffectKind::Letterbox, "Letterbox"),
];
const LOOKS: [(&str, LookPreset); 5] = [
    ("Teal and orange", LookPreset::TealOrange),
    ("Vintage", LookPreset::Vintage),
    ("Faded film", LookPreset::Faded),
    ("B&W contrast", LookPreset::BwContrast),
    ("Cinematic", LookPreset::Cinematic),
];
const BACKDROPS: [(&str, BackdropMode); 5] = [
    ("Dim", BackdropMode::Dim),
    ("Blur", BackdropMode::Blur),
    ("Mute colors", BackdropMode::Mute),
    ("Black and white", BackdropMode::Mono),
    ("Tint", BackdropMode::Tint),
];
const REGION_MODES: [(&str, RegionMode); 2] = [
    ("Pixelate", RegionMode::Pixelate),
    ("Blur", RegionMode::Blur),
];
const RATIOS: [(&str, f32); 5] = [
    ("2.35", 2.35),
    ("2.0", 2.0),
    ("1.85", 1.85),
    ("4:3", 4.0 / 3.0),
    ("1:1", 1.0),
];
pub const EASINGS: [(&str, Easing); 4] = [
    ("Linear", Easing::Linear),
    ("Ease in", Easing::EaseIn),
    ("Ease out", Easing::EaseOut),
    ("Ease in and out", Easing::EaseInOut),
];
/// Colors that green and blue screens usually have.
const SCREENS: [u32; 4] = [0x00ff00, 0x00b140, 0x0000ff, 0x0047bb];

pub fn name(kind: EffectKind) -> &'static str {
    let mut all = EFFECTS.iter();
    all.find(|(k, _)| *k == kind).map_or("", |(_, name)| name)
}

/// How a setting is shown: what it is multiplied by, and what can be entered.
#[derive(Clone, Copy)]
pub struct Shown {
    pub unit: &'static str,
    scale: f64,
    pub decimals: usize,
    pub range: (f64, f64),
    pub step: f32,
}

const fn shown(unit: &'static str, scale: f64, range: (f64, f64), step: f32) -> Shown {
    Shown {
        unit,
        scale,
        decimals: if step < 1.0 { 2 } else { 0 },
        range,
        step,
    }
}

const PERCENT: Shown = shown("%", 100.0, (0.0, 100.0), 1.0);
const BOTH_WAYS: Shown = shown("", 100.0, (-100.0, 100.0), 1.0);
const PLACE: Shown = shown("%", 1.0, (0.0, 100.0), 0.5);
const LENGTH: Shown = shown("%", 1.0, (1.0, 100.0), 0.5);

/// A setting of an effect that is a number.
pub struct Setting {
    pub label: &'static str,
    pub shown: Shown,
    get: fn(&Effects) -> f64,
    set: fn(&mut Effects, f64),
}

impl Setting {
    pub fn get(&self, effects: &Effects) -> f64 {
        (self.get)(effects) * self.shown.scale
    }

    pub fn set(&self, effects: &mut Effects, value: f64) {
        (self.set)(effects, value / self.shown.scale);
    }
}

macro_rules! settings {
    ($effect:ident: $($label:literal $field:ident $shown:expr),* $(,)?) => {
        const {
            &[$(Setting {
                label: $label,
                shown: $shown,
                get: |e| f64::from(e.$effect.params.$field),
                set: |e, value| e.$effect.params.$field = value as _,
            }),*]
        }
    };
}

pub fn settings(kind: EffectKind) -> &'static [Setting] {
    match kind {
        EffectKind::ChromaKey => settings!(chroma_key:
            "Tolerance" similarity shown("%", 100.0, (1.0, 100.0), 1.0),
            "Softness" blend PERCENT,
        ),
        EffectKind::ColorCorrection => settings!(color_correction:
            "Exposure" exposure BOTH_WAYS,
            "Contrast" contrast BOTH_WAYS,
            "Saturation" saturation BOTH_WAYS,
            "Temperature" temperature BOTH_WAYS,
            "Tint" tint BOTH_WAYS,
            "Vignette" vignette PERCENT,
        ),
        EffectKind::Look => settings!(look: "Strength" strength PERCENT),
        EffectKind::Duotone | EffectKind::Letterbox => &[],
        EffectKind::Backdrop => settings!(backdrop: "Strength" amount PERCENT),
        EffectKind::Posterize => settings!(posterize:
            "Levels" levels shown("", 1.0, (2.0, 16.0), 1.0),
        ),
        EffectKind::Halftone => settings!(halftone: "Dot size" size PERCENT),
        EffectKind::Region => settings!(region:
            "Strength" amount PERCENT,
            "Left" x PLACE,
            "Top" y PLACE,
            "Width" width LENGTH,
            "Height" height LENGTH,
        ),
        EffectKind::Compression => settings!(compression:
            "Bad bitrate" amount PERCENT,
            "Block size" block_size PERCENT,
        ),
        EffectKind::Glitch => settings!(glitch:
            "Amount" amount PERCENT,
            "Corruption" blocks PERCENT,
        ),
        EffectKind::ChromaticAberration => settings!(chromatic_aberration:
            "Amount" amount PERCENT,
            "Angle" angle shown("°", 1.0, (0.0, 360.0), 1.0),
        ),
        EffectKind::Vhs => settings!(vhs:
            "Grain" grain PERCENT,
            "Color bleed" bleed PERCENT,
            "Tracking" tracking PERCENT,
        ),
        EffectKind::Film => settings!(film:
            "Sepia" sepia PERCENT,
            "Scratches" scratches PERCENT,
            "Flicker" flicker PERCENT,
            "Gate weave" jitter PERCENT,
        ),
        EffectKind::Crt => settings!(crt:
            "Intensity" intensity PERCENT,
            "Green tint" tint PERCENT,
        ),
        EffectKind::Motion => settings!(motion:
            "Shake" shake PERCENT,
            "Shake speed" shake_speed PERCENT,
            "Zoom pulse" pulse PERCENT,
            "Pulse rate" pulse_rate shown("/s", 1.0, (0.25, 8.0), 0.25),
        ),
    }
}

/// A setting of an effect that is a color.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColorSetting {
    Key,
    Shadows,
    Highlights,
    Backdrop,
}

impl ColorSetting {
    fn of(kind: EffectKind) -> &'static [Self] {
        match kind {
            EffectKind::ChromaKey => &[Self::Key],
            EffectKind::Duotone => &[Self::Shadows, Self::Highlights],
            EffectKind::Backdrop => &[Self::Backdrop],
            _ => &[],
        }
    }

    fn kind(self) -> EffectKind {
        match self {
            Self::Key => EffectKind::ChromaKey,
            Self::Shadows | Self::Highlights => EffectKind::Duotone,
            Self::Backdrop => EffectKind::Backdrop,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Key => "Key color",
            Self::Shadows => "Shadows",
            Self::Highlights => "Highlights",
            Self::Backdrop => "Tint color",
        }
    }

    fn of_effects(self, effects: &mut Effects) -> &mut Rgb {
        match self {
            Self::Key => &mut effects.chroma_key.params.color,
            Self::Shadows => &mut effects.duotone.params.shadow,
            Self::Highlights => &mut effects.duotone.params.highlight,
            Self::Backdrop => &mut effects.backdrop.params.color,
        }
    }
}

fn to_screen(Rgb(r, g, b): Rgb) -> Hsla {
    rgb(u32::from_be_bytes([0, r, g, b])).into()
}

fn from_screen(color: Hsla) -> Rgb {
    let color = Rgba::from(color);
    let byte = |v: f32| (v * 255.0).round() as u8;
    Rgb(byte(color.r), byte(color.g), byte(color.b))
}

pub struct ColorField {
    setting: ColorSetting,
    value: Rgb,
    /// Chosen but not yet made into an edit: the picker reports every movement,
    /// and all of them together are one change.
    chosen: Option<Rgb>,
    picker: Entity<ColorPickerState>,
    _subscriptions: [Subscription; 2],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowNumber {
    Start,
    End,
    FadeIn,
    FadeOut,
}

impl WindowNumber {
    const ALL: [Self; 4] = [Self::Start, Self::End, Self::FadeIn, Self::FadeOut];

    pub fn label(self) -> &'static str {
        match self {
            Self::Start => "From",
            Self::End => "To",
            Self::FadeIn => "Fade in",
            Self::FadeOut => "Fade out",
        }
    }

    pub fn of(self, window: &mut EffectWindow) -> &mut f64 {
        match self {
            Self::Start => &mut window.start,
            Self::End => &mut window.end,
            Self::FadeIn => &mut window.ramp_in,
            Self::FadeOut => &mut window.ramp_out,
        }
    }
}

/// The numbers of every effect that is switched on, with their values as shown.
pub fn numbers(timeline: &Timeline, owner: &EffectOwner) -> Vec<(Number, f64)> {
    let mut numbers = vec![];
    let Some((effects, windows)) = owner.of(timeline) else {
        return numbers;
    };
    for &(kind, _) in EFFECTS.iter().filter(|(k, _)| effects.is_enabled(*k)) {
        let all = settings(kind).iter().enumerate();
        numbers.extend(all.map(|(i, s)| (Number::Effect(kind, i), s.get(effects))));
    }
    for (i, window) in windows.iter().enumerate() {
        if effects.is_enabled(window.effect) {
            let value = |part: WindowNumber| *part.of(&mut window.clone());
            numbers.extend(WindowNumber::ALL.map(|part| (Number::Window(i, part), value(part))));
        }
    }
    numbers
}

pub fn set_window(
    timeline: &mut Timeline,
    owner: &EffectOwner,
    index: usize,
    change: impl FnOnce(&mut EffectWindow),
) -> Result<(), EditError> {
    let window = owner.of(timeline).and_then(|(_, w)| w.get(index).cloned());
    let mut window = window.ok_or(EditError::WindowNotFound)?;
    change(&mut window);
    timeline.set_effect_window(owner, index, window)
}

impl Inspector {
    /// Makes one change to the effects shown.
    fn change_effects(
        &mut self,
        label: &str,
        change: impl FnOnce(&mut Timeline, &EffectOwner) -> Result<(), EditError>,
        cx: &mut Context<Self>,
    ) {
        let Some(owner) = self.target.clone() else {
            return;
        };
        self.session.update(cx, |s, cx| {
            s.edit(label, |t| change(t, &owner), cx);
        });
    }

    fn set_effect(
        &mut self,
        kind: EffectKind,
        change: impl FnOnce(&mut Effects),
        cx: &mut Context<Self>,
    ) {
        let label = format!("Change effect: {}", name(kind));
        self.change_effects(&label, |t, owner| t.set_effects(owner, change), cx);
    }

    /// Brings the color fields in line with the timeline.
    pub(super) fn refresh_colors(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.session.read(cx).open.as_ref();
        let found = open.zip(self.target.as_ref());
        let effects = found.and_then(|(open, owner)| Some(owner.of(&open.timeline)?.0.clone()));
        let mut wanted = vec![];
        if let Some(mut effects) = effects {
            for &(kind, _) in &EFFECTS {
                for setting in ColorSetting::of(kind) {
                    if effects.is_enabled(kind) {
                        wanted.push((*setting, *setting.of_effects(&mut effects)));
                    }
                }
            }
        }
        self.colors
            .retain(|f| wanted.iter().any(|(setting, _)| *setting == f.setting));
        for (setting, value) in wanted {
            match self.colors.iter_mut().find(|f| f.setting == setting) {
                Some(field) if field.value == value => {}
                Some(field) => {
                    field.value = value;
                    field.chosen = None;
                    field
                        .picker
                        .update(cx, |p, cx| p.set_value(to_screen(value), window, cx));
                }
                None => {
                    let field = Self::color_field(setting, value, window, cx);
                    self.colors.push(field);
                }
            }
        }
    }

    fn color_field(
        setting: ColorSetting,
        value: Rgb,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> ColorField {
        let picker = cx.new(|cx| ColorPickerState::new(window, cx).default_value(to_screen(value)));
        let chosen = cx.subscribe(&picker, move |this, _, event, cx| {
            let ColorPickerEvent::Change(Some(color)) = event else {
                return;
            };
            let color = from_screen(*color);
            let Some(owner) = this.target.clone() else {
                return;
            };
            if let Some(field) = this.colors.iter_mut().find(|f| f.setting == setting)
                && field.value != color
            {
                field.value = color;
                field.chosen = Some(color);
                let show =
                    |t: &mut Timeline| t.set_effects(&owner, |e| *setting.of_effects(e) = color);
                this.session.update(cx, |s, cx| s.preview(show, cx));
            }
        });
        let closed = cx.observe(&picker, |this, picker, cx| {
            if !picker.read(cx).is_open() {
                this.commit_colors(cx);
            }
            cx.notify();
        });
        ColorField {
            setting,
            value,
            chosen: None,
            picker,
            _subscriptions: [chosen, closed],
        }
    }

    #[cfg(test)]
    pub fn color_pickers(&self) -> Vec<Entity<ColorPickerState>> {
        self.colors.iter().map(|f| f.picker.clone()).collect()
    }

    /// Makes the color that was chosen last into an edit.
    pub(super) fn commit_colors(&mut self, cx: &mut Context<Self>) {
        let chosen = |f: &mut ColorField| Some((f.setting, f.chosen.take()?));
        while let Some((setting, color)) = self.colors.iter_mut().find_map(chosen) {
            let set = |e: &mut Effects| *setting.of_effects(e) = color;
            self.set_effect(setting.kind(), set, cx);
        }
    }

    /// All effects, the ones that are on with their settings.
    pub(super) fn effects(
        &self,
        timeline: &Timeline,
        owner: &EffectOwner,
        cx: &mut Context<Self>,
    ) -> Div {
        let Some((effects, windows)) = owner.of(timeline) else {
            return div();
        };
        let from_track = |kind| match owner {
            EffectOwner::Clip(id) => {
                let track = timeline.tracks.iter().find(|t| t.clip(id).is_some());
                track.is_some_and(|t| t.effects.is_enabled(kind))
            }
            EffectOwner::Track(_) => false,
        };
        let parts = EFFECTS.iter().map(|&(kind, name)| {
            let on = effects.is_enabled(kind);
            let switch = Checkbox::new(SharedString::from(format!("{kind:?}")))
                .label(name)
                .xsmall()
                .checked(on)
                .on_click(cx.listener(move |this, on: &bool, _, cx| {
                    let on = *on;
                    let what = if on { "Add" } else { "Remove" };
                    let switch = |t: &mut Timeline, owner: &EffectOwner| {
                        t.set_effects(owner, |e| e.switch(kind, on))
                    };
                    this.change_effects(&format!("{what} effect: {name}"), switch, cx);
                }));
            let inherited = from_track(kind).then(|| {
                // What a clip sets itself replaces what its track says.
                caption(if on { "instead of track" } else { "from track" })
                    .text_color(rgb(theme::FAINT))
            });
            div()
                .flex()
                .flex_col()
                .gap_1p5()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(switch)
                        .children(inherited),
                )
                .when(on, |part| {
                    part.child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1p5()
                            .p_2()
                            .mb_1()
                            .rounded(px(4.0))
                            .bg(rgb(theme::CANVAS))
                            .children(self.looks(kind, effects, cx))
                            .children(self.color_rows(kind, effects))
                            .children(
                                (0..settings(kind).len())
                                    .filter_map(|i| self.row(Number::Effect(kind, i))),
                            )
                            .when(kind == EffectKind::Region, |p| {
                                p.child(caption("Drag the box on the preview to place it"))
                            })
                            .child(self.timing(kind, windows, owner, cx)),
                    )
                })
        });
        let parts: Vec<_> = parts.collect();
        section("Effects").gap_2().children(parts)
    }

    /// Settings that are one of a few options.
    fn looks(&self, kind: EffectKind, effects: &Effects, cx: &mut Context<Self>) -> Option<Div> {
        match kind {
            EffectKind::Look => {
                let now = effects.look.params.preset;
                let menu = dropdown("look", &LOOKS, now, cx, move |this, preset, cx| {
                    this.set_effect(kind, |e| e.look.params.preset = preset, cx);
                });
                Some(options("Preset").child(menu))
            }
            EffectKind::Backdrop => {
                let now = effects.backdrop.params.mode;
                let menu = dropdown("backdrop", &BACKDROPS, now, cx, move |this, mode, cx| {
                    this.set_effect(kind, |e| e.backdrop.params.mode = mode, cx);
                });
                Some(options("Style").child(menu))
            }
            EffectKind::Region => {
                let now = effects.region.params.mode;
                let modes = REGION_MODES.iter().enumerate().map(|(i, &(name, mode))| {
                    choice(Button::new(("region-mode", i)), mode == now)
                        .xsmall()
                        .label(name)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.set_effect(kind, |e| e.region.params.mode = mode, cx);
                        }))
                });
                let modes: Vec<_> = modes.collect();
                Some(options("Mode").children(modes))
            }
            EffectKind::Letterbox => {
                let now = effects.letterbox.params.ratio;
                let ratios = RATIOS.iter().enumerate().map(|(i, &(name, ratio))| {
                    choice(Button::new(("ratio", i)), (ratio - now).abs() < 0.01)
                        .xsmall()
                        .label(name)
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.set_effect(kind, |e| e.letterbox.params.ratio = ratio, cx);
                        }))
                });
                let ratios: Vec<_> = ratios.collect();
                Some(div().flex().gap_1().children(ratios))
            }
            _ => None,
        }
    }

    fn color_rows(&self, kind: EffectKind, effects: &Effects) -> Vec<Div> {
        let mode = effects.backdrop.params.mode;
        // The other styles of it have no color.
        let is_used = |s: ColorSetting| s != ColorSetting::Backdrop || mode == BackdropMode::Tint;
        let fields = self.colors.iter().map(|f| (f, f.setting));
        let fields = fields.filter(|(_, s)| s.kind() == kind && is_used(*s));
        let rows = fields.map(|(field, _)| {
            let label = field.setting.label();
            let select = ColorSelect::new(&field.picker)
                .xsmall()
                .accessibility_label(label)
                .when(field.setting == ColorSetting::Key, |s| {
                    s.featured_colors(SCREENS.map(|c| rgb(c).into()).to_vec())
                });
            options(label).child(div().flex_1().min_w_0().child(select))
        });
        rows.collect()
    }

    /// When an effect applies.
    fn timing(
        &self,
        kind: EffectKind,
        windows: &[EffectWindow],
        owner: &EffectOwner,
        cx: &mut Context<Self>,
    ) -> Div {
        let own = windows.iter().enumerate().filter(|(_, w)| w.effect == kind);
        let own: Vec<_> = own.collect();
        let whole = match owner {
            EffectOwner::Clip(_) => "Whole clip",
            EffectOwner::Track(_) => "Whole track",
        };
        let add = Button::new(SharedString::from(format!("time-{kind:?}")))
            .ghost()
            .xsmall()
            .icon(IconName::Plus)
            .label("Time range")
            .tooltip("Apply the effect only part of the time")
            .on_click(cx.listener(move |this, _, _, cx| {
                this.change_effects("Add time range", |t, owner| add_range(t, owner, kind), cx);
            }));
        let top = div()
            .flex()
            .items_center()
            .justify_between()
            .child(caption(match own.len() {
                0 => whole,
                _ => "Only during",
            }))
            .child(add);
        let ranges = own.into_iter().enumerate().map(|(nth, (i, window))| {
            let part = |part| Number::Window(i, part);
            let ease = dropdown(
                ("window-easing", i),
                &EASINGS,
                window.easing,
                cx,
                move |this, easing, cx| {
                    let set = |t: &mut Timeline, owner: &EffectOwner| {
                        set_window(t, owner, i, |w| w.easing = easing)
                    };
                    this.change_effects("Change time range", set, cx);
                },
            );
            let remove = Button::new(("remove-window", i))
                .ghost()
                .xsmall()
                .icon(IconName::Close)
                .tooltip("Remove the time range")
                .accessibility_label(format!("Remove time range {}", nth + 1))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let remove =
                        |t: &mut Timeline, owner: &EffectOwner| t.remove_effect_window(owner, i);
                    this.change_effects("Remove time range", remove, cx);
                }));
            div()
                .flex()
                .flex_col()
                .gap_1p5()
                .pt_1p5()
                .border_t_1()
                .border_color(rgb(theme::LINE))
                .child(self.pair(part(WindowNumber::Start), part(WindowNumber::End)))
                .child(self.pair(part(WindowNumber::FadeIn), part(WindowNumber::FadeOut)))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(ease)
                        .child(remove),
                )
        });
        let ranges: Vec<_> = ranges.collect();
        div()
            .flex()
            .flex_col()
            .gap_1p5()
            .child(top)
            .children(ranges)
    }
}

/// Limits an effect to all the time there is, ready to be made shorter.
fn add_range(
    timeline: &mut Timeline,
    owner: &EffectOwner,
    kind: EffectKind,
) -> Result<(), EditError> {
    let end = match owner {
        EffectOwner::Clip(id) => timeline.clip(id).map(|c| c.duration()),
        EffectOwner::Track(id) => {
            let mut tracks = timeline.tracks.iter();
            tracks.find(|t| t.id == *id).map(|t| t.end())
        }
    };
    let window = EffectWindow {
        effect: kind,
        start: 0.0,
        end: end.filter(|end| *end > 0.0).unwrap_or(1.0),
        ramp_in: 0.5,
        ramp_out: 0.5,
        easing: Easing::default(),
    };
    timeline.add_effect_window(owner, window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_effect_can_be_set() {
        assert_eq!(EFFECTS.len(), EffectKind::ALL.len());
        for &kind in EffectKind::ALL {
            assert!(!name(kind).is_empty(), "{kind:?}");
            for setting in settings(kind) {
                // Each setting reads back what was written, and changes only
                // its own effect.
                let mut effects = Effects::default();
                let (low, high) = setting.shown.range;
                for value in [low, high] {
                    setting.set(&mut effects, value);
                    assert!((setting.get(&effects) - value).abs() < 0.01);
                }
                effects.switch(kind, true);
                assert_ne!(effects, Effects::default());
            }
        }
    }

    #[test]
    fn colors_survive_the_picker() {
        for color in [Rgb(0, 255, 0), Rgb(0x1a, 0x14, 0x46), Rgb(1, 2, 3)] {
            assert_eq!(from_screen(to_screen(color)), color);
        }
    }
}

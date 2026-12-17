//! Effect settings, how clips inherit them from their track, and when they apply.

use serde::{Deserialize, Serialize};

use crate::easing::{Easing, ramp_envelope};
use crate::edit::EditError;
use crate::model::{Id, Timeline, Track, TrackKind};

/// Settings for one effect. `active` is false when the values would draw nothing.
pub trait EffectParams {
    fn active(&self) -> bool {
        true
    }

    /// With every number inside its range.
    fn limited(self) -> Self;
}

/// An effect's switch and settings. Switching off keeps the settings.
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Effect<T> {
    pub enabled: bool,
    #[serde(flatten)]
    pub params: T,
}

impl<T: EffectParams> Effect<T> {
    pub fn on(params: T) -> Self {
        Self {
            enabled: true,
            params,
        }
    }

    /// Switched on, with settings that draw something.
    pub fn is_on(&self) -> bool {
        self.enabled && self.params.active()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rgb(pub u8, pub u8, pub u8);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LookPreset {
    #[default]
    TealOrange,
    Vintage,
    Faded,
    BwContrast,
    Cinematic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RegionMode {
    Blur,
    #[default]
    Pixelate,
}

/// What a backdrop does to the picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackdropMode {
    /// Less color, and a little darker.
    Mute,
    Mono,
    #[default]
    Dim,
    Blur,
    Tint,
}

/// Defines a settings struct. Defaults are what an effect starts with when it
/// is switched on, and with the ranges they match the original app's.
macro_rules! params {
    ($(#[$doc:meta])* $name:ident {
        $($field:ident: $ty:ty = $default:expr $(=> $range:expr)?),* $(,)?
    } $(active $active:expr)?) => {
        $(#[$doc])*
        #[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
        #[serde(default, rename_all = "camelCase")]
        pub struct $name { $(pub $field: $ty),* }
        impl Default for $name {
            fn default() -> Self { Self { $($field: $default),* } }
        }
        impl EffectParams for $name {
            $(fn active(&self) -> bool { let check: fn(&Self) -> bool = $active; check(self) })?

            fn limited(self) -> Self {
                Self { $($field: params!(@limit self.$field, $default $(, $range)?)),* }
            }
        }
    };
    (@limit $value:expr, $default:expr, $range:expr) => {{
        // Not a number would survive clamping.
        let value = if $value == $value { $value } else { $default };
        value.clamp(*$range.start(), *$range.end())
    }};
    (@limit $value:expr, $default:expr) => { $value };
}

const SHARE: std::ops::RangeInclusive<f32> = 0.0..=1.0;
const BOTH_WAYS: std::ops::RangeInclusive<f32> = -1.0..=1.0;

params!(ChromaKey {
    color: Rgb = Rgb(0, 255, 0),
    similarity: f32 = 0.3 => SHARE,
    blend: f32 = 0.05 => SHARE,
});
params!(
    /// Red and blue shifted apart. Angle in degrees, 0 is horizontal.
    ChromaticAberration {
        amount: f32 = 0.3 => SHARE,
        angle: f32 = 0.0 => (0.0..=360.0),
    } active |p| p.amount > 0.0
);
params!(Vhs {
    grain: f32 = 0.5 => SHARE,
    bleed: f32 = 0.5 => SHARE,
    tracking: f32 = 0.3 => SHARE,
});
params!(Crt {
    intensity: f32 = 0.6 => SHARE,
    tint: f32 = 0.8 => SHARE,
});
params!(
    /// All values -1..1, except vignette 0..1.
    ColorCorrection {
        exposure: f32 = 0.0 => BOTH_WAYS,
        contrast: f32 = 0.0 => BOTH_WAYS,
        saturation: f32 = 0.0 => BOTH_WAYS,
        temperature: f32 = 0.0 => BOTH_WAYS,
        tint: f32 = 0.0 => BOTH_WAYS,
        vignette: f32 = 0.0 => SHARE,
    }
);
params!(Look {
    preset: LookPreset = LookPreset::TealOrange,
    strength: f32 = 1.0 => SHARE,
});
params!(
    /// Rectangle in percent of the frame, from the top left.
    Region {
        mode: RegionMode = RegionMode::Pixelate,
        x: f32 = 35.0 => (-100.0..=200.0),
        y: f32 = 35.0 => (-100.0..=200.0),
        width: f32 = 30.0 => (0.5..=300.0),
        height: f32 = 30.0 => (0.5..=300.0),
        amount: f32 = 0.6 => SHARE,
    }
);
params!(Compression {
    amount: f32 = 0.6 => SHARE,
    block_size: f32 = 0.4 => SHARE,
});
params!(Glitch {
    amount: f32 = 0.5 => SHARE,
    blocks: f32 = 0.5 => SHARE,
});
params!(Film {
    sepia: f32 = 0.7 => SHARE,
    scratches: f32 = 0.5 => SHARE,
    flicker: f32 = 0.4 => SHARE,
    jitter: f32 = 0.3 => SHARE,
});
params!(Duotone {
    shadow: Rgb = Rgb(0x1a, 0x14, 0x46),
    highlight: Rgb = Rgb(0xff, 0x6b, 0x35)
});
params!(Posterize { levels: u8 = 4 => (2..=16) });
params!(Halftone { size: f32 = 0.3 => SHARE });
params!(
    /// Camera shake and a zoom pulse. `pulse_rate` is beats per second.
    Motion {
        shake: f32 = 0.3 => SHARE,
        shake_speed: f32 = 0.5 => SHARE,
        pulse: f32 = 0.0 => SHARE,
        pulse_rate: f32 = 2.0 => (0.1..=10.0),
    } active |p| p.shake > 0.0 || p.pulse > 0.0
);
params!(
    /// Makes the picture calm, so that graphics in front of it are easy to read.
    /// The color is only for tint.
    Backdrop {
        mode: BackdropMode = BackdropMode::Dim,
        amount: f32 = 0.5 => SHARE,
        color: Rgb = Rgb(0, 0, 0),
    } active |p| p.amount > 0.0
);
params!(
    /// Target aspect ratio, such as 2.35.
    Letterbox { ratio: f32 = 2.35 => (0.2..=5.0) }
);

macro_rules! effects {
    ($($field:ident: $ty:ident),* $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase")]
        pub enum EffectKind { $($ty),* }

        impl EffectKind {
            pub const ALL: &[EffectKind] = &[$(EffectKind::$ty),*];
        }

        /// Every effect a clip or track can carry.
        #[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
        #[serde(default, rename_all = "camelCase")]
        pub struct Effects { $(pub $field: Effect<$ty>),* }

        impl Effects {
            /// Whether an effect is switched on, even if its settings draw nothing.
            pub fn is_enabled(&self, kind: EffectKind) -> bool {
                match kind { $(EffectKind::$ty => self.$field.enabled),* }
            }

            /// Whether an effect changes the picture.
            pub fn is_on(&self, kind: EffectKind) -> bool {
                match kind { $(EffectKind::$ty => self.$field.is_on()),* }
            }

            /// Switches an effect on or off, keeping its settings.
            pub fn switch(&mut self, kind: EffectKind, on: bool) {
                match kind { $(EffectKind::$ty => self.$field.enabled = on),* }
            }

            /// Settings for a clip on this track. An effect the clip switches on
            /// uses the clip's settings; anything else comes from the track.
            pub fn inherited_by(&self, clip: &Effects) -> Effects {
                Effects { $($field: if clip.$field.enabled { clip.$field } else { self.$field }),* }
            }

            /// With every other effect switched off.
            pub fn only(&self, kinds: &[EffectKind]) -> Effects {
                let mut effects = self.clone();
                for &kind in EffectKind::ALL {
                    effects.switch(kind, self.is_enabled(kind) && kinds.contains(&kind));
                }
                effects
            }

            fn limited(self) -> Self {
                Self { $($field: Effect { params: self.$field.params.limited(), ..self.$field }),* }
            }
        }
    };
}

// In the order they are drawn: color first, then texture, then movement, then
// bars that stay put while the picture shakes. The green screen comes last, so
// that it keys what the others left.
effects! {
    color_correction: ColorCorrection,
    look: Look,
    duotone: Duotone,
    posterize: Posterize,
    halftone: Halftone,
    region: Region,
    compression: Compression,
    glitch: Glitch,
    chromatic_aberration: ChromaticAberration,
    vhs: Vhs,
    film: Film,
    crt: Crt,
    motion: Motion,
    backdrop: Backdrop,
    letterbox: Letterbox,
    chroma_key: ChromaKey,
}

/// Limits an effect to part of a clip (seconds from the clip's start) or of a
/// track (timeline seconds).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectWindow {
    pub effect: EffectKind,
    pub start: f64,
    pub end: f64,
    #[serde(default = "default_window_ramp")]
    pub ramp_in: f64,
    #[serde(default = "default_window_ramp")]
    pub ramp_out: f64,
    #[serde(default)]
    pub easing: Easing,
}

fn default_window_ramp() -> f64 {
    0.5
}

/// Strength of an effect at `t`. An effect with no windows is always on;
/// overlapping windows take the strongest.
pub fn effect_strength(windows: &[EffectWindow], effect: EffectKind, t: f64) -> f64 {
    windows
        .iter()
        .filter(|w| w.effect == effect)
        .map(|w| ramp_envelope(t, w.start, w.end, w.ramp_in, w.ramp_out, w.easing))
        .reduce(f64::max)
        .unwrap_or(1.0)
}

/// What an effect is set on. A track's effects apply to all of its clips.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EffectOwner {
    Clip(Id),
    Track(Id),
}

impl EffectOwner {
    /// The owner's effects and when they apply.
    pub fn of<'a>(&self, timeline: &'a Timeline) -> Option<(&'a Effects, &'a [EffectWindow])> {
        match self {
            Self::Clip(id) => {
                let clip = timeline.clip(id)?;
                Some((&clip.effects, &clip.effect_windows))
            }
            Self::Track(id) => {
                let track = timeline.tracks.iter().find(|t| t.id == *id)?;
                Some((&track.effects, &track.effect_windows))
            }
        }
    }
}

impl EffectWindow {
    fn is_valid(&self) -> bool {
        let time = |v: f64| v.is_finite() && v >= 0.0;
        let ramps = time(self.ramp_in) && time(self.ramp_out);
        ramps && time(self.start) && time(self.end) && self.end > self.start
    }
}

impl Timeline {
    /// Changes effect settings. Numbers outside their range are brought inside.
    pub fn set_effects(
        &mut self,
        owner: &EffectOwner,
        change: impl FnOnce(&mut Effects),
    ) -> Result<(), EditError> {
        let (effects, _) = self.effects_mut(owner)?;
        change(effects);
        *effects = std::mem::take(effects).limited();
        Ok(())
    }

    /// Limits an effect to a stretch of time, next to any it already has.
    pub fn add_effect_window(
        &mut self,
        owner: &EffectOwner,
        window: EffectWindow,
    ) -> Result<(), EditError> {
        let (_, windows) = self.effects_mut(owner)?;
        if !window.is_valid() {
            return Err(EditError::InvalidValue);
        }
        windows.push(window);
        Ok(())
    }

    pub fn set_effect_window(
        &mut self,
        owner: &EffectOwner,
        index: usize,
        window: EffectWindow,
    ) -> Result<(), EditError> {
        let (_, windows) = self.effects_mut(owner)?;
        let place = windows.get_mut(index).ok_or(EditError::WindowNotFound)?;
        if !window.is_valid() {
            return Err(EditError::InvalidValue);
        }
        *place = window;
        Ok(())
    }

    /// Without any windows left, the effect applies all the time.
    pub fn remove_effect_window(
        &mut self,
        owner: &EffectOwner,
        index: usize,
    ) -> Result<(), EditError> {
        let (_, windows) = self.effects_mut(owner)?;
        if index >= windows.len() {
            return Err(EditError::WindowNotFound);
        }
        windows.remove(index);
        Ok(())
    }

    fn effects_mut(
        &mut self,
        owner: &EffectOwner,
    ) -> Result<(&mut Effects, &mut Vec<EffectWindow>), EditError> {
        let holds = |t: &Track| match owner {
            EffectOwner::Clip(id) => t.clip(id).is_some(),
            EffectOwner::Track(id) => t.id == *id,
        };
        let track = self.tracks.iter_mut().find(|t| holds(t));
        let track = track.ok_or(match owner {
            EffectOwner::Clip(_) => EditError::ClipNotFound,
            EffectOwner::Track(_) => EditError::TrackNotFound,
        })?;
        if track.kind != TrackKind::Video {
            return Err(EditError::NotVideo);
        }
        if track.locked {
            return Err(EditError::TrackLocked);
        }
        Ok(match owner {
            EffectOwner::Clip(id) => {
                let clip = track.clips.iter_mut().find(|c| c.id == *id);
                let clip = clip.expect("just found");
                (&mut clip.effects, &mut clip.effect_windows)
            }
            EffectOwner::Track(_) => (&mut track.effects, &mut track.effect_windows),
        })
    }
}

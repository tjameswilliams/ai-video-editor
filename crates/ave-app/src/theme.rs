//! The app's colors, the same as the original's.

use ave_core::hotspots::HotspotKind;
use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, Rgba, px, rgb};

pub const APP: u32 = 0x09090b;
pub const CANVAS: u32 = 0x131316;
pub const PANEL: u32 = 0x18181b;
pub const RAISED: u32 = 0x27272a;
pub const LINE: u32 = 0x27272a;
pub const LINE_STRONG: u32 = 0x3f3f46;
pub const TEXT: u32 = 0xe4e4e7;
pub const MUTED: u32 = 0xa1a1aa;
pub const FAINT: u32 = 0x71717a;
pub const ACCENT: u32 = 0x3b82f6;
pub const ACCENT_HOVER: u32 = 0x60a5fa;
pub const GO: u32 = 0x059669;
pub const GO_HOVER: u32 = 0x10b981;
pub const PLAYHEAD: u32 = 0xef4444;
pub const WARNING: u32 = 0xfbbf24;

pub const VIDEO: u32 = 0x4338ca;
pub const AUDIO: u32 = 0x059669;
pub const GRAPHICS: u32 = 0xc026d3;

pub fn hotspot(kind: HotspotKind) -> u32 {
    match kind {
        HotspotKind::Click => 0x10b981,
        HotspotKind::Typing => 0x0ea5e9,
        HotspotKind::Scroll => 0xa855f7,
        HotspotKind::Look => 0xf59e0b,
    }
}

pub fn faded(color: u32, alpha: f32) -> Rgba {
    Rgba {
        a: alpha,
        ..rgb(color)
    }
}

pub fn apply(cx: &mut App) {
    Theme::change(ThemeMode::Dark, None, cx);
    Theme::update(cx, |theme| {
        theme.font_size = px(13.0);
        theme.background = rgb(APP).into();
        theme.foreground = rgb(TEXT).into();
        theme.border = rgb(LINE).into();
        theme.title_bar = rgb(PANEL).into();
        theme.title_bar_border = rgb(LINE).into();
        theme.primary = rgb(ACCENT).into();
        theme.primary_foreground = gpui_kit::white();
        theme.button_primary = rgb(ACCENT).into();
        theme.button_primary_hover = rgb(ACCENT_HOVER).into();
        theme.button_primary_active = rgb(ACCENT).into();
        theme.button_primary_foreground = gpui_kit::white();
        theme.button_success = rgb(GO).into();
        theme.button_success_hover = rgb(GO_HOVER).into();
        theme.button_success_active = rgb(GO).into();
        theme.button_success_foreground = gpui_kit::white();
        theme.ring = rgb(ACCENT).into();
    });
}

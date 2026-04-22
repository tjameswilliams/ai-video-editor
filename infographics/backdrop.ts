/**
 * Shared helpers for the per-track / per-clip backdrop look.
 *
 * A "backdrop" is a visual treatment applied to the base video so infographics
 * placed on top read more clearly — desaturation, dimming, a color wash, etc.
 * The same preset maps to:
 *
 *   - a CSS `filter` string for the browser preview (<video>)
 *   - an FFmpeg filter fragment for export (appended to buildClipFilter)
 *   - an optional tint overlay layered on top of the video element / track
 *
 * Keeping this in one place means preview and export can't drift.
 */

export type BackdropEffect = "none" | "mute" | "mono" | "dim" | "blur" | "tint";

export interface ResolvedBackdrop {
  effect: BackdropEffect;
  intensity: number; // 0..1
  color: string;     // hex; only meaningful for "tint"
}

/** Merge clip-level override (if any) with track defaults. */
export function resolveBackdrop(
  track: { backdropEffect?: string | null; backdropIntensity?: number | null; backdropColor?: string | null },
  clip?: { backdropEffect?: string | null; backdropIntensity?: number | null; backdropColor?: string | null },
): ResolvedBackdrop {
  const effect = ((clip?.backdropEffect ?? track.backdropEffect ?? "none") as BackdropEffect);
  const intensity = clip?.backdropIntensity ?? track.backdropIntensity ?? 0.5;
  const color = clip?.backdropColor ?? track.backdropColor ?? "#000000";
  return {
    effect,
    intensity: Math.max(0, Math.min(1, intensity)),
    color,
  };
}

/**
 * CSS `filter` string for the preview <video> element. Returns empty string
 * if the effect is "none" so consumers can pass `style={{ filter: ... || undefined }}`.
 */
export function backdropToCssFilter({ effect, intensity }: ResolvedBackdrop): string {
  switch (effect) {
    case "mute": {
      // Mildly desaturate AND slightly dim at the same time.
      const sat = 1 - intensity * 0.7; // 0.3 at max
      const bri = 1 - intensity * 0.35;
      return `saturate(${sat.toFixed(3)}) brightness(${bri.toFixed(3)})`;
    }
    case "mono": {
      const g = intensity; // 0..1 grayscale amount
      return `grayscale(${g.toFixed(3)})`;
    }
    case "dim": {
      const bri = 1 - intensity * 0.7;
      return `brightness(${bri.toFixed(3)})`;
    }
    case "blur": {
      const px = intensity * 16;
      return `blur(${px.toFixed(2)}px)`;
    }
    case "tint":
      // Tint is rendered as a colored overlay above the <video> (see
      // backdropTintOverlay) — no video filter needed.
      return "";
    case "none":
    default:
      return "";
  }
}

/**
 * For the "tint" effect, the preview needs an extra coloured div laid on top
 * of the <video>. Returns the overlay style or null if the effect isn't tint.
 * The caller places the div absolutely within the video container.
 */
export function backdropTintOverlay({ effect, intensity, color }: ResolvedBackdrop): React.CSSProperties | null {
  if (effect !== "tint") return null;
  return {
    position: "absolute",
    inset: 0,
    background: color,
    opacity: Math.max(0, Math.min(1, intensity * 0.6)),
    mixBlendMode: "multiply",
    pointerEvents: "none",
  };
}

/**
 * FFmpeg filter fragment. Returns an empty string if nothing to apply.
 * Comma-prefixed so callers can append it directly to an existing chain.
 *
 *   existingFilter += backdropToFfmpegFilter(bd);
 */
export function backdropToFfmpegFilter(bd: ResolvedBackdrop): string {
  const { effect, intensity, color } = bd;
  if (effect === "none" || intensity <= 0) return "";

  switch (effect) {
    case "mute": {
      // eq uses saturation multiplier (1=unchanged, 0=grey) and brightness offset
      // where 0=unchanged. Map intensity to [1→0.3] and [0→-0.35].
      const sat = (1 - intensity * 0.7).toFixed(3);
      const bri = (-intensity * 0.35).toFixed(3);
      return `,eq=saturation=${sat}:brightness=${bri}`;
    }
    case "mono": {
      // hue=s=... sets saturation directly; we lerp between original and 0.
      const sat = (1 - intensity).toFixed(3);
      return `,hue=s=${sat}`;
    }
    case "dim": {
      const bri = (-intensity * 0.7).toFixed(3);
      return `,eq=brightness=${bri}`;
    }
    case "blur": {
      // gblur sigma scales roughly with pixel radius
      const sigma = Math.max(0.1, intensity * 8).toFixed(2);
      return `,gblur=sigma=${sigma}`;
    }
    case "tint": {
      // Apply a color blanket via `colorize` (hue + saturation + luminosity)
      // approximation — simpler + more portable than chaining pad+overlay.
      const { hDeg, s, l } = hexToHsl(color);
      const sat = (intensity * s).toFixed(3);
      const lum = (l).toFixed(3); // don't bias luminance; user controls via color
      return `,colorize=hue=${hDeg.toFixed(1)}:saturation=${sat}:lightness=${lum}`;
    }
    default:
      return "";
  }
}

/** Minimal hex → HSL conversion for the tint preset. */
function hexToHsl(hex: string): { hDeg: number; s: number; l: number } {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length !== 6) return { hDeg: 0, s: 0, l: 0.5 };
  const r = parseInt(h.slice(0, 2), 16) / 255;
  const g = parseInt(h.slice(2, 4), 16) / 255;
  const b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let s = 0;
  let hue = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: hue = (g - b) / d + (g < b ? 6 : 0); break;
      case g: hue = (b - r) / d + 2; break;
      case b: hue = (r - g) / d + 4; break;
    }
    hue *= 60;
  }
  return { hDeg: hue, s, l };
}

export const BACKDROP_PRESETS: Array<{ id: BackdropEffect; label: string; description: string }> = [
  { id: "none", label: "None",    description: "No treatment" },
  { id: "mute", label: "Mute",    description: "Desaturate + slightly dim" },
  { id: "mono", label: "Mono",    description: "Grayscale" },
  { id: "dim",  label: "Dim",     description: "Darken only" },
  { id: "blur", label: "Blur",    description: "Soft defocus" },
  { id: "tint", label: "Tint",    description: "Color wash (uses backdrop color)" },
];

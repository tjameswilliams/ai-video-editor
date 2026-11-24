/**
 * Agent-tool argument handling for GPU effects. Turns a `set_clip_effect` /
 * `set_track_effect` call into column updates for the clips or tracks table.
 * Both tables carry the same effect columns (see infographics/clipEffects.ts).
 */

export const EFFECT_TOOL_IDS = [
  "chromatic_aberration", "vhs", "crt", "chroma_key",
  "color_correction", "look", "region", "glitch", "old_film", "duotone", "posterize", "halftone", "motion", "letterbox",
  "compression",
] as const;
export const LOOK_PRESET_IDS = ["tealOrange", "vintage", "faded", "bwContrast", "cinematic"] as const;
export type EffectToolId = (typeof EFFECT_TOOL_IDS)[number];

export interface EffectArgs {
  effect?: unknown;
  enabled?: unknown;
  amount?: unknown;
  angle?: unknown;
  grain?: unknown;
  bleed?: unknown;
  tracking?: unknown;
  intensity?: unknown;
  tint?: unknown;
  color?: unknown;
  similarity?: unknown;
  blend?: unknown;
  // extended set
  exposure?: unknown; contrast?: unknown; saturation?: unknown; temperature?: unknown; color_tint?: unknown; vignette?: unknown;
  preset?: unknown; strength?: unknown;
  mode?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown;
  sepia?: unknown; scratches?: unknown; flicker?: unknown; jitter?: unknown;
  shadow_color?: unknown; highlight_color?: unknown;
  levels?: unknown; size?: unknown;
  shake?: unknown; shake_speed?: unknown; pulse?: unknown; pulse_rate?: unknown;
  ratio?: unknown;
  block_size?: unknown;
}

const PARAM_KEYS = [
  "amount", "angle", "grain", "bleed", "tracking", "intensity", "tint", "color", "similarity", "blend",
  "exposure", "contrast", "saturation", "temperature", "color_tint", "vignette", "preset", "strength",
  "mode", "x", "y", "width", "height", "sepia", "scratches", "flicker", "jitter", "shadow_color", "highlight_color",
  "levels", "size", "shake", "shake_speed", "pulse", "pulse_rate", "ratio", "block_size",
  // Timing arguments (handled by effectWindowOps) also imply the effect is wanted on.
  "start_time", "end_time", "fade_in", "fade_out", "easing", "whole_clip",
];

function numRange(v: unknown, name: string, lo: number, hi: number): number | string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) return `${name} must be a number between ${lo} and ${hi}`;
  return Math.max(lo, Math.min(hi, v));
}

function hex(v: unknown, name: string): string | undefined | { error: string } {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !/^#[0-9a-fA-F]{6}$/.test(v)) return { error: `${name} must be a hex color like #ff6b35` };
  return v;
}

/** Apply a list of [argKey, column, lo, hi] numeric params; returns an error string or the summary parts. */
function applyNumeric(
  args: Record<string, unknown>, updates: Record<string, unknown>, parts: string[],
  specs: ReadonlyArray<readonly [string, string, number, number]>,
): string | null {
  for (const [key, col, lo, hi] of specs) {
    const v = numRange(args[key], key, lo, hi);
    if (typeof v === "string") return v;
    if (v !== undefined) { updates[col] = v; parts.push(`${key} ${v}`); }
  }
  return null;
}

export type EffectUpdateResult =
  | { ok: true; updates: Record<string, unknown>; summary: string }
  | { ok: false; error: string };

function num01(v: unknown, name: string): number | string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) return `${name} must be a number between 0 and 1`;
  return Math.max(0, Math.min(1, v));
}

/**
 * Build the column updates for one effect. `enabled` defaults to true when
 * any parameter is given, so "set grain to 0.8" switches the effect on.
 */
export function effectUpdatesFromArgs(args: EffectArgs): EffectUpdateResult {
  const effect = args.effect as string | undefined;
  if (!effect || !(EFFECT_TOOL_IDS as readonly string[]).includes(effect)) {
    return { ok: false, error: `effect must be one of: ${EFFECT_TOOL_IDS.join(", ")}` };
  }
  const anyParam = PARAM_KEYS.some((k) => (args as Record<string, unknown>)[k] !== undefined);
  const a = args as Record<string, unknown>;
  const enabled = typeof args.enabled === "boolean" ? args.enabled : anyParam ? true : undefined;
  if (enabled === undefined) return { ok: false, error: "Provide enabled=true/false or at least one parameter" };

  const updates: Record<string, unknown> = {};
  const parts: string[] = [];

  switch (effect as EffectToolId) {
    case "chromatic_aberration": {
      if (!enabled) {
        updates.chromaticAberration = 0;
        return { ok: true, updates, summary: "chromatic aberration off" };
      }
      const amount = num01(args.amount, "amount");
      if (typeof amount === "string") return { ok: false, error: amount };
      updates.chromaticAberration = amount ?? 0.3;
      if (args.angle !== undefined) {
        if (typeof args.angle !== "number" || !Number.isFinite(args.angle)) return { ok: false, error: "angle must be a number in degrees" };
        updates.chromaticAberrationAngle = ((args.angle % 360) + 360) % 360;
        parts.push(`angle ${updates.chromaticAberrationAngle}deg`);
      }
      parts.unshift(`amount ${updates.chromaticAberration}`);
      return { ok: true, updates, summary: `chromatic aberration on (${parts.join(", ")})` };
    }
    case "vhs": {
      updates.vhsEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "VHS off" };
      for (const [key, col] of [["grain", "vhsGrain"], ["bleed", "vhsBleed"], ["tracking", "vhsTracking"]] as const) {
        const v = num01((args as Record<string, unknown>)[key], key);
        if (typeof v === "string") return { ok: false, error: v };
        if (v !== undefined) { updates[col] = v; parts.push(`${key} ${v}`); }
      }
      return { ok: true, updates, summary: `VHS on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "crt": {
      updates.crtEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "CRT off" };
      for (const [key, col] of [["intensity", "crtIntensity"], ["tint", "crtTint"]] as const) {
        const v = num01((args as Record<string, unknown>)[key], key);
        if (typeof v === "string") return { ok: false, error: v };
        if (v !== undefined) { updates[col] = v; parts.push(`${key} ${v}`); }
      }
      return { ok: true, updates, summary: `CRT on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "chroma_key": {
      updates.chromaKeyEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "chroma key off" };
      if (args.color !== undefined) {
        if (typeof args.color !== "string" || !/^#[0-9a-fA-F]{6}$/.test(args.color)) return { ok: false, error: "color must be a hex color like #00ff00" };
        updates.chromaKeyColor = args.color;
        parts.push(`color ${args.color}`);
      }
      for (const [key, col] of [["similarity", "chromaKeySimilarity"], ["blend", "chromaKeyBlend"]] as const) {
        const v = num01((args as Record<string, unknown>)[key], key);
        if (typeof v === "string") return { ok: false, error: v };
        if (v !== undefined) { updates[col] = v; parts.push(`${key} ${v}`); }
      }
      return { ok: true, updates, summary: `chroma key on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "color_correction": {
      updates.ccEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "color correction off" };
      const err = applyNumeric(a, updates, parts, [
        ["exposure", "ccExposure", -1, 1], ["contrast", "ccContrast", -1, 1], ["saturation", "ccSaturation", -1, 1],
        ["temperature", "ccTemperature", -1, 1], ["color_tint", "ccTint", -1, 1], ["vignette", "ccVignette", 0, 1],
      ]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `color correction on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "look": {
      if (!enabled) { updates.lookPreset = "none"; return { ok: true, updates, summary: "look off" }; }
      const preset = a.preset;
      if (preset !== undefined) {
        if (typeof preset !== "string" || !(LOOK_PRESET_IDS as readonly string[]).includes(preset)) {
          return { ok: false, error: `preset must be one of: ${LOOK_PRESET_IDS.join(", ")}` };
        }
        updates.lookPreset = preset;
      } else {
        updates.lookPreset = LOOK_PRESET_IDS[0];
      }
      parts.push(`preset ${updates.lookPreset}`);
      const err = applyNumeric(a, updates, parts, [["strength", "lookStrength", 0, 1]]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `look on (${parts.join(", ")})` };
    }
    case "region": {
      updates.regionEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "region blur off" };
      if (a.mode !== undefined) {
        if (a.mode !== "blur" && a.mode !== "pixelate") return { ok: false, error: "mode must be 'blur' or 'pixelate'" };
        updates.regionMode = a.mode;
        parts.push(`mode ${a.mode}`);
      }
      const err = applyNumeric(a, updates, parts, [
        ["x", "regionX", -100, 200], ["y", "regionY", -100, 200], ["width", "regionWidth", 0.5, 300], ["height", "regionHeight", 0.5, 300],
        ["amount", "regionAmount", 0, 1],
      ]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `region ${updates.regionMode ?? "effect"} on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "glitch": {
      updates.glitchEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "glitch off" };
      const err = applyNumeric(a, updates, parts, [["amount", "glitchAmount", 0, 1], ["blocks", "glitchBlocks", 0, 1]]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `glitch on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "old_film": {
      updates.filmEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "old film off" };
      const err = applyNumeric(a, updates, parts, [
        ["sepia", "filmSepia", 0, 1], ["scratches", "filmScratches", 0, 1], ["flicker", "filmFlicker", 0, 1], ["jitter", "filmJitter", 0, 1],
      ]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `old film on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "duotone": {
      updates.duotoneEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "duotone off" };
      for (const [key, col] of [["shadow_color", "duotoneShadow"], ["highlight_color", "duotoneHighlight"]] as const) {
        const v = hex(a[key], key);
        if (v && typeof v === "object") return { ok: false, error: v.error };
        if (v) { updates[col] = v; parts.push(`${key} ${v}`); }
      }
      return { ok: true, updates, summary: `duotone on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "posterize": {
      if (!enabled) { updates.posterizeLevels = 0; return { ok: true, updates, summary: "posterize off" }; }
      const v = numRange(a.levels, "levels", 2, 16);
      if (typeof v === "string") return { ok: false, error: v };
      updates.posterizeLevels = Math.round(v ?? 4);
      return { ok: true, updates, summary: `posterize on (levels ${updates.posterizeLevels})` };
    }
    case "halftone": {
      updates.halftoneEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "halftone off" };
      const err = applyNumeric(a, updates, parts, [["size", "halftoneSize", 0, 1]]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `halftone on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "motion": {
      if (!enabled) { updates.motionShake = 0; updates.motionPulse = 0; return { ok: true, updates, summary: "shake/pulse off" }; }
      const err = applyNumeric(a, updates, parts, [
        ["shake", "motionShake", 0, 1], ["shake_speed", "motionShakeSpeed", 0, 1], ["pulse", "motionPulse", 0, 1], ["pulse_rate", "motionPulseRate", 0.1, 10],
      ]);
      if (err) return { ok: false, error: err };
      if (updates.motionShake === undefined && updates.motionPulse === undefined) { updates.motionShake = 0.3; parts.push("shake 0.3"); }
      return { ok: true, updates, summary: `shake/pulse on (${parts.join(", ")})` };
    }
    case "compression": {
      updates.compressionEnabled = enabled ? 1 : 0;
      if (!enabled) return { ok: true, updates, summary: "compression artifacts off" };
      const err = applyNumeric(a, updates, parts, [["amount", "compressionAmount", 0, 1], ["block_size", "compressionBlockSize", 0, 1]]);
      if (err) return { ok: false, error: err };
      return { ok: true, updates, summary: `compression artifacts on${parts.length ? ` (${parts.join(", ")})` : ""}` };
    }
    case "letterbox": {
      if (!enabled) { updates.letterboxRatio = 0; return { ok: true, updates, summary: "letterbox off" }; }
      const v = numRange(a.ratio, "ratio", 0.2, 5);
      if (typeof v === "string") return { ok: false, error: v };
      updates.letterboxRatio = v ?? 2.35;
      return { ok: true, updates, summary: `letterbox on (ratio ${updates.letterboxRatio})` };
    }
  }
}

/**
 * Effect registry: every GPU effect a clip can carry, as a fragment shader plus
 * the clip fields that feed its uniforms.
 *
 * Two rules keep preview and export in agreement:
 *
 * 1. Effects run in registry order. Opaque effects (which can be baked into an
 *    H.264 intermediate for export) come first; alpha-producing effects (which
 *    export still runs in FFmpeg, since H.264 has no alpha channel) come last.
 *    The bake therefore renders a prefix of the chain, and FFmpeg finishes it.
 * 2. `bakeParams` is the complete list of inputs that change a baked result,
 *    so the bake cache key can be derived from it.
 */

import { hexToRgb } from "../chromaKey";
import { clamp01, type EffectClipFields, type EffectDef, type EffectEnvelopes, type ResolvedEffect } from "./defs";
import {
  colorCorrection, look, region, glitch, film, duotone, posterize, halftone, motion, letterbox, compression,
} from "./extendedEffects";

export type { EffectClipFields, EffectDef, EffectEnvelopes, ResolvedEffect } from "./defs";
export { mergeEffectFields, inheritedEffectGroups, EFFECT_GROUPS, LOOK_PRESETS } from "infographics/clipEffects";

// ---------------------------------------------------------------------------
// Chromatic aberration: shift red and blue in opposite directions. Amount is
// a fraction of the frame width (1.0 = 2% of width), angle is the shift
// direction in degrees, 0 = horizontal.
// ---------------------------------------------------------------------------

export interface ChromaticAberrationParams {
  amount: number; // 0..1
  angleDeg: number; // 0..360
}

export const CHROMATIC_ABERRATION_MAX_SHIFT = 0.02;

const chromaticAberration: EffectDef<ChromaticAberrationParams> = {
  id: "chromaticAberration",
  label: "Chromatic aberration",
  producesAlpha: false,
  fragmentSource: `
uniform vec2 u_shift; // in uv units
void main() {
  vec4 c = texture(u_tex, v_uv);
  float r = texture(u_tex, v_uv + u_shift).r;
  float b = texture(u_tex, v_uv - u_shift).b;
  outColor = vec4(r, c.g, b, c.a);
}
`,
  paramsFromClip: (clip) => {
    const amount = clip.chromaticAberration ?? 0;
    if (!(amount > 0)) return null;
    return { amount: Math.min(1, amount), angleDeg: clip.chromaticAberrationAngle ?? 0 };
  },
  scaleParams: (p, e) => ({ ...p, amount: p.amount * e }),
  setUniforms: (gl, uniform, p) => {
    const rad = (p.angleDeg * Math.PI) / 180;
    const mag = p.amount * CHROMATIC_ABERRATION_MAX_SHIFT;
    // Scale the y component so the shift is the same length on screen for a
    // non-square frame (uv units are per-axis).
    const res = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const aspect = res[3] > 0 ? res[2] / res[3] : 1;
    gl.uniform2f(uniform("u_shift"), Math.cos(rad) * mag, Math.sin(rad) * mag * aspect);
  },
};

// ---------------------------------------------------------------------------
// VHS: film grain, chroma bleed (sharp luma, smeared color), per-row jitter
// and a drifting band of tracking static. All animation keys off u_time.
// ---------------------------------------------------------------------------

export interface VhsParams {
  grain: number; // 0..1
  bleed: number; // 0..1
  tracking: number; // 0..1
}

const vhs: EffectDef<VhsParams> = {
  id: "vhs",
  label: "VHS",
  producesAlpha: false,
  fragmentSource: `
uniform float u_grain;
uniform float u_bleed;
uniform float u_tracking;
void main() {
  float seed = frameSeed();
  vec2 uv = v_uv;
  float row = floor(uv.y * u_resolution.y);

  // Tracking band: a strip of static that drifts up the frame about every 4s.
  float bandPos = fract(u_time * 0.23);
  float band = 1.0 - smoothstep(0.0, 0.06, abs(uv.y - bandPos));
  // Rows inside the band tear sideways; every row wobbles a little.
  uv.x += (hash21(vec2(row, seed)) - 0.5) * 0.03 * u_tracking * band;
  uv.x += (hash21(vec2(floor(row * 0.25), seed + 7.0)) - 0.5) * 0.003 * u_tracking;

  // Chroma bleed: keep luma from the center tap, take color from a
  // horizontal average. Tap spacing is in source pixels.
  vec4 center = texture(u_tex, uv);
  float step = u_bleed * 6.0 / u_resolution.x;
  vec3 blur = vec3(0.0);
  for (int i = -2; i <= 2; i++) {
    blur += texture(u_tex, uv + vec2(float(i) * step, 0.0)).rgb;
  }
  blur /= 5.0;
  vec3 col = blur - luma(blur) + luma(center.rgb);
  // Tape wash: lift blacks and lose a little saturation with the bleed amount.
  col = mix(col, vec3(luma(col)), 0.2 * u_bleed);
  col = col * (1.0 - 0.06 * u_bleed) + 0.06 * u_bleed;

  // Grain: per-pixel noise reseeded every frame.
  float n = hash21(gl_FragCoord.xy + vec2(seed * 17.0, seed * 31.0)) - 0.5;
  col += n * u_grain * 0.25;
  // Static inside the tracking band.
  col += (hash21(gl_FragCoord.xy * 0.5 + vec2(seed * 3.0)) - 0.5) * band * u_tracking * 0.7;

  outColor = vec4(clamp(col, 0.0, 1.0), center.a);
}
`,
  paramsFromClip: (clip) => {
    if (!clip.vhsEnabled) return null;
    return {
      grain: clamp01(clip.vhsGrain ?? 0.5),
      bleed: clamp01(clip.vhsBleed ?? 0.5),
      tracking: clamp01(clip.vhsTracking ?? 0.3),
    };
  },
  scaleParams: (p, e) => ({ grain: p.grain * e, bleed: p.bleed * e, tracking: p.tracking * e }),
  setUniforms: (gl, uniform, p) => {
    gl.uniform1f(uniform("u_grain"), p.grain);
    gl.uniform1f(uniform("u_bleed"), p.bleed);
    gl.uniform1f(uniform("u_tracking"), p.tracking);
  },
};

// ---------------------------------------------------------------------------
// CRT: scan lines, green phosphor, vignette and a faint flicker. Line spacing
// is a fixed count over the frame height, not a pixel period, so the pattern
// survives the export scaling the baked source to the project resolution.
// ---------------------------------------------------------------------------

export interface CrtParams {
  intensity: number; // 0..1 scan line / vignette / flicker strength
  tint: number; // 0..1 how far toward green phosphor
}

export const CRT_LINE_COUNT = 270;

const crt: EffectDef<CrtParams> = {
  id: "crt",
  label: "CRT",
  producesAlpha: false,
  fragmentSource: `
uniform float u_intensity;
uniform float u_tint;
uniform float u_lines;
void main() {
  vec4 c = texture(u_tex, v_uv);
  vec3 phosphor = vec3(0.25, 1.0, 0.4);
  vec3 col = mix(c.rgb, luma(c.rgb) * phosphor, u_tint);

  // Scan lines: bright at line centers, dark in the gaps.
  float scan = 0.5 + 0.5 * sin(v_uv.y * u_lines * 6.28318);
  col *= 1.0 - u_intensity * 0.65 * (1.0 - scan);

  // Vignette toward the corners.
  vec2 d = v_uv - 0.5;
  col *= 1.0 - u_intensity * 0.9 * dot(d, d);

  // Flicker: a small per-frame brightness wobble.
  col *= 1.0 - u_intensity * 0.05 * hash21(vec2(frameSeed(), 3.0));

  outColor = vec4(clamp(col, 0.0, 1.0), c.a);
}
`,
  paramsFromClip: (clip) => {
    if (!clip.crtEnabled) return null;
    return {
      intensity: clamp01(clip.crtIntensity ?? 0.6),
      tint: clamp01(clip.crtTint ?? 0.8),
    };
  },
  setUniforms: (gl, uniform, p) => {
    gl.uniform1f(uniform("u_intensity"), p.intensity);
    gl.uniform1f(uniform("u_tint"), p.tint);
    gl.uniform1f(uniform("u_lines"), CRT_LINE_COUNT);
  },
};

// ---------------------------------------------------------------------------
// Chroma key. Same math as FFmpeg's chromakey filter and the CPU version in
// lib/chromaKey.ts: chroma distance in BT.601 U/V computed from RGB deltas.
// ---------------------------------------------------------------------------

export interface ChromaKeyParams {
  color: [number, number, number]; // 0..255
  similarity: number;
  blend: number;
}

const chromaKey: EffectDef<ChromaKeyParams> = {
  id: "chromaKey",
  label: "Chroma key",
  producesAlpha: true,
  fragmentSource: `
uniform vec3 u_keyColor;    // 0..255
uniform float u_similarity; // 0..1
uniform float u_blend;      // 0..1
void main() {
  vec4 c = texture(u_tex, v_uv);
  vec3 d = c.rgb * 255.0 - u_keyColor;
  float du = dot(d, vec3(-0.168736, -0.331264, 0.5));
  float dv = dot(d, vec3(0.5, -0.418688, -0.081312));
  float dist = sqrt(du * du + dv * dv);
  float maxDist = u_similarity * 255.0;
  float blendRange = u_blend * 255.0;
  float a = c.a;
  if (dist < maxDist) {
    a = 0.0;
  } else if (blendRange > 0.0 && dist < maxDist + blendRange) {
    a = min(1.0, (dist - maxDist) / blendRange);
  }
  outColor = vec4(c.rgb, a);
}
`,
  paramsFromClip: (clip) => {
    if (!clip.chromaKeyEnabled) return null;
    return {
      color: hexToRgb(clip.chromaKeyColor || "#00ff00"),
      similarity: clip.chromaKeySimilarity ?? 0.3,
      blend: clip.chromaKeyBlend ?? 0.05,
    };
  },
  setUniforms: (gl, uniform, p) => {
    gl.uniform3f(uniform("u_keyColor"), p.color[0], p.color[1], p.color[2]);
    gl.uniform1f(uniform("u_similarity"), p.similarity);
    gl.uniform1f(uniform("u_blend"), p.blend);
  },
};

/**
 * Ordered registry: opaque (bakeable) effects first, alpha effects last.
 * Within the opaque set: color work, then pixel-level stylization, then
 * frame-level motion and framing, so bars stay put while the picture shakes.
 */
export const EFFECTS: ReadonlyArray<EffectDef<unknown>> = [
  colorCorrection as EffectDef<unknown>,
  look as EffectDef<unknown>,
  duotone as EffectDef<unknown>,
  posterize as EffectDef<unknown>,
  halftone as EffectDef<unknown>,
  region as EffectDef<unknown>,
  compression as EffectDef<unknown>,
  glitch as EffectDef<unknown>,
  chromaticAberration as EffectDef<unknown>,
  vhs as EffectDef<unknown>,
  film as EffectDef<unknown>,
  crt as EffectDef<unknown>,
  motion as EffectDef<unknown>,
  letterbox as EffectDef<unknown>,
  chromaKey as EffectDef<unknown>,
];

/**
 * The effects a clip has switched on, in render order. `envelopes` (per
 * effect id, from timing windows) fades each effect: effects with a
 * scaleParams hook scale their strength, the rest crossfade in the pipeline.
 * An envelope of 0 drops the pass entirely.
 */
export function resolveClipEffects(clip: EffectClipFields, envelopes?: EffectEnvelopes): ResolvedEffect[] {
  const out: ResolvedEffect[] = [];
  for (const def of EFFECTS) {
    let params = def.paramsFromClip(clip);
    if (params === null) continue;
    const envelope = Math.max(0, Math.min(1, envelopes?.[def.id] ?? 1));
    if (envelope <= 0) continue;
    let mix = envelope;
    if (envelope < 1 && def.scaleParams) {
      params = def.scaleParams(params, envelope);
      mix = 1;
    }
    const finalParams = params;
    out.push({
      def,
      params: finalParams,
      pass: {
        fragmentSource: def.fragmentSource,
        setUniforms: (gl, uniform) => def.setUniforms(gl, uniform, finalParams),
        envelope: mix,
      },
    });
  }
  return out;
}

export function clipHasGpuEffects(clip: EffectClipFields): boolean {
  return resolveClipEffects(clip).length > 0;
}

/** The prefix of the chain that export needs baked (opaque effects only). */
export function resolveBakeEffects(clip: EffectClipFields, envelopes?: EffectEnvelopes): ResolvedEffect[] {
  return resolveClipEffects(clip, envelopes).filter((e) => !e.def.producesAlpha);
}

export function clipNeedsBake(clip: EffectClipFields): boolean {
  return resolveBakeEffects(clip).length > 0;
}

/** Stable description of everything that changes a baked result. */
export function bakeParams(clip: EffectClipFields): Array<{ id: string; params: unknown }> {
  return resolveBakeEffects(clip).map((e) => ({ id: e.def.id, params: e.params }));
}

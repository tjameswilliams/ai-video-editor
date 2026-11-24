/**
 * Types shared by the effect definition modules (registry.ts and
 * extendedEffects.ts). Kept separate so the definition files do not import
 * each other at runtime.
 */

import type { GlPass } from "./glPipeline";
import type { EffectFields } from "infographics/clipEffects";

export type EffectClipFields = EffectFields;

export interface EffectDef<P> {
  id: string;
  label: string;
  /** True when the shader changes alpha. Such effects cannot be baked to H.264. */
  producesAlpha: boolean;
  fragmentSource: string;
  /** Read this effect's parameters off a clip, or null when the effect is off. */
  paramsFromClip: (clip: EffectClipFields) => P | null;
  setUniforms: (gl: WebGL2RenderingContext, uniform: (name: string) => WebGLUniformLocation | null, params: P) => void;
  /**
   * How a timing envelope (0..1) fades the effect. Default: the pipeline
   * crossfades the pass output with its input. Effects that move pixels
   * (shake, glitch) look wrong crossfaded, so they scale their strength
   * instead by implementing this hook.
   */
  scaleParams?: (params: P, envelope: number) => P;
}

export interface ResolvedEffect {
  def: EffectDef<unknown>;
  params: unknown;
  pass: GlPass;
}

/** Envelope per effect group id (see infographics/effectWindows.ts). Missing = 1. */
export type EffectEnvelopes = Record<string, number>;

export function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function clampRange(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function hexToRgb01(hex: string, fallback: [number, number, number]): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

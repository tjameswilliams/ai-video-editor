/**
 * Effect windows: when an effect applies within a clip (or a track), with a
 * transition in and out. Shared by the preview, the export bake, and the
 * server, so the envelope a frame gets is the same everywhere.
 *
 * Semantics
 * - A window covers [startTime, endTime]. The envelope ramps 0 -> 1 over
 *   transitionIn from startTime, holds at 1, and ramps 1 -> 0 over
 *   transitionOut ending at endTime, using the window's easing.
 * - Several windows for the same effect combine by max.
 * - No windows means the effect is on for the whole clip (envelope 1).
 * - Clip windows are in clip-output seconds (post speed ramp), like zoom
 *   cuts. Track windows are in timeline seconds.
 */

import { applyEasing, type ZoomEasing } from "./zoom";
import type { EffectGroupId } from "./clipEffects";

export type EffectEasing = ZoomEasing;

export interface EffectWindow {
  id?: string;
  effect: EffectGroupId | string;
  startTime: number;
  endTime: number;
  transitionIn?: number | null;
  transitionOut?: number | null;
  easing?: string | null;
}

export const DEFAULT_WINDOW_TRANSITION = 0.5;

/** Envelope (0..1) of one window at time t. */
export function windowEnvelopeAt(w: EffectWindow, t: number): number {
  const dur = w.endTime - w.startTime;
  if (dur <= 0 || t < w.startTime || t > w.endTime) return 0;
  let inDur = Math.max(0, w.transitionIn ?? DEFAULT_WINDOW_TRANSITION);
  let outDur = Math.max(0, w.transitionOut ?? DEFAULT_WINDOW_TRANSITION);
  if (inDur + outDur > dur) {
    const s = dur / (inDur + outDur);
    inDur *= s;
    outDur *= s;
  }
  const local = t - w.startTime;
  const easing = (w.easing ?? "easeInOut") as ZoomEasing;
  if (inDur > 0 && local < inDur) return applyEasing(local / inDur, easing);
  if (outDur > 0 && local > dur - outDur) return applyEasing((dur - local) / outDur, easing);
  return 1;
}

/**
 * Envelope for one effect at time t given all windows on the owner. Windows
 * for other effects are ignored. No windows for this effect means 1.
 */
export function evaluateEffectEnvelope(windows: EffectWindow[] | undefined | null, effect: string, t: number): number {
  if (!windows || windows.length === 0) return 1;
  let any = false;
  let best = 0;
  for (const w of windows) {
    if (w.effect !== effect) continue;
    any = true;
    const e = windowEnvelopeAt(w, t);
    if (e > best) best = e;
    if (best >= 1) break;
  }
  return any ? best : 1;
}

/**
 * Forward speed-ramp mapping: seconds into the trimmed source -> clip-output
 * seconds. Inverse of outputToSourceTime in the preview and of the FFmpeg
 * setpts expression in the export. speed 1 is the identity.
 */
export function sourceToOutputTime(srcT: number, rawDur: number, speed: number, rampIn: number, rampOut: number): number {
  if (speed === 1 || rawDur <= 0) return srcT;
  let ri = Math.max(0, rampIn);
  let ro = Math.max(0, rampOut);
  if (ri + ro > rawDur) {
    const s = rawDur / (ri + ro);
    ri *= s;
    ro *= s;
  }
  const k = speed - 1;
  const rampInOut = ri > 0 && Math.abs(k) > 0.001 ? (ri / k) * Math.log(1 + (k * Math.min(srcT, ri)) / ri) : Math.min(srcT, ri);
  if (srcT <= ri) return rampInOut;
  const T_ri = ri > 0 && Math.abs(k) > 0.001 ? (ri / k) * Math.log(1 + k) : ri;
  const roStart = rawDur - ro;
  if (srcT <= roStart) return T_ri + (srcT - ri) / speed;
  const T_roStart = T_ri + (roStart - ri) / speed;
  const rel = srcT - roStart;
  if (ro > 0 && Math.abs(k) > 0.001) {
    return T_roStart + (ro / (1 - speed)) * Math.log(1 + ((1 - speed) * rel) / (speed * ro));
  }
  return T_roStart + rel / speed;
}

export const EFFECT_WINDOW_EASINGS: readonly EffectEasing[] = ["linear", "easeIn", "easeOut", "easeInOut"];

export function isEffectWindowEasing(v: unknown): v is EffectEasing {
  return typeof v === "string" && (EFFECT_WINDOW_EASINGS as readonly string[]).includes(v);
}

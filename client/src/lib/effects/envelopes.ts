/**
 * Turns a clip's (and its track's) effect windows into per-frame envelopes.
 *
 * For each effect group: if the clip owns the effect (it enabled it), the
 * clip's windows apply in clip-output seconds; if the effect comes from the
 * track, the track's windows apply in timeline seconds. Both are derived
 * from the source time of the frame being rendered, which is what the
 * preview's <video> and the bake loop both know.
 */

import { EFFECT_GROUPS, inheritedEffectGroups, type EffectFields } from "infographics/clipEffects";
import { evaluateEffectEnvelope, sourceToOutputTime, type EffectWindow } from "infographics/effectWindows";
import type { EffectEnvelopes } from "./defs";

export interface EnvelopeClip extends EffectFields {
  offset?: number | null;
  trimStart?: number | null;
  trimEnd?: number | null;
  duration?: number | null;
  speed?: number | null;
  speedRampIn?: number | null;
  speedRampOut?: number | null;
  reverse?: number | boolean | null;
  effectWindows?: EffectWindow[] | null;
}

export interface EnvelopeTrack extends EffectFields {
  effectWindows?: EffectWindow[] | null;
}

export interface EnvelopeResolver {
  /** Envelopes for the frame at `sourceTime` seconds into the source file. */
  at: (sourceTime: number) => EffectEnvelopes | undefined;
  /** Stable description of every window that can change a rendered frame. */
  key: string;
  /** Clip-output seconds for a source time (speed ramps applied). */
  outputTime: (sourceTime: number) => number;
}

export function makeEnvelopeResolver(track: EnvelopeTrack | null | undefined, clip: EnvelopeClip): EnvelopeResolver {
  const trimStart = clip.trimStart ?? 0;
  const trimEnd = clip.trimEnd ?? clip.duration ?? 0;
  const rawDur = Math.max(0, trimEnd - trimStart);
  const speed = clip.speed || 1;
  const ri = clip.speedRampIn || 0;
  const ro = clip.speedRampOut || 0;
  const offset = clip.offset || 0;
  const fromTrack = new Set(inheritedEffectGroups(track, clip));

  const clipWindows = clip.effectWindows ?? [];
  const trackWindows = track?.effectWindows ?? [];
  const relevant = EFFECT_GROUPS.filter((g) => {
    const source = fromTrack.has(g.id) ? trackWindows : clipWindows;
    return source.some((w) => w.effect === g.id);
  });

  const outputTime = (sourceTime: number) => {
    const srcRel = clip.reverse ? trimEnd - sourceTime : sourceTime - trimStart;
    return sourceToOutputTime(Math.max(0, srcRel), rawDur, speed, ri, ro);
  };

  const key = JSON.stringify({
    clip: clipWindows.map((w) => [w.effect, w.startTime, w.endTime, w.transitionIn, w.transitionOut, w.easing]),
    track: [...fromTrack].sort().map((g) => trackWindows.filter((w) => w.effect === g).map((w) => [w.effect, w.startTime, w.endTime, w.transitionIn, w.transitionOut, w.easing])),
    offset,
  });

  return {
    key,
    outputTime,
    at: (sourceTime) => {
      if (relevant.length === 0) return undefined;
      const outT = outputTime(sourceTime);
      const env: EffectEnvelopes = {};
      for (const g of relevant) {
        env[g.id] = fromTrack.has(g.id)
          ? evaluateEffectEnvelope(trackWindows, g.id, offset + outT)
          : evaluateEffectEnvelope(clipWindows, g.id, outT);
      }
      return env;
    },
  };
}

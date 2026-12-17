import { describe, test, expect } from "bun:test";
import { evaluateEffectEnvelope, windowEnvelopeAt, sourceToOutputTime } from "../../../../../infographics/effectWindows";
import { makeEnvelopeResolver } from "../envelopes";
import { resolveClipEffects } from "../registry";

describe("windowEnvelopeAt", () => {
  const w = { effect: "glitch", startTime: 2, endTime: 6, transitionIn: 1, transitionOut: 1, easing: "linear" };
  test("ramps in, holds, ramps out", () => {
    expect(windowEnvelopeAt(w, 1.9)).toBe(0);
    expect(windowEnvelopeAt(w, 2.5)).toBeCloseTo(0.5);
    expect(windowEnvelopeAt(w, 4)).toBe(1);
    expect(windowEnvelopeAt(w, 5.5)).toBeCloseTo(0.5);
    expect(windowEnvelopeAt(w, 6.1)).toBe(0);
  });
  test("scales transitions that overlap", () => {
    const short = { ...w, endTime: 3 }; // 1s window, 1s+1s transitions -> 0.5 each
    expect(windowEnvelopeAt(short, 2.5)).toBeCloseTo(1);
    expect(windowEnvelopeAt(short, 2.25)).toBeCloseTo(0.5);
  });
});

describe("evaluateEffectEnvelope", () => {
  const windows = [
    { effect: "glitch", startTime: 0, endTime: 2, transitionIn: 0, transitionOut: 0 },
    { effect: "glitch", startTime: 5, endTime: 6, transitionIn: 0, transitionOut: 0 },
    { effect: "vhs", startTime: 0, endTime: 10, transitionIn: 0, transitionOut: 0 },
  ];
  test("no windows for an effect means always on", () => {
    expect(evaluateEffectEnvelope(windows, "crt", 3)).toBe(1);
    expect(evaluateEffectEnvelope([], "glitch", 3)).toBe(1);
  });
  test("outside every window is off, inside any is on", () => {
    expect(evaluateEffectEnvelope(windows, "glitch", 3)).toBe(0);
    expect(evaluateEffectEnvelope(windows, "glitch", 5.5)).toBe(1);
    expect(evaluateEffectEnvelope(windows, "vhs", 3)).toBe(1);
  });
});

describe("sourceToOutputTime", () => {
  test("identity at speed 1", () => {
    expect(sourceToOutputTime(3, 10, 1, 0, 0)).toBe(3);
  });
  test("constant speed divides", () => {
    expect(sourceToOutputTime(4, 10, 2, 0, 0)).toBe(2);
  });
  test("with ramps the mapping is monotonic and ends at the effective duration", () => {
    const rawDur = 10, speed = 2, ri = 2, ro = 2;
    let last = -1;
    for (let s = 0; s <= rawDur; s += 0.25) {
      const o = sourceToOutputTime(s, rawDur, speed, ri, ro);
      expect(o).toBeGreaterThan(last);
      last = o;
    }
    // ramp-in 2s at 1->2x = 2*ln2 out-seconds, middle 6s at 2x = 3s, ramp-out 2s at 2->1x = 2*ln2
    expect(last).toBeCloseTo(3 + 4 * Math.LN2, 5);
  });
});

describe("makeEnvelopeResolver", () => {
  const clip = {
    offset: 10, trimStart: 1, trimEnd: 5, duration: 20, speed: 1,
    glitchEnabled: 1, effectWindows: [{ id: "w1", clipId: "c", trackId: null, effect: "glitch", startTime: 1, endTime: 3, transitionIn: 0, transitionOut: 0, easing: "linear", createdAt: "" }],
  };
  test("clip windows use clip-output time", () => {
    const r = makeEnvelopeResolver(null, clip);
    expect(r.at(1.5)?.glitch).toBe(0); // 0.5s into the clip
    expect(r.at(3)?.glitch).toBe(1);   // 2s into the clip
  });
  test("track windows use timeline time for inherited effects", () => {
    const track = { crtEnabled: 1, effectWindows: [{ id: "t1", clipId: null, trackId: "t", effect: "crt", startTime: 11, endTime: 12, transitionIn: 0, transitionOut: 0, easing: "linear", createdAt: "" }] };
    const r = makeEnvelopeResolver(track, { ...clip, glitchEnabled: 0, effectWindows: [] });
    expect(r.at(1)?.crt).toBe(0);   // timeline 10
    expect(r.at(2.5)?.crt).toBe(1); // timeline 11.5
  });
  test("returns undefined when nothing is timed", () => {
    expect(makeEnvelopeResolver(null, { ...clip, effectWindows: [] }).at(2)).toBeUndefined();
  });
});

describe("envelopes in resolveClipEffects", () => {
  test("crossfade effects carry the envelope on the pass, scaled effects fold it into params", () => {
    const eff = resolveClipEffects({ crtEnabled: 1, glitchEnabled: 1, glitchAmount: 1, glitchBlocks: 1 }, { crt: 0.25, glitch: 0.25 });
    const crt = eff.find((e) => e.def.id === "crt")!;
    const glitch = eff.find((e) => e.def.id === "glitch")!;
    expect(crt.pass.envelope).toBe(0.25);
    expect(glitch.pass.envelope).toBe(1);
    expect(glitch.params).toEqual({ amount: 0.25, blocks: 0.25 });
  });
  test("an envelope of zero drops the pass", () => {
    expect(resolveClipEffects({ crtEnabled: 1 }, { crt: 0 })).toHaveLength(0);
  });
});

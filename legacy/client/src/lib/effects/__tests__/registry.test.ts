import { describe, test, expect } from "bun:test";
import {
  EFFECTS,
  resolveClipEffects,
  resolveBakeEffects,
  clipNeedsBake,
  clipHasGpuEffects,
  bakeParams,
} from "../registry";

describe("effect registry ordering", () => {
  test("opaque effects come before alpha effects", () => {
    let seenAlpha = false;
    for (const def of EFFECTS) {
      if (def.producesAlpha) seenAlpha = true;
      else expect(seenAlpha).toBe(false);
    }
  });
});

describe("resolveClipEffects", () => {
  test("no effects for a plain clip", () => {
    expect(resolveClipEffects({})).toEqual([]);
    expect(clipHasGpuEffects({ chromaticAberration: 0, chromaKeyEnabled: 0 })).toBe(false);
  });

  test("chroma key alone is a GPU effect but needs no bake", () => {
    const clip = { chromaKeyEnabled: 1, chromaKeyColor: "#00ff00" };
    expect(resolveClipEffects(clip).map((e) => e.def.id)).toEqual(["chromaKey"]);
    expect(clipHasGpuEffects(clip)).toBe(true);
    expect(clipNeedsBake(clip)).toBe(false);
  });

  test("chromatic aberration runs before chroma key and is the only baked pass", () => {
    const clip = { chromaKeyEnabled: 1, chromaticAberration: 0.5, chromaticAberrationAngle: 45 };
    expect(resolveClipEffects(clip).map((e) => e.def.id)).toEqual(["chromaticAberration", "chromaKey"]);
    expect(resolveBakeEffects(clip).map((e) => e.def.id)).toEqual(["chromaticAberration"]);
    expect(clipNeedsBake(clip)).toBe(true);
  });

  test("chroma key params match the CPU defaults", () => {
    const [ck] = resolveClipEffects({ chromaKeyEnabled: true });
    expect(ck.params).toEqual({ color: [0, 255, 0], similarity: 0.3, blend: 0.05 });
  });

  test("amount is clamped to 1", () => {
    const [ca] = resolveClipEffects({ chromaticAberration: 3 });
    expect(ca.params).toEqual({ amount: 1, angleDeg: 0 });
  });
});

describe("bakeParams", () => {
  test("only includes bakeable effects, in order", () => {
    const params = bakeParams({ chromaKeyEnabled: 1, chromaticAberration: 0.25, chromaticAberrationAngle: 90 });
    expect(params).toEqual([{ id: "chromaticAberration", params: { amount: 0.25, angleDeg: 90 } }]);
  });

  test("changes when a bakeable parameter changes", () => {
    const a = JSON.stringify(bakeParams({ chromaticAberration: 0.25 }));
    const b = JSON.stringify(bakeParams({ chromaticAberration: 0.26 }));
    expect(a).not.toEqual(b);
  });

  test("ignores chroma key changes", () => {
    const a = JSON.stringify(bakeParams({ chromaticAberration: 0.25, chromaKeyEnabled: 0 }));
    const b = JSON.stringify(bakeParams({ chromaticAberration: 0.25, chromaKeyEnabled: 1, chromaKeySimilarity: 0.9 }));
    expect(a).toEqual(b);
  });
});

describe("vhs and crt", () => {
  test("are opaque, bakeable, and run between chromatic aberration and chroma key", () => {
    const clip = { chromaticAberration: 0.2, vhsEnabled: 1, crtEnabled: 1, chromaKeyEnabled: 1 };
    expect(resolveClipEffects(clip).map((e) => e.def.id)).toEqual(["chromaticAberration", "vhs", "crt", "chromaKey"]);
    expect(resolveBakeEffects(clip).map((e) => e.def.id)).toEqual(["chromaticAberration", "vhs", "crt"]);
  });

  test("use defaults when only the enable flag is set", () => {
    const [v] = resolveClipEffects({ vhsEnabled: true });
    expect(v.params).toEqual({ grain: 0.5, bleed: 0.5, tracking: 0.3 });
    const [c] = resolveClipEffects({ crtEnabled: 1 });
    expect(c.params).toEqual({ intensity: 0.6, tint: 0.8 });
  });

  test("clamp parameters into 0..1", () => {
    const [v] = resolveClipEffects({ vhsEnabled: 1, vhsGrain: 4, vhsBleed: -1, vhsTracking: 0.5 });
    expect(v.params).toEqual({ grain: 1, bleed: 0, tracking: 0.5 });
  });

  test("shaders only animate from u_time, never from wall-clock uniforms", () => {
    for (const def of EFFECTS) {
      expect(def.fragmentSource).not.toMatch(/u_now|u_clock|Date/);
    }
  });

  test("bake key changes when a VHS slider moves", () => {
    const a = JSON.stringify(bakeParams({ vhsEnabled: 1, vhsGrain: 0.5 }));
    const b = JSON.stringify(bakeParams({ vhsEnabled: 1, vhsGrain: 0.51 }));
    expect(a).not.toEqual(b);
  });
});

describe("extended effects", () => {
  test("full chain order: color work, stylization, motion, framing, then chroma key", () => {
    const clip = {
      ccEnabled: 1, lookPreset: "vintage", duotoneEnabled: 1, posterizeLevels: 4, halftoneEnabled: 1,
      regionEnabled: 1, glitchEnabled: 1, chromaticAberration: 0.2, vhsEnabled: 1, filmEnabled: 1, crtEnabled: 1,
      motionShake: 0.5, letterboxRatio: 2.35, chromaKeyEnabled: 1,
    };
    expect(resolveClipEffects(clip).map((e) => e.def.id)).toEqual([
      "colorCorrection", "look", "duotone", "posterize", "halftone", "region", "glitch",
      "chromaticAberration", "vhs", "film", "crt", "motion", "letterbox", "chromaKey",
    ]);
    expect(resolveBakeEffects(clip).map((e) => e.def.id)).not.toContain("chromaKey");
    expect(resolveBakeEffects(clip)).toHaveLength(13);
  });

  test("switch semantics for value-driven effects", () => {
    expect(resolveClipEffects({ posterizeLevels: 1 })).toHaveLength(0);
    expect(resolveClipEffects({ posterizeLevels: 40 })[0].params).toEqual({ levels: 16 });
    expect(resolveClipEffects({ lookPreset: "none" })).toHaveLength(0);
    expect(resolveClipEffects({ lookPreset: "bogus" })).toHaveLength(0);
    expect(resolveClipEffects({ lookPreset: "cinematic" })[0].params).toEqual({ preset: 5, strength: 1 });
    expect(resolveClipEffects({ motionPulse: 0.5 })[0].params).toMatchObject({ shake: 0, pulse: 0.5, pulseRate: 2 });
    expect(resolveClipEffects({ letterboxRatio: 0 })).toHaveLength(0);
  });

  test("region defaults and mode fallback", () => {
    const [r] = resolveClipEffects({ regionEnabled: 1, regionMode: "weird" });
    expect(r.params).toEqual({ mode: "pixelate", x: 35, y: 35, width: 30, height: 30, amount: 0.6 });
  });

  test("duotone falls back to defaults on bad hex", () => {
    const [d] = resolveClipEffects({ duotoneEnabled: 1, duotoneShadow: "blue", duotoneHighlight: "#ffffff" });
    expect(d.params).toEqual({ shadow: [0.1, 0.08, 0.27], highlight: [1, 1, 1] });
  });

  test("color correction clamps to -1..1", () => {
    const [c] = resolveClipEffects({ ccEnabled: 1, ccExposure: 3, ccContrast: -3, ccVignette: 2 });
    expect(c.params).toMatchObject({ exposure: 1, contrast: -1, vignette: 1 });
  });
});

describe("compression artifacts", () => {
  test("sits between region and glitch and scales with the envelope", () => {
    const ids = resolveClipEffects({ regionEnabled: 1, compressionEnabled: 1, glitchEnabled: 1 }).map((e) => e.def.id);
    expect(ids).toEqual(["region", "compression", "glitch"]);
    const [c] = resolveClipEffects({ compressionEnabled: 1, compressionAmount: 0.8, compressionBlockSize: 0.5 }, { compression: 0.5 });
    expect(c.params).toEqual({ amount: 0.4, blockSize: 0.5 });
    expect(c.pass.envelope).toBe(1);
  });
  test("defaults", () => {
    const [c] = resolveClipEffects({ compressionEnabled: true });
    expect(c.params).toEqual({ amount: 0.6, blockSize: 0.4 });
  });
});

import { describe, test, expect } from "bun:test";
import { effectUpdatesFromArgs } from "../effectFields";

describe("effectUpdatesFromArgs", () => {
  test("rejects unknown effects", () => {
    const r = effectUpdatesFromArgs({ effect: "sepia", enabled: true });
    expect(r.ok).toBe(false);
  });

  test("requires enabled or a parameter", () => {
    expect(effectUpdatesFromArgs({ effect: "vhs" }).ok).toBe(false);
  });

  test("a parameter implies enabled", () => {
    const r = effectUpdatesFromArgs({ effect: "vhs", grain: 0.8 });
    expect(r.ok && r.updates).toEqual({ vhsEnabled: 1, vhsGrain: 0.8 });
  });

  test("disabling clears the enable flag only", () => {
    const r = effectUpdatesFromArgs({ effect: "crt", enabled: false, intensity: 0.9 });
    expect(r.ok && r.updates).toEqual({ crtEnabled: 0 });
  });

  test("chromatic aberration uses amount as its switch", () => {
    expect(effectUpdatesFromArgs({ effect: "chromatic_aberration", enabled: true }).ok && effectUpdatesFromArgs({ effect: "chromatic_aberration", enabled: true })).toMatchObject({ updates: { chromaticAberration: 0.3 } });
    const off = effectUpdatesFromArgs({ effect: "chromatic_aberration", enabled: false });
    expect(off.ok && off.updates).toEqual({ chromaticAberration: 0 });
    const angled = effectUpdatesFromArgs({ effect: "chromatic_aberration", amount: 2, angle: -90 });
    expect(angled.ok && angled.updates).toEqual({ chromaticAberration: 1, chromaticAberrationAngle: 270 });
  });

  test("clamps 0..1 parameters and validates types", () => {
    const r = effectUpdatesFromArgs({ effect: "crt", intensity: 5, tint: -1 });
    expect(r.ok && r.updates).toEqual({ crtEnabled: 1, crtIntensity: 1, crtTint: 0 });
    expect(effectUpdatesFromArgs({ effect: "crt", intensity: "high" }).ok).toBe(false);
  });

  test("chroma key validates the hex color", () => {
    expect(effectUpdatesFromArgs({ effect: "chroma_key", color: "green" }).ok).toBe(false);
    const r = effectUpdatesFromArgs({ effect: "chroma_key", color: "#00FF00", similarity: 0.4 });
    expect(r.ok && r.updates).toEqual({ chromaKeyEnabled: 1, chromaKeyColor: "#00FF00", chromaKeySimilarity: 0.4 });
  });
});

describe("extended effect args", () => {
  test("color correction maps and clamps", () => {
    const r = effectUpdatesFromArgs({ effect: "color_correction", exposure: 0.2, saturation: -5, vignette: 0.3 });
    expect(r.ok && r.updates).toEqual({ ccEnabled: 1, ccExposure: 0.2, ccSaturation: -1, ccVignette: 0.3 });
  });

  test("look validates the preset and defaults to the first", () => {
    expect(effectUpdatesFromArgs({ effect: "look", preset: "sepia" }).ok).toBe(false);
    const r = effectUpdatesFromArgs({ effect: "look", enabled: true });
    expect(r.ok && r.updates).toEqual({ lookPreset: "tealOrange" });
    const off = effectUpdatesFromArgs({ effect: "look", enabled: false });
    expect(off.ok && off.updates).toEqual({ lookPreset: "none" });
  });

  test("region takes a rectangle and mode", () => {
    const r = effectUpdatesFromArgs({ effect: "region", mode: "blur", x: 10, y: 20, width: 30, height: 5 });
    expect(r.ok && r.updates).toEqual({ regionEnabled: 1, regionMode: "blur", regionX: 10, regionY: 20, regionWidth: 30, regionHeight: 5 });
    expect(effectUpdatesFromArgs({ effect: "region", mode: "mosaic" }).ok).toBe(false);
  });

  test("posterize, letterbox and motion use value switches", () => {
    expect(effectUpdatesFromArgs({ effect: "posterize", levels: 3.4 }).ok && effectUpdatesFromArgs({ effect: "posterize", levels: 3.4 })).toMatchObject({ updates: { posterizeLevels: 3 } });
    expect(effectUpdatesFromArgs({ effect: "posterize", enabled: false }).ok && effectUpdatesFromArgs({ effect: "posterize", enabled: false })).toMatchObject({ updates: { posterizeLevels: 0 } });
    expect(effectUpdatesFromArgs({ effect: "letterbox", enabled: true }).ok && effectUpdatesFromArgs({ effect: "letterbox", enabled: true })).toMatchObject({ updates: { letterboxRatio: 2.35 } });
    const m = effectUpdatesFromArgs({ effect: "motion", enabled: true });
    expect(m.ok && m.updates).toEqual({ motionShake: 0.3 });
    const off = effectUpdatesFromArgs({ effect: "motion", enabled: false });
    expect(off.ok && off.updates).toEqual({ motionShake: 0, motionPulse: 0 });
  });

  test("duotone validates hex colors", () => {
    expect(effectUpdatesFromArgs({ effect: "duotone", shadow_color: "navy" }).ok).toBe(false);
    const r = effectUpdatesFromArgs({ effect: "duotone", shadow_color: "#000000", highlight_color: "#ffffff" });
    expect(r.ok && r.updates).toEqual({ duotoneEnabled: 1, duotoneShadow: "#000000", duotoneHighlight: "#ffffff" });
  });
});

describe("compression args", () => {
  test("maps amount and block_size", () => {
    const r = effectUpdatesFromArgs({ effect: "compression", amount: 0.9, block_size: 2 });
    expect(r.ok && r.updates).toEqual({ compressionEnabled: 1, compressionAmount: 0.9, compressionBlockSize: 1 });
    const off = effectUpdatesFromArgs({ effect: "compression", enabled: false });
    expect(off.ok && off.updates).toEqual({ compressionEnabled: 0 });
  });
});

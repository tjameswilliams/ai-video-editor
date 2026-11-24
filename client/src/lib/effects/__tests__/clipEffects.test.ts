import { describe, test, expect } from "bun:test";
import { mergeEffectFields, inheritedEffectGroups, pickEffectFields, EFFECT_FIELD_NAMES } from "../../../../../infographics/clipEffects";

describe("mergeEffectFields", () => {
  test("track effect applies when the clip has it off", () => {
    const out = mergeEffectFields({ vhsEnabled: 1, vhsGrain: 0.9 }, { vhsEnabled: 0, vhsGrain: 0.1 });
    expect(out.vhsEnabled).toBe(1);
    expect(out.vhsGrain).toBe(0.9);
  });

  test("clip settings win when the clip enables the effect", () => {
    const out = mergeEffectFields({ vhsEnabled: 1, vhsGrain: 0.9 }, { vhsEnabled: 1, vhsGrain: 0.1 });
    expect(out.vhsGrain).toBe(0.1);
  });

  test("groups resolve independently", () => {
    const out = mergeEffectFields(
      { crtEnabled: 1, crtTint: 0.2, chromaticAberration: 0.5 },
      { crtEnabled: 1, crtTint: 0.7, chromaticAberration: 0 },
    );
    expect(out.crtTint).toBe(0.7); // clip override
    expect(out.chromaticAberration).toBe(0.5); // from track
  });

  test("chroma key inherits like the others", () => {
    const out = mergeEffectFields({ chromaKeyEnabled: 1, chromaKeyColor: "#0000ff" }, { chromaKeyEnabled: 0, chromaKeyColor: "#00ff00" });
    expect(out.chromaKeyEnabled).toBe(1);
    expect(out.chromaKeyColor).toBe("#0000ff");
  });

  test("no track falls back to the clip", () => {
    const out = mergeEffectFields(null, { crtEnabled: 1, crtIntensity: 0.4 });
    expect(out.crtEnabled).toBe(1);
    expect(out.crtIntensity).toBe(0.4);
    expect(out.vhsEnabled ?? null).toBeNull();
  });
});

describe("inheritedEffectGroups", () => {
  test("lists groups the track supplies and the clip does not", () => {
    expect(inheritedEffectGroups({ vhsEnabled: 1, crtEnabled: 1 }, { crtEnabled: 1 })).toEqual(["vhs"]);
    expect(inheritedEffectGroups(null, {})).toEqual([]);
  });
});

describe("pickEffectFields", () => {
  test("keeps only effect columns", () => {
    const out = pickEffectFields({ vhsEnabled: 1, name: "x", offset: 3 } as never);
    expect(Object.keys(out)).toEqual(["vhsEnabled"]);
    expect(EFFECT_FIELD_NAMES).toContain("crtTint");
  });
});

describe("extended groups", () => {
  test("every group field is unique and value-switch groups report on/off", () => {
    const seen = new Set<string>();
    for (const name of EFFECT_FIELD_NAMES) {
      expect(seen.has(name)).toBe(false);
      seen.add(name);
    }
    expect(inheritedEffectGroups({ letterboxRatio: 2.35, posterizeLevels: 0 }, {})).toEqual(["letterbox"]);
    const merged = mergeEffectFields({ regionEnabled: 1, regionX: 10 }, { regionEnabled: 0, regionX: 90 });
    expect(merged.regionX).toBe(10);
  });
});

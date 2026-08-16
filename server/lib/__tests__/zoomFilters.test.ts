import { describe, test, expect } from "bun:test";
import { buildZoomCropFilter } from "../zoomFilters";
import { evaluateZoomAt, hasAnyVisibleZoom, clampZoomCenter, type ZoomRegion } from "../../../infographics/zoom";

const baseRegion: ZoomRegion = {
  startTime: 1,
  endTime: 3,
  transitionIn: 0.4,
  transitionOut: 0.4,
  targetX: 60,
  targetY: 40,
  scale: 2,
  easing: "easeInOut",
};

describe("evaluateZoomAt", () => {
  test("returns no-zoom outside any region", () => {
    const s = evaluateZoomAt([baseRegion], 0.5);
    expect(s.scale).toBe(1);
  });

  test("hits target scale at end of transition-in", () => {
    const s = evaluateZoomAt([baseRegion], 1.4);
    expect(s.scale).toBeCloseTo(2, 5);
    expect(s.targetXPct).toBe(60);
    expect(s.targetYPct).toBe(40);
  });

  test("holds target scale through middle", () => {
    const s = evaluateZoomAt([baseRegion], 2.0);
    expect(s.scale).toBeCloseTo(2, 5);
  });

  test("interpolates back to 1 during transition-out", () => {
    const s = evaluateZoomAt([baseRegion], 2.8); // halfway through transition-out
    // at midpoint of easeInOut, value is 0.5, so scale = 1 + 1*0.5 = 1.5
    expect(s.scale).toBeGreaterThan(1);
    expect(s.scale).toBeLessThan(2);
  });

  test("transitionIn=0 produces instant snap (no NaN)", () => {
    const r: ZoomRegion = { ...baseRegion, transitionIn: 0 };
    const s = evaluateZoomAt([r], 1.0);
    expect(Number.isFinite(s.scale)).toBe(true);
    expect(s.scale).toBe(2);
  });

  test("multiple non-overlapping regions: returns the right one", () => {
    const r2: ZoomRegion = { ...baseRegion, startTime: 5, endTime: 7, scale: 3, targetX: 30 };
    const s1 = evaluateZoomAt([baseRegion, r2], 2.0);
    expect(s1.scale).toBeCloseTo(2, 5);
    expect(s1.targetXPct).toBe(60);
    const s2 = evaluateZoomAt([baseRegion, r2], 6.0);
    expect(s2.scale).toBeCloseTo(3, 5);
    expect(s2.targetXPct).toBe(30);
    const sBetween = evaluateZoomAt([baseRegion, r2], 4.0);
    expect(sBetween.scale).toBe(1);
  });

  test("returns no-zoom for empty regions", () => {
    expect(evaluateZoomAt([], 1.0).scale).toBe(1);
    expect(evaluateZoomAt(undefined, 1.0).scale).toBe(1);
  });
});

describe("hasAnyVisibleZoom", () => {
  test("false when scale=1 region", () => {
    const r: ZoomRegion = { ...baseRegion, scale: 1 };
    expect(hasAnyVisibleZoom([r])).toBe(false);
  });

  test("true with one scale>1 region", () => {
    expect(hasAnyVisibleZoom([baseRegion])).toBe(true);
  });

  test("false when undefined or empty", () => {
    expect(hasAnyVisibleZoom(undefined)).toBe(false);
    expect(hasAnyVisibleZoom([])).toBe(false);
  });
});

describe("clampZoomCenter (move-to-center semantics)", () => {
  test("scale=1 always returns (50, 50) regardless of target", () => {
    const c = clampZoomCenter(80, 20, 1);
    expect(c.centerX).toBe(50);
    expect(c.centerY).toBe(50);
  });

  test("scale=2 with center target is unchanged", () => {
    const c = clampZoomCenter(50, 50, 2);
    expect(c.centerX).toBe(50);
    expect(c.centerY).toBe(50);
  });

  test("scale=2 clamps near-edge target so window stays inside source", () => {
    // halfWindow = 25%, so center must be in [25, 75]
    const c = clampZoomCenter(80, 20, 2);
    expect(c.centerX).toBe(75);
    expect(c.centerY).toBe(25);
  });

  test("scale=2 with target inside the safe zone is unchanged", () => {
    const c = clampZoomCenter(60, 40, 2);
    expect(c.centerX).toBe(60);
    expect(c.centerY).toBe(40);
  });

  test("evaluateZoomAt populates centerXPct/centerYPct", () => {
    const r: ZoomRegion = { ...baseRegion, targetX: 80, targetY: 20 };
    const s = evaluateZoomAt([r], 2.0); // mid-hold, full scale
    expect(s.centerXPct).toBe(75); // clamped from 80
    expect(s.centerYPct).toBe(25); // clamped from 20
    expect(s.targetXPct).toBe(80); // raw target preserved
  });

  test("during transition-in, target gradually moves toward center", () => {
    const r: ZoomRegion = { ...baseRegion, targetX: 80, targetY: 20 };
    // At t=startTime (scale=1), no zoom: center is (50, 50)
    const s0 = evaluateZoomAt([r], 1.0);
    expect(s0.scale).toBe(1);
    expect(s0.centerXPct).toBe(50);
    expect(s0.centerYPct).toBe(50);
    // At end of transition-in (scale=2), center is clamped target
    const s1 = evaluateZoomAt([r], 1.4);
    expect(s1.scale).toBeCloseTo(2, 4);
    expect(s1.centerXPct).toBe(75);
    expect(s1.centerYPct).toBe(25);
    // At mid-transition the scale is between 1 and 2 - the visible window
    // is wider than at full zoom, so the clamped center sits closer to 50.
    const sMid = evaluateZoomAt([r], 1.2);
    expect(sMid.scale).toBeGreaterThan(1);
    expect(sMid.scale).toBeLessThan(2);
    expect(sMid.centerXPct).toBeLessThan(75);
    expect(sMid.centerXPct).toBeGreaterThan(50);
  });
});

describe("evaluateZoomAt - region back-to-back", () => {
  test("two regions touching at end/start - no drift between", () => {
    const a: ZoomRegion = { ...baseRegion, startTime: 1, endTime: 3 };
    const b: ZoomRegion = { ...baseRegion, startTime: 3, endTime: 5, scale: 3, targetX: 20 };
    const sA = evaluateZoomAt([a, b], 2.0); // mid-A
    const sB = evaluateZoomAt([a, b], 4.0); // mid-B
    expect(sA.scale).toBeCloseTo(2, 5);
    expect(sA.targetXPct).toBe(60);
    expect(sB.scale).toBeCloseTo(3, 5);
    expect(sB.targetXPct).toBe(20);
  });
});

describe("buildZoomCropFilter", () => {
  test("returns null with no regions", () => {
    expect(buildZoomCropFilter([], 1920, 1080)).toBeNull();
    expect(buildZoomCropFilter(undefined, 1920, 1080)).toBeNull();
  });

  test("returns null when only no-op regions", () => {
    const r: ZoomRegion = { ...baseRegion, scale: 1 };
    expect(buildZoomCropFilter([r], 1920, 1080)).toBeNull();
  });

  test("emits crop+scale when at least one region zooms", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080);
    expect(result).not.toBeNull();
    expect(result).toContain("crop=");
    expect(result).toContain("scale=1920:1080");
    expect(result).toContain("flags=lanczos");
  });

  test("crop x/y expressions are clamped to source bounds (max/min)", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080)!;
    // Must use max(0, min(iw-iw/scale, ...)) to keep crop window inside source
    expect(result).toMatch(/x='max\(0,min\(/);
    expect(result).toMatch(/y='max\(0,min\(/);
  });

  test("does not set exact=1 (incompatible with yuv420p chroma alignment)", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080)!;
    expect(result).not.toContain("exact=1");
  });

  test("does not include unsupported `eval=frame` flag (scale-filter option, not crop)", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080)!;
    expect(result).not.toContain("eval=frame");
  });

  test("each crop expression is self-contained (init-time eval doesn't share st/ld state)", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080)!;
    // h, x, y must not reference ld() - at filter init crop evaluates
    // each expression independently and ld() returns 0, breaking it.
    // We accept the inline duplication.
    expect(result).not.toContain("ld(");
  });

  test("scale targets back to provided dimensions", () => {
    const result = buildZoomCropFilter([baseRegion], 1280, 720);
    expect(result).toContain("scale=1280:720");
  });

  test("references t in filter expressions (not T)", () => {
    const result = buildZoomCropFilter([baseRegion], 1920, 1080)!;
    // Should use lowercase t (output time post-setpts)
    expect(result).toMatch(/between\(t,/);
  });

  test("multiple regions chain into nested ifs", () => {
    const r2: ZoomRegion = { ...baseRegion, startTime: 5, endTime: 7, scale: 3 };
    const result = buildZoomCropFilter([baseRegion, r2], 1920, 1080)!;
    // Both region time ranges should appear in expressions
    expect(result).toContain("1.000000");
    expect(result).toContain("3.000000");
    expect(result).toContain("5.000000");
    expect(result).toContain("7.000000");
  });
});

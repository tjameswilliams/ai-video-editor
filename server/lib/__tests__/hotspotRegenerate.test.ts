import { describe, test, expect } from "bun:test";
import { buildDerivedRegions } from "../hotspotRegenerate";

const hs = (overrides: Record<string, unknown> = {}) => ({
  id: "h1",
  clipId: "c1",
  time: 5,
  targetX: 50,
  targetY: 50,
  kind: "click",
  scale: 2.3,
  preRoll: 0.5,
  holdAfter: 1.5,
  transitionIn: 0.3,
  transitionOut: 0.55,
  easing: "easeInOut",
  enabled: 1,
  label: "",
  order: 0,
  createdAt: "",
  updatedAt: "",
  ...overrides,
} as Parameters<typeof buildDerivedRegions>[0][number]);

describe("buildDerivedRegions", () => {
  test("empty hotspot list → no regions", () => {
    expect(buildDerivedRegions([], 30)).toEqual([]);
  });

  test("one click hotspot → one region with click defaults", () => {
    const out = buildDerivedRegions([hs({ time: 5 })], 30);
    expect(out).toHaveLength(1);
    expect(out[0].startTime).toBeCloseTo(5 - 0.5, 5);
    expect(out[0].endTime).toBeCloseTo(5 + 1.5, 5);
    expect(out[0].scale).toBe(2.3);
    expect(out[0].sourceIds).toEqual(["h1"]);
  });

  test("disabled hotspot is ignored", () => {
    const out = buildDerivedRegions([hs({ enabled: 0 })], 30);
    expect(out).toEqual([]);
  });

  test("two close click hotspots merge into one region", () => {
    const out = buildDerivedRegions([
      hs({ id: "h1", time: 5, targetX: 30, targetY: 30 }),
      hs({ id: "h2", time: 7, targetX: 70, targetY: 70 }),
    ], 30);
    expect(out).toHaveLength(1);
    expect(out[0].sourceIds.sort()).toEqual(["h1", "h2"]);
    // Weighted average of targets (both weight 1)
    expect(out[0].centerX).toBe(50);
    expect(out[0].centerY).toBe(50);
  });

  test("two distant click hotspots stay separate", () => {
    const out = buildDerivedRegions([
      hs({ id: "h1", time: 3 }),
      hs({ id: "h2", time: 15 }),
    ], 30);
    expect(out).toHaveLength(2);
  });

  test("merging click + scroll: broader (smaller) scale wins", () => {
    const out = buildDerivedRegions([
      hs({ id: "h1", time: 5, kind: "click", scale: 2.3, holdAfter: 1.5 }),
      hs({ id: "h2", time: 7, kind: "scroll", scale: 1.4, holdAfter: 1.5 }),
    ], 30);
    expect(out).toHaveLength(1);
    expect(out[0].scale).toBe(1.4);
  });

  test("hotspot near clip end is clamped (no overflow past effectiveDur)", () => {
    const out = buildDerivedRegions([hs({ time: 9.7 })], 10);
    expect(out[0]?.endTime ?? 0).toBeLessThanOrEqual(10);
  });

  test("hotspot too close to end produces sub-2s region → dropped", () => {
    const out = buildDerivedRegions([hs({ time: 9.9 })], 10);
    expect(out).toEqual([]); // 9.9 - 0.5 = 9.4 → 10.0; 0.6s window dropped by min-duration filter
  });

  test("user-edited transitions and target carry through", () => {
    const out = buildDerivedRegions([
      hs({ time: 5, targetX: 75, targetY: 25, scale: 1.6, transitionIn: 0.6, transitionOut: 0.9 }),
    ], 30);
    expect(out[0].centerX).toBe(75);
    expect(out[0].centerY).toBe(25);
    expect(out[0].scale).toBe(1.6);
    expect(out[0].transitionIn).toBe(0.6);
    expect(out[0].transitionOut).toBe(0.9);
  });

  test("disabled hotspot in middle is skipped, others still merge correctly", () => {
    const out = buildDerivedRegions([
      hs({ id: "h1", time: 3, enabled: 1 }),
      hs({ id: "h2", time: 5, enabled: 0 }),
      hs({ id: "h3", time: 7, enabled: 1 }),
    ], 30);
    // h1 and h3 should merge (gap of 4s without h2 → padded gap small enough)
    expect(out).toHaveLength(1);
    expect(out[0].sourceIds.sort()).toEqual(["h1", "h3"]);
  });
});

import { describe, test, expect } from "bun:test";
import { shapeRegionsToSuggestions, type RawZoomRegion } from "../zoomShaping";

const region = (overrides: Partial<RawZoomRegion> = {}): RawZoomRegion => ({
  startTime: 1,
  endTime: 4,
  rawStart: 1.5,
  centerX: 50,
  centerY: 50,
  scale: 2.0,
  transitionIn: 0.3,
  transitionOut: 0.55,
  easing: "easeInOut",
  weight: 1,
  sourceIds: ["a"],
  ...overrides,
});

describe("shapeRegionsToSuggestions", () => {
  test("empty input → empty output", () => {
    expect(shapeRegionsToSuggestions([])).toEqual([]);
  });

  test("single qualifying region passes through clamped and unchanged", () => {
    const out = shapeRegionsToSuggestions([region({ startTime: 1, endTime: 4 })]);
    expect(out).toHaveLength(1);
    expect(out[0].startTime).toBe(1);
    expect(out[0].endTime).toBe(4);
    expect(out[0].sourceIds).toEqual(["a"]);
  });

  test("nearby regions merge and accumulate sourceIds", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3, sourceIds: ["a"] }),
      region({ startTime: 4, endTime: 6, sourceIds: ["b"] }), // gap = 1, < MERGE_GAP (2.5)
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].sourceIds.sort()).toEqual(["a", "b"]);
    expect(out[0].startTime).toBe(1);
    expect(out[0].endTime).toBe(6);
  });

  test("distant regions stay separate", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3, sourceIds: ["a"] }),
      region({ startTime: 7, endTime: 9, sourceIds: ["b"] }), // gap = 4 > MERGE_GAP
    ]);
    expect(out).toHaveLength(2);
  });

  test("merging takes the BROADER scale (smaller value covers more)", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3, scale: 2.5, sourceIds: ["a"] }),
      region({ startTime: 4, endTime: 6, scale: 1.4, sourceIds: ["b"] }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].scale).toBe(1.4);
  });

  test("merging uses weighted-average centroid", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3, centerX: 30, centerY: 30, weight: 2, sourceIds: ["a"] }),
      region({ startTime: 4, endTime: 6, centerX: 70, centerY: 70, weight: 2, sourceIds: ["b"] }),
    ]);
    expect(out[0].centerX).toBe(50);
    expect(out[0].centerY).toBe(50);
  });

  test("merging uses LONGER transitions (the slower side wins)", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3, transitionIn: 0.3, transitionOut: 0.4 }),
      region({ startTime: 4, endTime: 6, transitionIn: 0.5, transitionOut: 0.7 }),
    ]);
    expect(out[0].transitionIn).toBe(0.5);
    expect(out[0].transitionOut).toBe(0.7);
  });

  test("sub-2s regions are dropped", () => {
    const out = shapeRegionsToSuggestions([region({ startTime: 5, endTime: 6 })]);
    expect(out).toHaveLength(0);
  });

  test("cooldown enforced between unmerged regions (≥1s gap)", () => {
    const out = shapeRegionsToSuggestions([
      region({ startTime: 1, endTime: 3.5, rawStart: 2, sourceIds: ["a"] }),
      region({ startTime: 6.2, endTime: 9, rawStart: 6.5, sourceIds: ["b"] }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[1].startTime - out[0].endTime).toBeGreaterThanOrEqual(1);
  });

  test("centroid clamped to [0, 100]", () => {
    const out = shapeRegionsToSuggestions([region({ centerX: -10, centerY: 120 })]);
    expect(out[0].centerX).toBeGreaterThanOrEqual(0);
    expect(out[0].centerY).toBeLessThanOrEqual(100);
  });
});

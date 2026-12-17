import { describe, test, expect } from "bun:test";
import {
  getActiveOverlays,
  interpolateKeyframes,
  computeOverlayBoxStyle,
} from "../overlayRenderer";
import type { Overlay, Keyframe } from "../../types";

function makeOverlay(over: Partial<Overlay>): Overlay {
  return {
    id: "o1",
    trackId: "t1",
    type: "text",
    name: "",
    startTime: 0,
    endTime: 5,
    x: 50, y: 50, width: 50, height: 10,
    rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
    properties: {},
    enterAnimation: "none", exitAnimation: "none",
    enterDuration: 0, exitDuration: 0,
    keyframes: [], order: 0,
    createdAt: "", updatedAt: "",
    ...over,
  };
}

describe("getActiveOverlays", () => {
  const a = makeOverlay({ id: "a", startTime: 0, endTime: 5 });
  const b = makeOverlay({ id: "b", startTime: 4, endTime: 10 });
  const c = makeOverlay({ id: "c", startTime: 10, endTime: 15 });

  test("returns overlays whose interval contains currentTime", () => {
    expect(getActiveOverlays([a, b, c], 4.5).map((o) => o.id)).toEqual(["a", "b"]);
  });

  test("endTime is exclusive, startTime is inclusive", () => {
    expect(getActiveOverlays([a], 0).map((o) => o.id)).toEqual(["a"]);
    expect(getActiveOverlays([a], 5)).toEqual([]);
  });

  test("returns empty when no overlay active", () => {
    expect(getActiveOverlays([a, b], 20)).toEqual([]);
  });
});

describe("interpolateKeyframes", () => {
  test("returns {} when no keyframes", () => {
    expect(interpolateKeyframes([], 1, {})).toEqual({});
  });

  test("linear interpolation between two numeric keyframes", () => {
    const kfs: Keyframe[] = [
      { time: 0, properties: { x: 0 } },
      { time: 10, properties: { x: 100 } },
    ];
    expect(interpolateKeyframes(kfs, 5, {})).toEqual({ x: 50 });
  });

  test("clamps to last keyframe when past the end", () => {
    const kfs: Keyframe[] = [
      { time: 0, properties: { x: 0 } },
      { time: 10, properties: { x: 100 } },
    ];
    expect(interpolateKeyframes(kfs, 20, {})).toEqual({ x: 100 });
  });

  test("uses first keyframe when before the start", () => {
    const kfs: Keyframe[] = [
      { time: 5, properties: { x: 50 } },
      { time: 10, properties: { x: 100 } },
    ];
    expect(interpolateKeyframes(kfs, 0, {})).toEqual({ x: 50 });
  });

  test("non-numeric values are not interpolated - uses 'before'", () => {
    const kfs: Keyframe[] = [
      { time: 0, properties: { color: "red" } },
      { time: 10, properties: { color: "blue" } },
    ];
    expect(interpolateKeyframes(kfs, 5, {})).toEqual({ color: "red" });
  });

  test("easeIn from after-keyframe is applied", () => {
    const kfs: Keyframe[] = [
      { time: 0, properties: { x: 0 } },
      { time: 10, properties: { x: 100 }, easing: "easeIn" },
    ];
    // easeIn(0.5) = 0.25 → 0 + (100 - 0) * 0.25 = 25
    expect(interpolateKeyframes(kfs, 5, {})).toEqual({ x: 25 });
  });

  test("sorts keyframes by time", () => {
    const kfs: Keyframe[] = [
      { time: 10, properties: { x: 100 } },
      { time: 0, properties: { x: 0 } },
    ];
    expect(interpolateKeyframes(kfs, 5, {})).toEqual({ x: 50 });
  });

  test("interpolates multiple props independently", () => {
    const kfs: Keyframe[] = [
      { time: 0, properties: { x: 0, y: 100 } },
      { time: 10, properties: { x: 100, y: 0 } },
    ];
    expect(interpolateKeyframes(kfs, 5, {})).toEqual({ x: 50, y: 50 });
  });
});

describe("computeOverlayBoxStyle", () => {
  test("converts percent position into pixel left/top with default center anchor", () => {
    const overlay = makeOverlay({
      x: 50, y: 50, width: 20, height: 10,
      anchorX: 0.5, anchorY: 0.5,
    });
    const style = computeOverlayBoxStyle(overlay, 1, 1000, 500);
    // pxX=500 pxW=200 → left = 500 - 100 = 400
    expect(style.left).toBe(400);
    // pxY=250 pxH=50 → top = 250 - 25 = 225
    expect(style.top).toBe(225);
    expect(style.width).toBe(200);
    expect(style.height).toBe(50);
  });

  test("respects top-left anchor (0,0)", () => {
    const overlay = makeOverlay({
      x: 10, y: 20, width: 50, height: 50, anchorX: 0, anchorY: 0,
    });
    const style = computeOverlayBoxStyle(overlay, 1, 1000, 1000);
    expect(style.left).toBe(100);
    expect(style.top).toBe(200);
  });

  test("applies enter fade - opacity ramps 0 → full over enterDuration", () => {
    const overlay = makeOverlay({
      enterAnimation: "fade", enterDuration: 1, opacity: 1,
      startTime: 0, endTime: 10,
    });
    const half = computeOverlayBoxStyle(overlay, 0.5, 100, 100);
    expect(half.opacity).toBeCloseTo(0.5, 5);
    const after = computeOverlayBoxStyle(overlay, 2, 100, 100);
    expect(after.opacity).toBe(1);
  });

  test("applies exit fade in the final exitDuration", () => {
    const overlay = makeOverlay({
      exitAnimation: "fade", exitDuration: 1, opacity: 1,
      startTime: 0, endTime: 10,
    });
    const halfWayThroughExit = computeOverlayBoxStyle(overlay, 9.5, 100, 100);
    expect(halfWayThroughExit.opacity).toBeCloseTo(0.5, 5);
  });

  test("rotation produces rotate(...) in transform", () => {
    const overlay = makeOverlay({ rotation: 45 });
    const style = computeOverlayBoxStyle(overlay, 1, 100, 100);
    expect(style.transform).toContain("rotate(45deg)");
  });

  test("scaleIn enter animation produces scale() transform", () => {
    const overlay = makeOverlay({
      enterAnimation: "scaleIn", enterDuration: 1,
      startTime: 0, endTime: 10,
    });
    const style = computeOverlayBoxStyle(overlay, 0.5, 100, 100);
    expect(style.transform).toMatch(/scale\(/);
  });

  test("keyframes override base position", () => {
    const overlay = makeOverlay({
      x: 0, y: 0, width: 100, height: 100, anchorX: 0, anchorY: 0,
      startTime: 0, endTime: 10,
      keyframes: [
        { time: 0, properties: { x: 0 } },
        { time: 10, properties: { x: 100 } },
      ],
    });
    // relativeTime=5 → x=50% of 1000px = 500
    const style = computeOverlayBoxStyle(overlay, 5, 1000, 1000);
    expect(style.left).toBe(500);
  });

  test("parses stringified properties + keyframes from DB", () => {
    const overlay = makeOverlay({
      properties: JSON.stringify({ text: "hi" }),
      keyframes: JSON.stringify([
        { time: 0, properties: { x: 0 } },
        { time: 10, properties: { x: 100 } },
      ]),
      x: 0, y: 0, width: 100, height: 100, anchorX: 0, anchorY: 0,
      startTime: 0, endTime: 10,
    });
    const style = computeOverlayBoxStyle(overlay, 5, 1000, 1000);
    expect(style.left).toBe(500);
  });

  test("position is absolute and pointerEvents is none", () => {
    const overlay = makeOverlay({});
    const style = computeOverlayBoxStyle(overlay, 1, 100, 100);
    expect(style.position).toBe("absolute");
    expect(style.pointerEvents).toBe("none");
  });
});

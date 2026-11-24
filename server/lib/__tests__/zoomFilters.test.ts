import { describe, test, expect } from "bun:test";
import { buildZoomFilter } from "../zoomFilters";
import {
  evaluateZoomAt,
  hasAnyVisibleZoom,
  clampZoomCenter,
  buildZoomPath,
  zoomRowsToRegions,
  sourceToOutputTime,
  outputToSourceTime,
  displayToSourcePoint,
  type ZoomRegion,
  type ZoomTrack,
} from "../../../infographics/zoom";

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

/**
 * Evaluate the lookup expression the filter emits for one corner, for a given
 * frame index. Mirrors the tiny subset of FFmpeg's expression language used:
 * nested if(lt(in,N),A,B) with numeric leaves.
 */
function evalLookup(expr: string, frame: number): number {
  let pos = 0;
  const parse = (): number => {
    if (expr.startsWith("if(lt(in,", pos)) {
      pos += "if(lt(in,".length;
      const close = expr.indexOf(")", pos);
      const threshold = Number(expr.slice(pos, close));
      pos = close + 2; // skip "),"
      const a = parse();
      pos += 1; // ","
      const b = parse();
      pos += 1; // ")"
      return frame < threshold ? a : b;
    }
    const m = /^-?[\d.]+/.exec(expr.slice(pos))!;
    pos += m[0].length;
    return Number(m[0]);
  };
  return parse();
}

/** Pull the four window edges (fractions of the frame) out of the filter for a frame. */
function windowForFrame(filter: string, frame: number): { l: number; r: number; t: number; b: number } | null {
  for (const part of filter.split(",perspective=").slice(1)) {
    const en = /enable='between\(n,(\d+),(\d+)\)'/.exec(part)!;
    if (frame < Number(en[1]) || frame > Number(en[2])) continue;
    const grab = (key: string, axis: string) =>
      evalLookup(new RegExp(`${key}='${axis}\\*\\((.*?)\\)'`).exec(part)![1], frame);
    return { l: grab("x0", "W"), r: grab("x1", "W"), t: grab("y0", "H"), b: grab("y2", "H") };
  }
  return null;
}

describe("buildZoomFilter", () => {
  test("returns null with no regions", () => {
    expect(buildZoomFilter([], 30, 10)).toBeNull();
    expect(buildZoomFilter(undefined, 30, 10)).toBeNull();
  });

  test("returns null when only no-op regions", () => {
    expect(buildZoomFilter([{ ...baseRegion, scale: 1 }], 30, 10)).toBeNull();
  });

  test("emits a per-frame perspective filter limited to the region's frames", () => {
    const f = buildZoomFilter([baseRegion], 30, 10)!;
    expect(f.startsWith(",perspective=")).toBe(true);
    expect(f).toContain("eval=frame");
    expect(f).toContain("sense=source");
    expect(f).toContain("enable='between(n,30,90)'");
  });

  test("does not use crop (its w/h are evaluated once, so an animated zoom never zooms)", () => {
    expect(buildZoomFilter([baseRegion], 30, 10)).not.toContain("crop=");
  });

  test("the window at each frame matches the shared evaluator", () => {
    const f = buildZoomFilter([baseRegion], 30, 10)!;
    for (const frame of [30, 36, 45, 60, 80, 88]) {
      const z = evaluateZoomAt([baseRegion], frame / 30);
      const w = windowForFrame(f, frame)!;
      expect(w.r - w.l).toBeCloseTo(1 / z.scale, 4);
      expect(w.b - w.t).toBeCloseTo(1 / z.scale, 4);
      expect((w.l + w.r) / 2).toBeCloseTo(z.centerXPct / 100, 4);
      expect((w.t + w.b) / 2).toBeCloseTo(z.centerYPct / 100, 4);
    }
  });

  test("held zoom collapses to a constant, so a long hold stays short", () => {
    const long = buildZoomFilter([{ ...baseRegion, endTime: 31 }], 30, 40)!;
    const hold = windowForFrame(long, 300)!;
    expect(hold.r - hold.l).toBeCloseTo(0.5, 5);
    expect(long.length).toBeLessThan(12_000);
  });

  test("long regions are split into chunks with contiguous frame ranges", () => {
    const f = buildZoomFilter([{ ...baseRegion, startTime: 0, endTime: 20 }], 30, 20)!;
    const ranges = [...f.matchAll(/between\(n,(\d+),(\d+)\)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    expect(ranges.length).toBeGreaterThan(1);
    for (let i = 1; i < ranges.length; i++) expect(ranges[i][0]).toBe(ranges[i - 1][1] + 1);
    expect(ranges[ranges.length - 1][1]).toBe(599); // last frame of a 20s clip at 30fps
  });

  test("tracked region: the window follows the path frame by frame", () => {
    const path = Array.from({ length: 61 }, (_, i) => ({ t: 1 + i / 30, x: 30 + i * 0.5, y: 50 }));
    const region: ZoomRegion = { ...baseRegion, transitionIn: 0, transitionOut: 0, path };
    const f = buildZoomFilter([region], 30, 10)!;
    const a = windowForFrame(f, 40)!;
    const b = windowForFrame(f, 70)!;
    expect((a.l + a.r) / 2).toBeCloseTo((30 + 10 * 0.5) / 100, 4);
    expect((b.l + b.r) / 2).toBeCloseTo((30 + 40 * 0.5) / 100, 4);
  });
});

describe("tracked zoom path", () => {
  const timing = { trimStart: 2, trimEnd: 6 };
  const track: ZoomTrack = {
    v: 1,
    points: Array.from({ length: 61 }, (_, i) => [2 + i / 30, 20 + i, 40, 20 - i * 0.2, 10] as [number, number, number, number, number]),
  };

  test("maps source time to clip-output time (trim offset removed)", () => {
    const path = buildZoomPath(track, timing, { smoothing: 0, maxScale: 3 });
    expect(path[0].t).toBeCloseTo(0, 5);
    expect(path[30].t).toBeCloseTo(1, 5);
    expect(path[30].x).toBeCloseTo(50, 5);
  });

  test("drops samples outside the trimmed span", () => {
    const path = buildZoomPath(track, { trimStart: 3, trimEnd: 6 }, { smoothing: 0, maxScale: 3 });
    expect(path.length).toBe(31);
    expect(path[0].x).toBeCloseTo(50, 5);
  });

  test("speed halves output time", () => {
    const path = buildZoomPath(track, { ...timing, speed: 2 }, { smoothing: 0, maxScale: 3 });
    expect(path[30].t).toBeCloseTo(0.5, 5);
  });

  test("reverse flips the order in output time", () => {
    const path = buildZoomPath(track, { ...timing, reverse: true }, { smoothing: 0, maxScale: 3 });
    // Source t=2 is the first source frame, which plays last-but-rawDur in reverse.
    expect(path[path.length - 1].t).toBeCloseTo(4, 5);
    expect(path[path.length - 1].x).toBeCloseTo(20, 5);
  });

  test("flip and rotation move the point with the picture", () => {
    const one: ZoomTrack = { v: 1, points: [[2, 20, 40, 10, 5], [2.5, 20, 40, 10, 5]] };
    expect(buildZoomPath(one, { ...timing, flipH: true }, { smoothing: 0, maxScale: 3 })[0].x).toBeCloseTo(80, 5);
    const rot = buildZoomPath(one, { ...timing, rotation: 90 }, { smoothing: 0, maxScale: 3 })[0];
    expect(rot.x).toBeCloseTo(60, 5);
    expect(rot.y).toBeCloseTo(20, 5);
  });

  test("displayToSourcePoint undoes the orientation", () => {
    for (const t of [{ flipH: true }, { flipV: true, rotation: 90 }, { rotation: 270 }, { flipH: true, rotation: 180 }]) {
      const one: ZoomTrack = { v: 1, points: [[2, 23, 61, 10, 5], [2.5, 23, 61, 10, 5]] };
      const shown = buildZoomPath(one, { ...timing, ...t }, { smoothing: 0, maxScale: 3 })[0];
      const back = displayToSourcePoint(shown.x, shown.y, t);
      expect(back.x).toBeCloseTo(23, 5);
      expect(back.y).toBeCloseTo(61, 5);
    }
  });

  test("smoothing keeps steady linear motion exact, including at the ends", () => {
    const path = buildZoomPath(track, timing, { smoothing: 0.2, maxScale: 3 });
    expect(path[0].x).toBeCloseTo(20, 3);
    expect(path[30].x).toBeCloseTo(50, 3);
    expect(path[60].x).toBeCloseTo(80, 3);
  });

  test("smoothing removes jitter", () => {
    const noisy: ZoomTrack = {
      v: 1,
      points: track.points.map(([t, x, y, w, h], i) => [t, x + (i % 2 ? 3 : -3), y, w, h] as [number, number, number, number, number]),
    };
    const path = buildZoomPath(noisy, timing, { smoothing: 0.15, maxScale: 3 });
    expect(Math.abs(path[30].x - 50)).toBeLessThan(0.5);
  });

  test("auto-size picks the zoom that keeps the object at the fill size, capped", () => {
    const path = buildZoomPath(track, timing, { smoothing: 0, fill: 40, maxScale: 3 });
    expect(path[0].scale!).toBeGreaterThan(1.9); // object is ~20% wide, 40/20 = 2
    expect(path[0].scale!).toBeLessThan(2.3);
    expect(path[60].scale!).toBe(3);             // object shrank to 8%, 40/8 = 5, capped at 3
    expect(buildZoomPath(track, timing, { smoothing: 0, maxScale: 3 })[0].scale).toBeUndefined();
  });

  test("speed ramps: output/source time mapping round-trips", () => {
    for (const src of [0, 0.3, 1.2, 2.5, 3.8, 4]) {
      const out = sourceToOutputTime(src, 4, 2, 1, 1);
      expect(outputToSourceTime(out, 4, 2, 1, 1)).toBeCloseTo(src, 4);
    }
    // No ramps: plain division by speed.
    expect(sourceToOutputTime(3, 4, 2, 0, 0)).toBeCloseTo(1.5, 6);
  });

  test("evaluateZoomAt follows the path and holds its last point afterwards", () => {
    const [region] = zoomRowsToRegions(
      [{ startTime: 0, endTime: 3, transitionIn: 0, transitionOut: 0, scale: 4, trackPath: JSON.stringify(track), trackSmoothing: 0 }],
      timing,
    );
    expect(evaluateZoomAt([region], 1).targetXPct).toBeCloseTo(50, 4);
    expect(evaluateZoomAt([region], 2.9).targetXPct).toBeCloseTo(80, 4);
  });

  test("a row without a track yields a plain fixed-target region", () => {
    const [region] = zoomRowsToRegions([{ startTime: 0, endTime: 3, targetX: 30, targetY: 70, scale: 2 }], timing);
    expect(region.path).toBeUndefined();
    expect(evaluateZoomAt([region], 1.5).targetXPct).toBe(30);
  });
});

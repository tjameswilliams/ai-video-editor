import { describe, test, expect } from "bun:test";
import { computeEffectiveDuration, computeRenderedTimelineOffset } from "../video";
import { buildTransitionPipeline } from "../transitionFilters";

describe("computeEffectiveDuration", () => {
  test("speed=1 returns rawDur unchanged", () => {
    expect(computeEffectiveDuration(10, 1, 0, 0)).toBe(10);
  });

  test("speed=2 with no ramps returns rawDur/2", () => {
    expect(computeEffectiveDuration(10, 2, 0, 0)).toBeCloseTo(5, 5);
  });

  test("speed=0.5 with no ramps returns rawDur*2", () => {
    expect(computeEffectiveDuration(10, 0.5, 0, 0)).toBeCloseTo(20, 5);
  });

  test("speed=3 with no ramps", () => {
    expect(computeEffectiveDuration(9, 3, 0, 0)).toBeCloseTo(3, 5);
  });

  test("with rampIn only", () => {
    const result = computeEffectiveDuration(10, 2, 3, 0);
    // rampIn segment (3s raw) ramps from 1x to 2x, middle (7s raw) at 2x
    // Result should be between rawDur/2 and rawDur (ramp slows part down)
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("with rampOut only", () => {
    const result = computeEffectiveDuration(10, 2, 0, 3);
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("with both ramps", () => {
    const result = computeEffectiveDuration(10, 2, 2, 2);
    expect(result).toBeGreaterThan(5);
    expect(result).toBeLessThan(10);
  });

  test("clamps ramps when they exceed rawDur", () => {
    const result = computeEffectiveDuration(4, 2, 5, 5);
    // ramps get scaled down to total 4s
    expect(result).toBeGreaterThan(0);
    expect(result).toBeLessThan(4);
  });

  test("speed < 1 with ramps", () => {
    const result = computeEffectiveDuration(10, 0.5, 2, 2);
    // Slowing down should increase duration
    expect(result).toBeGreaterThan(10);
  });
});

describe("computeRenderedTimelineOffset", () => {
  test("no transitions returns timelineOffset unchanged", () => {
    const result = computeRenderedTimelineOffset(20, {
      videoTransitions: [],
      videoClipOffsets: [0, 10, 20],
      videoEffectiveDurs: [10, 10, 10],
    });
    expect(result).toBe(20);
  });

  test("single xfade pulls offset forward by overlap", () => {
    // Two clips of 10s, joined by a 1s xfade - second clip visually starts at 9s, not 10s.
    // Audio at offset 10 (the user's authored position) should adjust to 9.
    const result = computeRenderedTimelineOffset(10, {
      videoTransitions: [{ clipAIndex: 0, clipBIndex: 1, type: "fade", duration: 1 }],
      videoClipOffsets: [0, 10],
      videoEffectiveDurs: [10, 10],
    });
    expect(result).toBeCloseTo(9, 5);
  });

  test("long timeline with many xfades drifts by cumulative overlap", () => {
    // Regression: 24 clips with 23 xfades totaling ~26.5s of overlap (mirrors a
    // real bug report). Audio for the final clip authored at the back-to-back
    // start of clip 23 must land at output time ~311s (the visible start of the
    // last scene), not 337s.
    const durs = [14.709, 16.042, 9.709, 12.375, 6.042, 7.375, 12.375, 12.375, 18.709,
      14.709, 3.375, 14.709, 16.042, 18.709, 14.709, 12.375, 9.709, 18.709, 24.709,
      22.375, 24.709, 18.709, 14.709, 24.709];
    // Back-to-back offsets - clips on the timeline are not staggered, so each
    // clip starts exactly where the previous one ended.
    const offsets = durs.reduce<number[]>((acc, d, i) => {
      acc.push(i === 0 ? 0 : acc[i - 1] + durs[i - 1]);
      return acc;
    }, []);
    const xfadeDurs = [1.5, 1.5, 1.0, 1.0, 1.0, 1.5, 1.0, 1.0, 1.5, 1.0, 1.0, 1.0, 1.5,
      1.0, 1.0, 1.0, 2.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0];
    const transitions = xfadeDurs.map((d, i) => ({
      clipAIndex: i, clipBIndex: i + 1, type: "fade", duration: d,
    }));

    // First scene change: audio at clip 1's start should pull forward by the 1.5s xfade.
    expect(computeRenderedTimelineOffset(offsets[1], {
      videoTransitions: transitions, videoClipOffsets: offsets, videoEffectiveDurs: durs,
    })).toBeCloseTo(offsets[1] - 1.5, 5);

    // Second scene change: cumulative 1.5 + 1.5 = 3.0s of overlap.
    expect(computeRenderedTimelineOffset(offsets[2], {
      videoTransitions: transitions, videoClipOffsets: offsets, videoEffectiveDurs: durs,
    })).toBeCloseTo(offsets[2] - 3.0, 5);

    // Last scene change: every prior xfade compresses the timeline.
    // Without this adjustment, audio is ~26.5s late by the finale.
    const totalOverlap = xfadeDurs.reduce((s, d) => s + d, 0);
    const lastAdjusted = computeRenderedTimelineOffset(offsets[23], {
      videoTransitions: transitions, videoClipOffsets: offsets, videoEffectiveDurs: durs,
    });
    expect(lastAdjusted).toBeCloseTo(offsets[23] - totalOverlap, 5);
  });

  test("staggered clips: user-applied overlap is not double-compensated", () => {
    // User drags clip B leftward by 1s so it visually overlaps clip A - the UI
    // timeline is already compressed by the transition amount. The export's
    // xfade produces the same output length, so audio authored against the UI
    // should play at its raw timeline offset (no adjustment).
    expect(computeRenderedTimelineOffset(9, {
      videoTransitions: [{ clipAIndex: 0, clipBIndex: 1, type: "fade", duration: 1 }],
      videoClipOffsets: [0, 4],
      videoEffectiveDurs: [5, 5],
    })).toBeCloseTo(9, 5);
  });

  test("partial stagger: only the un-staggered portion of the xfade shifts audio", () => {
    // User dragged clip B 0.4s leftward; xfade is 1s. The UI is 0.4s shorter
    // than back-to-back; the xfade compresses the remaining 0.6s. Audio at
    // clip B's end (offset 9.6 in UI) must land at output time 9.0.
    expect(computeRenderedTimelineOffset(9.6, {
      videoTransitions: [{ clipAIndex: 0, clipBIndex: 1, type: "fade", duration: 1 }],
      videoClipOffsets: [0, 4.6],
      videoEffectiveDurs: [5, 5],
    })).toBeCloseTo(9.0, 5);
  });

  test("rendered end of last clip equals the composited (xfade-compressed) length", () => {
    // The black base canvas is sized from the rendered timeline; the video track
    // is built by buildTransitionPipeline. If the two disagree, the canvas
    // overshoots the video and the export ends with a black, audio-only tail
    // (the original bug). This locks the single-source-of-truth invariant:
    //   toRendered(lastOffset) + lastClipDur === pipeline.totalDuration
    const durs = [47.872, 1.553, 72.562, 5.2, 36.466, 79.408];
    const offsets = durs.reduce<number[]>((acc, d, i) => {
      acc.push(i === 0 ? 0 : acc[i - 1] + durs[i - 1]);
      return acc;
    }, []);
    const transitions = durs.slice(1).map((_d, i) => ({
      clipAIndex: i, clipBIndex: i + 1, type: "fade", duration: 0.25,
    }));

    const pipeline = buildTransitionPipeline(
      durs.map((d, i) => ({ label: `v${i}`, effectiveDuration: d })),
      transitions,
    );

    const lastIdx = durs.length - 1;
    const renderedEnd = computeRenderedTimelineOffset(offsets[lastIdx], {
      videoTransitions: transitions,
      videoClipOffsets: offsets,
      videoEffectiveDurs: durs,
    }) + durs[lastIdx];

    expect(renderedEnd).toBeCloseTo(pipeline.totalDuration, 5);
    // And it must be SHORTER than the naive raw sum by the total overlap (5×0.25).
    const rawEnd = offsets[lastIdx] + durs[lastIdx];
    expect(rawEnd - renderedEnd).toBeCloseTo(0.25 * transitions.length, 5);
  });

  test("returns timelineOffset when computation would yield NaN", () => {
    // Defensive: if videoEffectiveDurs is shorter than videoClipOffsets, never
    // return NaN - that would silently disable the silence prefix and overlay
    // every audio clip at t=0.
    const result = computeRenderedTimelineOffset(20, {
      videoTransitions: [{ clipAIndex: 1, clipBIndex: 2, type: "fade", duration: 0.5 }],
      videoClipOffsets: [0, 10, 20],
      videoEffectiveDurs: [10], // intentionally truncated
    });
    expect(Number.isFinite(result)).toBe(true);
    expect(result).toBe(20);
  });
});

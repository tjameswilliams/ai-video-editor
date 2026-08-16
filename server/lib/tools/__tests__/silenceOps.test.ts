import { describe, test, expect, beforeAll, afterEach, spyOn, type Mock } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip,
  db, schema, eq,
} from "../../../__tests__/testHelper";
import { silenceOpsTools, computeCuts, buildSegments } from "../silenceOps";
import { parseSilenceDetectOutput, type SilenceInterval } from "../../video";

// ----------------------------------------------------------------------------
// Pure logic
// ----------------------------------------------------------------------------

describe("parseSilenceDetectOutput", () => {
  test("parses paired silence_start / silence_end with duration", () => {
    const stderr = [
      "[silencedetect @ 0x1] silence_start: 2.013",
      "[silencedetect @ 0x1] silence_end: 3.512 | silence_duration: 1.499",
      "[silencedetect @ 0x1] silence_start: 7.0",
      "[silencedetect @ 0x1] silence_end: 8.25 | silence_duration: 1.25",
    ].join("\n");
    const out = parseSilenceDetectOutput(stderr);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ start: 2.013, end: 3.512, duration: 1.499 });
    expect(out[1].start).toBe(7);
    expect(out[1].end).toBe(8.25);
  });

  test("clamps a negative silence_start to 0", () => {
    const stderr = [
      "silence_start: -0.012",
      "silence_end: 1.2 | silence_duration: 1.212",
    ].join("\n");
    const out = parseSilenceDetectOutput(stderr);
    expect(out[0].start).toBe(0);
  });

  test("returns empty array when nothing matches", () => {
    expect(parseSilenceDetectOutput("frame=1 fps=0\nLsize=...")).toEqual([]);
  });
});

describe("computeCuts", () => {
  const sil = (start: number, end: number): SilenceInterval => ({ start, end, duration: end - start });

  test("pads boundaries inward so cuts sit inside the silence", () => {
    const cuts = computeCuts([sil(2, 4)], 0, 10, 0.1);
    expect(cuts).toEqual([{ start: 2.1, end: 3.9 }]);
  });

  test("drops regions shorter than the cuttable minimum after padding", () => {
    // 0.6s silence, padded 0.3 each side => 0s left → dropped
    expect(computeCuts([sil(2, 2.6)], 0, 10, 0.3)).toEqual([]);
  });

  test("ignores silence outside the clip's trimmed region", () => {
    expect(computeCuts([sil(0, 1)], 5, 10, 0.1)).toEqual([]);
  });

  test("clamps a cut that overruns the clip bounds", () => {
    const cuts = computeCuts([sil(8, 100)], 0, 10, 0.1);
    expect(cuts[0].start).toBeCloseTo(8.1, 5);
    expect(cuts[0].end).toBe(10); // clamped to trimEnd, no padding past the edge
  });
});

describe("buildSegments", () => {
  test("alternates speech and silence with speech on both ends", () => {
    const segs = buildSegments([{ start: 2, end: 4 }], 0, 10);
    expect(segs).toEqual([
      { start: 0, end: 2, kind: "speech" },
      { start: 2, end: 4, kind: "silence" },
      { start: 4, end: 10, kind: "speech" },
    ]);
  });

  test("handles a clip that begins with silence", () => {
    const segs = buildSegments([{ start: 0, end: 3 }], 0, 10);
    expect(segs[0]).toEqual({ start: 0, end: 3, kind: "silence" });
    expect(segs[1]).toEqual({ start: 3, end: 10, kind: "speech" });
  });
});

// ----------------------------------------------------------------------------
// remove_silence - DB restructuring (silence detection is monkeypatched so the
// test is deterministic and doesn't depend on a real media file / ffmpeg).
// ----------------------------------------------------------------------------

import * as video from "../../video";

let projectId: string;
let trackId: string;
let detectSpy: Mock<typeof video.detectSilences> | null = null;

beforeAll(async () => {
  projectId = await createTestProject("Silence Ops Test");
  trackId = await createTestTrack(projectId, { name: "Video Track" });
});

afterEach(async () => {
  // Restore only our own spy - never mock.restore() globally; that resets every
  // module mock in the shared test process and breaks unrelated test files.
  detectSpy?.mockRestore();
  detectSpy = null;
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
});

function stubSilences(intervals: Array<{ start: number; end: number }>) {
  detectSpy = spyOn(video, "detectSilences").mockImplementation(async () =>
    intervals.map((i) => ({ ...i, duration: i.end - i.start })));
}

describe("remove_silence - remove", () => {
  test("cuts a mid-clip silence and closes the gap", async () => {
    // 10s clip; silence 4-6s. With 0.1 padding the cut is 4.1-5.9 (1.8s removed).
    stubSilences([{ start: 4, end: 6 }]);
    const clipId = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 10, offset: 0 });

    const result = await silenceOpsTools.remove_silence({ clip_id: clipId, action: "remove" }, projectId);
    expect(result.success).toBe(true);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    expect(clips).toHaveLength(2); // two speech segments, silence removed

    const sorted = clips.sort((a: { offset: number | null }, b: { offset: number | null }) => (a.offset || 0) - (b.offset || 0));
    // First piece: 0-4.1
    expect(sorted[0].trimStart).toBeCloseTo(0, 5);
    expect(sorted[0].trimEnd).toBeCloseTo(4.1, 5);
    expect(sorted[0].offset).toBeCloseTo(0, 5);
    // Second piece: 5.9-10, laid down right after the first (contiguous, gap closed)
    expect(sorted[1].trimStart).toBeCloseTo(5.9, 5);
    expect(sorted[1].trimEnd).toBeCloseTo(10, 5);
    expect(sorted[1].offset).toBeCloseTo(4.1, 5);
  });

  test("ripples a downstream clip earlier by the removed duration", async () => {
    stubSilences([{ start: 4, end: 6 }]); // removes 1.8s
    const a = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 0 });
    const b = await createTestClip(trackId, { duration: 5, trimEnd: 5, offset: 10 });

    await silenceOpsTools.remove_silence({ clip_id: a, action: "remove" }, projectId);

    const [bAfter] = await db.select().from(schema.clips).where(eq(schema.clips.id, b));
    expect(bAfter.offset).toBeCloseTo(8.2, 5); // 10 - 1.8
  });

  test("no-op when no silence is detected", async () => {
    stubSilences([]);
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 0 });
    const result = await silenceOpsTools.remove_silence({ clip_id: clipId, action: "remove" }, projectId);
    expect(result.success).toBe(true);
    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    expect(clips).toHaveLength(1);
  });
});

describe("remove_silence - speed_up", () => {
  test("keeps every section but speeds up the silent one", async () => {
    stubSilences([{ start: 4, end: 6 }]); // cut region 4.1-5.9 = 1.8s of silence
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 0 });

    await silenceOpsTools.remove_silence({ clip_id: clipId, action: "speed_up", speed: 4 }, projectId);

    const clips = (await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId)))
      .sort((a: { offset: number | null }, b: { offset: number | null }) => (a.offset || 0) - (b.offset || 0));
    expect(clips).toHaveLength(3); // speech / silence / speech

    expect(clips[0].speed).toBe(1);
    expect(clips[1].speed).toBe(4); // the silent middle
    expect(clips[2].speed).toBe(1);

    // Silent middle effective dur = 1.8/4 = 0.45, so the tail starts at 4.1 + 0.45 = 4.55
    expect(clips[2].offset).toBeCloseTo(4.55, 5);
  });
});

describe("remove_silence - guards", () => {
  test("rejects a clip that already has a speed change", async () => {
    stubSilences([{ start: 4, end: 6 }]);
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10, speed: 2 });
    const result = await silenceOpsTools.remove_silence({ clip_id: clipId, action: "remove" }, projectId);
    expect(result.success).toBe(false);
  });

  test("returns error for a non-existent clip", async () => {
    const result = await silenceOpsTools.remove_silence({ clip_id: "nope" }, projectId);
    expect(result.success).toBe(false);
  });
});

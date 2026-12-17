import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createTestProject, createTestTrack, createTestClip, cleanupProject, db, schema, eq } from "../../__tests__/testHelper";
import { applyEffectWindowArgs, cleanupClipEffectWindows, listEffectWindows, validateEffectWindow } from "../effectWindowOps";
import { clipOpsTools } from "../tools/clipOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Effect Windows Test");
  trackId = await createTestTrack(projectId, { name: "V", type: "video" });
});
afterAll(async () => { await cleanupProject(projectId); });

describe("validateEffectWindow", () => {
  test("rejects unknown effects and inverted ranges", () => {
    expect(validateEffectWindow({ effect: "sparkle", startTime: 0, endTime: 1 }).ok).toBe(false);
    expect(validateEffectWindow({ effect: "glitch", startTime: 2, endTime: 1 }).ok).toBe(false);
    expect(validateEffectWindow({ effect: "glitch", startTime: 0, endTime: 1, easing: "bounce" }).ok).toBe(false);
  });
  test("fills defaults", () => {
    const r = validateEffectWindow({ effect: "glitch", startTime: 0, endTime: 1 });
    expect(r.ok && r.value).toEqual({ effect: "glitch", startTime: 0, endTime: 1, transitionIn: 0.5, transitionOut: 0.5, easing: "easeInOut" });
  });
});

describe("set_clip_effect timing", () => {
  test("creates a window, replaces it, and clears it with whole_clip", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 10, offset: 0 });
    const r1 = await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "glitch", amount: 0.8, start_time: 2, end_time: 4, fade_in: 0.2 }, projectId);
    expect(String(r1.result)).toContain("from 2s to 4s");
    let rows = await listEffectWindows({ clipId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ effect: "glitch", startTime: 2, endTime: 4, transitionIn: 0.2, transitionOut: 0.5 });

    await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "glitch", start_time: 5, end_time: 6 }, projectId);
    rows = await listEffectWindows({ clipId });
    expect(rows).toHaveLength(1);
    expect(rows[0].startTime).toBe(5);

    const r3 = await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "glitch", enabled: true, whole_clip: true }, projectId);
    expect(String(r3.result)).toContain("whole clip");
    expect(await listEffectWindows({ clipId })).toHaveLength(0);
  });

  test("rejects a start without an end", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 10, offset: 0 });
    const r = await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "vhs", enabled: true, start_time: 2 }, projectId);
    expect(String(r.result)).toContain("timing was rejected");
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.vhsEnabled).toBe(1); // the effect itself still applied
  });
});

describe("cleanupClipEffectWindows", () => {
  test("drops windows past the new end and clamps overrunning ones", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 10, offset: 0 });
    await applyEffectWindowArgs({ clipId }, "crt", { start_time: 1, end_time: 8 });
    await applyEffectWindowArgs({ clipId }, "vhs", { start_time: 7, end_time: 9 });
    await cleanupClipEffectWindows(clipId, 5);
    const rows = await listEffectWindows({ clipId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ effect: "crt", startTime: 1, endTime: 5 });
  });
});

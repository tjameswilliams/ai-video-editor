import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip, createTestTransition,
  cleanupProject, db, schema, eq,
} from "../../../__tests__/testHelper";
import { clipOpsTools } from "../clipOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Clip Ops Test");
  trackId = await createTestTrack(projectId, { name: "Video Track" });
});

afterEach(async () => {
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  await db.delete(schema.transitions).where(eq(schema.transitions.trackId, trackId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
});

describe("split_clip", () => {
  test("splits clip at given time", async () => {
    const clipId = await createTestClip(trackId, {
      duration: 10, trimStart: 0, trimEnd: 10, offset: 0,
    });

    const result = await clipOpsTools.split_clip({ clip_id: clipId, time: 4 }, projectId);
    expect(result.success).toBe(true);

    const [original] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(original.trimEnd).toBe(4);

    const allClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    expect(allClips).toHaveLength(2);
    const newClip = allClips.find((c) => c.id !== clipId)!;
    expect(newClip.trimStart).toBe(4);
    expect(newClip.trimEnd).toBe(10);
    expect(newClip.offset).toBe(4);
  });

  test("returns error when split point is outside bounds", async () => {
    const clipId = await createTestClip(trackId, {
      duration: 10, trimStart: 2, trimEnd: 8, offset: 0,
    });

    const result = await clipOpsTools.split_clip({ clip_id: clipId, time: 7 }, projectId);
    expect(result.success).toBe(false);
  });

  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.split_clip({ clip_id: "nonexistent", time: 5 }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("trim_clip", () => {
  test("updates trimStart and trimEnd", async () => {
    const clipId = await createTestClip(trackId, {
      duration: 20, trimStart: 0, trimEnd: 20,
    });

    await clipOpsTools.trim_clip({ clip_id: clipId, trim_start: 3, trim_end: 15 }, projectId);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.trimStart).toBe(3);
    expect(clip.trimEnd).toBe(15);
  });

  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.trim_clip({ clip_id: "nonexistent", trim_start: 0 }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("move_clip", () => {
  test("updates clip offset", async () => {
    const clipId = await createTestClip(trackId, { offset: 0 });

    await clipOpsTools.move_clip({ clip_id: clipId, offset: 10 }, projectId);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.offset).toBe(10);
  });

  test("moves to different track", async () => {
    const track2Id = await createTestTrack(projectId, { name: "Track 2" });
    const clipId = await createTestClip(trackId, { offset: 0 });

    await clipOpsTools.move_clip({ clip_id: clipId, offset: 5, track_id: track2Id }, projectId);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.trackId).toBe(track2Id);
    expect(clip.offset).toBe(5);

    // cleanup
    await db.delete(schema.clips).where(eq(schema.clips.trackId, track2Id));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, track2Id));
  });
});

describe("delete_clip", () => {
  test("removes clip from database", async () => {
    const clipId = await createTestClip(trackId);

    const result = await clipOpsTools.delete_clip({ clip_id: clipId }, projectId);
    expect(result.success).toBe(true);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clips).toHaveLength(0);
  });

  test("cleans up transitions referencing deleted clip", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });
    await createTestTransition(trackId, clipA, clipB);

    await clipOpsTools.delete_clip({ clip_id: clipA }, projectId);

    const transitions = await db.select().from(schema.transitions).where(eq(schema.transitions.trackId, trackId));
    expect(transitions).toHaveLength(0);
  });
});

describe("set_clip_lock", () => {
  test("sets locked flag on linked clip", async () => {
    const videoClipId = await createTestClip(trackId, { type: "video" });
    const audioTrackId = await createTestTrack(projectId, { name: "Audio", type: "audio" });
    const audioClipId = await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId,
    });

    const result = await clipOpsTools.set_clip_lock({ clip_id: audioClipId, locked: true }, projectId);
    expect(result.success).toBe(true);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, audioClipId));
    expect(clip.locked).toBe(1);

    // cleanup
    await db.delete(schema.clips).where(eq(schema.clips.trackId, audioTrackId));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, audioTrackId));
  });

  test("returns error when clip has no linkedClipId", async () => {
    const clipId = await createTestClip(trackId);
    const result = await clipOpsTools.set_clip_lock({ clip_id: clipId, locked: true }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("set_clip_speed", () => {
  test("updates speed", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10 });

    await clipOpsTools.set_clip_speed({ clip_id: clipId, speed: 2 }, projectId);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.speed).toBe(2);
  });

  test("rejects speed out of range", async () => {
    const clipId = await createTestClip(trackId);
    const result = await clipOpsTools.set_clip_speed({ clip_id: clipId, speed: 10 }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("set_clip_fade", () => {
  test("updates fadeIn and fadeOut", async () => {
    const clipId = await createTestClip(trackId);

    await clipOpsTools.set_clip_fade({ clip_id: clipId, fade_in: 1.5, fade_out: 2.0 }, projectId);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.fadeIn).toBe(1.5);
    expect(clip.fadeOut).toBe(2.0);
  });
});

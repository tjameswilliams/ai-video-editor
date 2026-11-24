import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, createTestClip, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { trackOpsTools } from "../trackOps";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject();
});

afterEach(async () => {
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
  }
});

describe("add_track", () => {
  test("creates a track with correct properties", async () => {
    const result = await trackOpsTools.add_track({ name: "Video 1", type: "video" }, projectId);
    expect(result.success).toBe(true);
    const trackId = (result.result as any).trackId;

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.name).toBe("Video 1");
    expect(track.type).toBe("video");
    expect(track.projectId).toBe(projectId);
  });

  test("auto-increments order based on existing tracks", async () => {
    await trackOpsTools.add_track({ name: "Track A", type: "video" }, projectId);
    const result = await trackOpsTools.add_track({ name: "Track B", type: "audio" }, projectId);
    const trackId = (result.result as any).trackId;

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.order).toBe(1);
  });
});

describe("delete_track", () => {
  test("deletes track and cascades to clips", async () => {
    const trackId = await createTestTrack(projectId);
    await createTestClip(trackId);

    const result = await trackOpsTools.delete_track({ track_id: trackId }, projectId);
    expect(result.success).toBe(true);

    const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(tracks).toHaveLength(0);
    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    expect(clips).toHaveLength(0);
  });

  test("returns error for non-existent track", async () => {
    const result = await trackOpsTools.delete_track({ track_id: "nonexistent" }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("rename_track", () => {
  test("updates track name", async () => {
    const trackId = await createTestTrack(projectId, { name: "Old Name" });

    const result = await trackOpsTools.rename_track({ track_id: trackId, name: "New Name" }, projectId);
    expect(result.success).toBe(true);

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.name).toBe("New Name");
  });
});

describe("reorder_tracks", () => {
  test("reorders tracks by given IDs", async () => {
    const t1 = await createTestTrack(projectId, { name: "A", order: 0 });
    const t2 = await createTestTrack(projectId, { name: "B", order: 1 });
    const t3 = await createTestTrack(projectId, { name: "C", order: 2 });

    await trackOpsTools.reorder_tracks({ track_ids: [t3, t1, t2] }, projectId);

    const [track3] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, t3));
    const [track1] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, t1));
    const [track2] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, t2));
    expect(track3.order).toBe(0);
    expect(track1.order).toBe(1);
    expect(track2.order).toBe(2);
  });
});

describe("set_track_volume", () => {
  test("updates volume", async () => {
    const trackId = await createTestTrack(projectId);
    await trackOpsTools.set_track_volume({ track_id: trackId, volume: 0.5 }, projectId);

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.volume).toBe(0.5);
  });
});

describe("set_track_mute", () => {
  test("mutes and unmutes track", async () => {
    const trackId = await createTestTrack(projectId);

    await trackOpsTools.set_track_mute({ track_id: trackId, muted: true }, projectId);
    let [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.muted).toBe(1);

    await trackOpsTools.set_track_mute({ track_id: trackId, muted: false }, projectId);
    [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.muted).toBe(0);
  });
});

describe("set_track_visibility", () => {
  test("hides and shows track", async () => {
    const trackId = await createTestTrack(projectId);

    await trackOpsTools.set_track_visibility({ track_id: trackId, visible: false }, projectId);
    let [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.visible).toBe(0);

    await trackOpsTools.set_track_visibility({ track_id: trackId, visible: true }, projectId);
    [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.visible).toBe(1);
  });
});

describe("set_track_effect", () => {
  test("enables CRT on a video track", async () => {
    const trackId = await createTestTrack(projectId, { name: "V", type: "video" });
    const result = await trackOpsTools.set_track_effect({ track_id: trackId, effect: "crt", intensity: 0.9 }, projectId);
    expect(result.success).not.toBe(false);
    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.crtEnabled).toBe(1);
    expect(track.crtIntensity).toBe(0.9);
  });

  test("refuses audio tracks", async () => {
    const trackId = await createTestTrack(projectId, { name: "A", type: "audio" });
    const result = await trackOpsTools.set_track_effect({ track_id: trackId, effect: "vhs", enabled: true }, projectId);
    expect(result.success).toBe(false);
  });
});

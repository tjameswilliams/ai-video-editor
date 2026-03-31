import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip,
  cleanupProject, db, schema, eq,
} from "../../__tests__/testHelper";
import { getLockedLinkedClips, cascadeMove, cascadeTrim, cascadeDelete } from "../linkedClipCascade";

let projectId: string;
let videoTrackId: string;
let audioTrackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Cascade Test");
  videoTrackId = await createTestTrack(projectId, { name: "Video", type: "video" });
  audioTrackId = await createTestTrack(projectId, { name: "Audio", type: "audio" });
});

afterEach(async () => {
  await db.delete(schema.clips).where(eq(schema.clips.trackId, videoTrackId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, audioTrackId));
});

describe("getLockedLinkedClips", () => {
  test("returns only locked clips linked to the video clip", async () => {
    const videoClipId = await createTestClip(videoTrackId, { type: "video" });
    await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1,
    });
    await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 0,
    });

    const linked = await getLockedLinkedClips(videoClipId);
    expect(linked).toHaveLength(1);
    expect(linked[0].locked).toBe(1);
  });

  test("returns empty for clip with no linked audio", async () => {
    const videoClipId = await createTestClip(videoTrackId, { type: "video" });
    const linked = await getLockedLinkedClips(videoClipId);
    expect(linked).toHaveLength(0);
  });
});

describe("cascadeMove", () => {
  test("applies offset delta to locked linked clips", async () => {
    const videoClipId = await createTestClip(videoTrackId, { type: "video", offset: 5 });
    const audioClipId = await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1, offset: 5,
    });

    await cascadeMove(videoClipId, 10, 5);

    const [audioClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, audioClipId));
    expect(audioClip.offset).toBe(10);
  });

  test("clamps offset to 0", async () => {
    const videoClipId = await createTestClip(videoTrackId, { type: "video", offset: 2 });
    const audioClipId = await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1, offset: 2,
    });

    await cascadeMove(videoClipId, 0, 5);

    const [audioClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, audioClipId));
    expect(audioClip.offset).toBe(0);
  });
});

describe("cascadeTrim", () => {
  test("applies trim deltas to locked linked clips", async () => {
    const videoClipId = await createTestClip(videoTrackId, {
      type: "video", trimStart: 0, trimEnd: 10, offset: 0,
    });
    const audioClipId = await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1,
      trimStart: 0, trimEnd: 10, offset: 0,
    });

    await cascadeTrim(videoClipId, 0, 10, 2, 8);

    const [audioClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, audioClipId));
    expect(audioClip.trimStart).toBe(2);
    expect(audioClip.trimEnd).toBe(8);
    expect(audioClip.offset).toBe(2); // left-trim shifts offset
  });
});

describe("cascadeDelete", () => {
  test("deletes all locked linked audio clips", async () => {
    const videoClipId = await createTestClip(videoTrackId, { type: "video" });
    await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1,
    });
    await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1,
    });

    await cascadeDelete(videoClipId);

    const remaining = await db.select().from(schema.clips).where(eq(schema.clips.trackId, audioTrackId));
    expect(remaining).toHaveLength(0);
  });
});

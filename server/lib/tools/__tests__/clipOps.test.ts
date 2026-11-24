import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip, createTestTransition,
  cleanupProject, db, schema, eq,
} from "../../../__tests__/testHelper";
import { clipOpsTools } from "../clipOps";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { resolve } from "path";
import { getUploadsDir } from "../../config";

/** Create a tiny on-disk file at uploads/<name> so cascade copy operations succeed. */
function ensureUploadFixture(name: string) {
  const dir = getUploadsDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = resolve(dir, name);
  if (!existsSync(path)) writeFileSync(path, "fixture");
  return path;
}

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

  test("only the provided side is updated", async () => {
    const clipId = await createTestClip(trackId, { fadeIn: 0.5, fadeOut: 0.5 });
    await clipOpsTools.set_clip_fade({ clip_id: clipId, fade_in: 2.0 }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.fadeIn).toBe(2.0);
    expect(clip.fadeOut).toBe(0.5);
  });

  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.set_clip_fade(
      { clip_id: "nope", fade_in: 1 },
      projectId,
    );
    expect(result.success).toBe(false);
  });
});

describe("set_clip_chroma_key", () => {
  test("enables and writes color, similarity, blend", async () => {
    const clipId = await createTestClip(trackId, { type: "video" });
    const result = await clipOpsTools.set_clip_chroma_key(
      { clip_id: clipId, enabled: true, color: "#00ff00", similarity: 0.4, blend: 0.1 },
      projectId,
    );
    expect(result.success).toBe(true);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.chromaKeyEnabled).toBe(1);
    expect(clip.chromaKeyColor).toBe("#00ff00");
    expect(clip.chromaKeySimilarity).toBe(0.4);
    expect(clip.chromaKeyBlend).toBe(0.1);
  });

  test("uses defaults when color/similarity/blend omitted", async () => {
    const clipId = await createTestClip(trackId, { type: "video" });
    await clipOpsTools.set_clip_chroma_key({ clip_id: clipId, enabled: true }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.chromaKeyColor).toBe("#00ff00");
    expect(clip.chromaKeySimilarity).toBe(0.3);
    expect(clip.chromaKeyBlend).toBe(0.05);
  });

  test("disables without overwriting color/similarity/blend", async () => {
    const clipId = await createTestClip(trackId, { type: "video" });
    await clipOpsTools.set_clip_chroma_key(
      { clip_id: clipId, enabled: true, color: "#ff00ff", similarity: 0.6, blend: 0.2 },
      projectId,
    );
    await clipOpsTools.set_clip_chroma_key({ clip_id: clipId, enabled: false }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.chromaKeyEnabled).toBe(0);
    expect(clip.chromaKeyColor).toBe("#ff00ff");
    expect(clip.chromaKeySimilarity).toBe(0.6);
    expect(clip.chromaKeyBlend).toBe(0.2);
  });

  test("rejects audio clips", async () => {
    const clipId = await createTestClip(trackId, { type: "audio" });
    const result = await clipOpsTools.set_clip_chroma_key(
      { clip_id: clipId, enabled: true },
      projectId,
    );
    expect(result.success).toBe(false);
  });

  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.set_clip_chroma_key(
      { clip_id: "nope", enabled: true },
      projectId,
    );
    expect(result.success).toBe(false);
  });
});

describe("set_clip_lock - additional", () => {
  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.set_clip_lock(
      { clip_id: "nope", locked: true },
      projectId,
    );
    expect(result.success).toBe(false);
  });

  test("unlock clears the locked flag", async () => {
    const videoClipId = await createTestClip(trackId, { type: "video" });
    const audioTrackId = await createTestTrack(projectId, { name: "Audio2", type: "audio" });
    const audioClipId = await createTestClip(audioTrackId, {
      type: "audio", linkedClipId: videoClipId, locked: 1,
    });

    await clipOpsTools.set_clip_lock({ clip_id: audioClipId, locked: false }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, audioClipId));
    expect(clip.locked).toBe(0);

    await db.delete(schema.clips).where(eq(schema.clips.trackId, audioTrackId));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, audioTrackId));
  });
});

describe("set_clip_speed - additional", () => {
  test("rejects speed below 0.25", async () => {
    const clipId = await createTestClip(trackId);
    const result = await clipOpsTools.set_clip_speed({ clip_id: clipId, speed: 0.1 }, projectId);
    expect(result.success).toBe(false);
  });

  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.set_clip_speed(
      { clip_id: "nope", speed: 1 },
      projectId,
    );
    expect(result.success).toBe(false);
  });

  test("preserve_pitch defaults to true", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10 });
    await clipOpsTools.set_clip_speed({ clip_id: clipId, speed: 1.5 }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.preservePitch).toBe(1);
  });

  test("preserve_pitch false is honored", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10 });
    await clipOpsTools.set_clip_speed(
      { clip_id: clipId, speed: 1.5, preserve_pitch: false },
      projectId,
    );
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.preservePitch).toBe(0);
  });

  test("speeding a clip ripples subsequent clips on the same track earlier", async () => {
    // Clip A: 0..10s @ 1x. Clip B starts at offset 10. Bumping A to 2x halves
    // A's effective duration to 5s, so B should slide back by 5s.
    const a = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 0 });
    const b = await createTestClip(trackId, { duration: 5, trimEnd: 5, offset: 10 });

    await clipOpsTools.set_clip_speed({ clip_id: a, speed: 2 }, projectId);

    const [bAfter] = await db.select().from(schema.clips).where(eq(schema.clips.id, b));
    expect(bAfter.offset).toBeCloseTo(5, 5);
  });

  test("clips before the sped clip are NOT shifted", async () => {
    const a = await createTestClip(trackId, { duration: 5, trimEnd: 5, offset: 0 });
    const b = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 5 });

    await clipOpsTools.set_clip_speed({ clip_id: b, speed: 2 }, projectId);

    const [aAfter] = await db.select().from(schema.clips).where(eq(schema.clips.id, a));
    expect(aAfter.offset).toBe(0);
  });

  test("speed ramp values are stored", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10 });
    await clipOpsTools.set_clip_speed(
      { clip_id: clipId, speed: 1.5, speed_ramp_in: 1, speed_ramp_out: 2 },
      projectId,
    );
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.speedRampIn).toBe(1);
    expect(clip.speedRampOut).toBe(2);
  });
});

describe("split_clip - cascade", () => {
  test("locked linked audio clip is split alongside its video clip", async () => {
    // cascadeSplit copies the audio file on disk, so we need a real file there.
    ensureUploadFixture("audio.wav");

    const videoId = await createTestClip(trackId, {
      type: "video", duration: 10, trimEnd: 10, offset: 0,
    });
    const audioTrackId = await createTestTrack(projectId, { name: "Audio split", type: "audio" });
    const audioId = await createTestClip(audioTrackId, {
      type: "audio", filePath: "audio.wav", fileName: "audio.wav",
      duration: 10, trimEnd: 10, offset: 0,
      linkedClipId: videoId, locked: 1,
    });

    const result = await clipOpsTools.split_clip({ clip_id: videoId, time: 4 }, projectId);
    expect(result.success).toBe(true);

    const audioClips = await db.select().from(schema.clips)
      .where(eq(schema.clips.trackId, audioTrackId));
    expect(audioClips).toHaveLength(2);

    await db.delete(schema.clips).where(eq(schema.clips.trackId, audioTrackId));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, audioTrackId));
    await db.delete(schema.clips).where(eq(schema.clips.id, audioId));
  });

  test("transition's clipAId is rewritten to the new (second-half) clip", async () => {
    const a = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 0 });
    const b = await createTestClip(trackId, { duration: 10, trimEnd: 10, offset: 10 });
    await createTestTransition(trackId, a, b);

    await clipOpsTools.split_clip({ clip_id: a, time: 4 }, projectId);

    const [t] = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, trackId));
    // The transition was on clipA → clipB; after split the second half of A
    // is the one adjacent to B, so clipAId should now point to it (not the original).
    expect(t.clipAId).not.toBe(a);
    expect(t.clipBId).toBe(b);
  });
});

describe("delete_clip - additional", () => {
  test("returns error for non-existent clip", async () => {
    const result = await clipOpsTools.delete_clip({ clip_id: "nope" }, projectId);
    expect(result.success).toBe(false);
  });

  test("removes transitions where the clip was clipB too", async () => {
    const a = await createTestClip(trackId, { offset: 0 });
    const b = await createTestClip(trackId, { offset: 5 });
    await createTestTransition(trackId, a, b);

    await clipOpsTools.delete_clip({ clip_id: b }, projectId);

    const transitions = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, trackId));
    expect(transitions).toHaveLength(0);
  });
});

describe("trim_clip - additional", () => {
  test("only trim_start updates leave trim_end alone", async () => {
    const clipId = await createTestClip(trackId, { duration: 10, trimEnd: 10 });
    await clipOpsTools.trim_clip({ clip_id: clipId, trim_start: 2 }, projectId);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.trimStart).toBe(2);
    expect(clip.trimEnd).toBe(10);
  });
});

describe("close_track_gaps", () => {
  test("packs clips end to end in start-time order", async () => {
    const a = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 4, offset: 2 });
    const b = await createTestClip(trackId, { duration: 10, trimStart: 1, trimEnd: 4, offset: 9 });
    const c = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 2, offset: 20 });

    const result = await clipOpsTools.close_track_gaps({ track_id: trackId }, projectId);
    expect(result.success).toBe(true);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    const byId = Object.fromEntries(clips.map((cl) => [cl.id, cl]));
    // First clip stays anchored at its current offset; the rest pack after it.
    expect(byId[a].offset).toBe(2);
    expect(byId[b].offset).toBe(6);   // 2 + (4 - 0)
    expect(byId[c].offset).toBe(9);   // 6 + (4 - 1)
    // Order renumbered by timeline position
    expect(byId[a].order).toBe(0);
    expect(byId[b].order).toBe(1);
    expect(byId[c].order).toBe(2);
  });

  test("removes overlaps, keeping start-time order", async () => {
    const a = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 5, offset: 0 });
    const b = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 5, offset: 3 });

    await clipOpsTools.close_track_gaps({ track_id: trackId }, projectId);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    const byId = Object.fromEntries(clips.map((cl) => [cl.id, cl]));
    expect(byId[a].offset).toBe(0);
    expect(byId[b].offset).toBe(5);
  });

  test("respects clip speed when computing packed positions", async () => {
    const a = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 8, offset: 0, speed: 2 });
    const b = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 5, offset: 12 });

    await clipOpsTools.close_track_gaps({ track_id: trackId }, projectId);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    const byId = Object.fromEntries(clips.map((cl) => [cl.id, cl]));
    // 8s of media at 2x plays for 4s, so the next clip lands at 4.
    expect(byId[b].offset).toBe(4);
  });

  test("anchors the first clip at start_time when given", async () => {
    const a = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 3, offset: 7 });
    const b = await createTestClip(trackId, { duration: 10, trimStart: 0, trimEnd: 3, offset: 15 });

    await clipOpsTools.close_track_gaps({ track_id: trackId, start_time: 0 }, projectId);

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    const byId = Object.fromEntries(clips.map((cl) => [cl.id, cl]));
    expect(byId[a].offset).toBe(0);
    expect(byId[b].offset).toBe(3);
  });

  test("returns error for missing track or empty track", async () => {
    const missing = await clipOpsTools.close_track_gaps({ track_id: "nonexistent" }, projectId);
    expect(missing.success).toBe(false);

    const emptyTrackId = await createTestTrack(projectId, { name: "Empty" });
    const empty = await clipOpsTools.close_track_gaps({ track_id: emptyTrackId }, projectId);
    expect(empty.success).toBe(false);
  });
});

describe("set_clip_effect", () => {
  test("enables VHS on a video clip with the given parameters", async () => {
    const clipId = await createTestClip(trackId, { duration: 5, trimStart: 0, trimEnd: 5, offset: 0 });
    const result = await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "vhs", grain: 0.7 }, projectId);
    expect(result.success).not.toBe(false);
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.vhsEnabled).toBe(1);
    expect(clip.vhsGrain).toBe(0.7);
  });

  test("rejects an unknown effect", async () => {
    const clipId = await createTestClip(trackId, { duration: 5, trimStart: 0, trimEnd: 5, offset: 0 });
    const result = await clipOpsTools.set_clip_effect({ clip_id: clipId, effect: "glow", enabled: true }, projectId);
    expect(result.success).toBe(false);
  });
});

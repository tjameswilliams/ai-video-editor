import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, db, schema, eq, newId } from "../../../__tests__/testHelper";
import { mediaInfographicTools } from "../mediaInfographicOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Media Infographic Test");
  trackId = await createTestTrack(projectId, { type: "audio", name: "Narration" });
});

afterEach(async () => {
  // Clean overlays + transcriptions but keep track for reuse
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    if (t.type === "graphics") {
      await db.delete(schema.overlays).where(eq(schema.overlays.trackId, t.id));
      await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
    }
  }
  await db.delete(schema.transcriptions).where(eq(schema.transcriptions.trackId, trackId));
});

async function addTranscription(opts: { startTime: number; endTime: number; text: string; speaker?: string }) {
  await db.insert(schema.transcriptions).values({
    id: newId(),
    trackId,
    startTime: opts.startTime,
    endTime: opts.endTime,
    text: opts.text,
    confidence: 1,
    speaker: opts.speaker,
    createdAt: new Date().toISOString(),
  });
}

describe("add_captions_from_transcription", () => {
  test("assembles spans from transcription rows in range", async () => {
    await addTranscription({ startTime: 0, endTime: 1.2, text: "hello there" });
    await addTranscription({ startTime: 1.4, endTime: 2.7, text: "welcome back" });
    await addTranscription({ startTime: 100, endTime: 101, text: "ignored far later" });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId, start_time: 0, end_time: 5 },
      projectId,
    );
    expect(result.success).toBe(true);

    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.component).toBe("captions.kinetic");

    const props = JSON.parse(overlay.properties);
    expect(props.spans).toHaveLength(2);
    expect(props.spans[0].text).toBe("hello there");
    expect(props.spans[0].start).toBe(0);
    expect(props.spans[1].start).toBeCloseTo(1.4, 3);
    expect(props.style).toBe("tiktok");
  });

  test("rebases span times relative to overlay_start_time", async () => {
    await addTranscription({ startTime: 10, endTime: 11.5, text: "first" });
    await addTranscription({ startTime: 12, endTime: 13, text: "second" });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId, start_time: 10, end_time: 15, overlay_start_time: 10 },
      projectId,
    );
    expect(result.success).toBe(true);
    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    const props = JSON.parse(overlay.properties);
    // First span should start at 0 (= 10 - 10)
    expect(props.spans[0].start).toBe(0);
    expect(props.spans[0].end).toBeCloseTo(1.5, 3);
    expect(props.spans[1].start).toBe(2);
  });

  test("fails clearly when there are no transcriptions", async () => {
    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId, start_time: 0, end_time: 10 },
      projectId,
    );
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain("transcribe_track");
  });

  test("rejects missing track_id", async () => {
    const result = await mediaInfographicTools.add_captions_from_transcription({}, projectId);
    expect(result.success).toBe(false);
  });

  test("rejects cross-project track access", async () => {
    const otherProjectId = await createTestProject("Other");
    const otherTrack = await createTestTrack(otherProjectId, { type: "audio" });
    await db.insert(schema.transcriptions).values({
      id: newId(),
      trackId: otherTrack,
      startTime: 0, endTime: 1, text: "hi",
      confidence: 1, speaker: null,
      createdAt: new Date().toISOString(),
    });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: otherTrack },
      projectId,
    );
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain("different project");
  });
});

describe("add_audiogram", () => {
  test("fails clearly on missing clip", async () => {
    const result = await mediaInfographicTools.add_audiogram(
      { clip_id: "nonexistent-clip" },
      projectId,
    );
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain("not found");
  });

  test("rejects missing clip_id", async () => {
    const result = await mediaInfographicTools.add_audiogram({}, projectId);
    expect(result.success).toBe(false);
  });
});

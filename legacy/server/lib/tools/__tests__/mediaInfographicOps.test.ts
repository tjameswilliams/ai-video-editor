import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, createTestClip, db, schema, eq, newId } from "../../../__tests__/testHelper";
import { mediaInfographicTools } from "../mediaInfographicOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Media Infographic Test");
  trackId = await createTestTrack(projectId, { type: "audio", name: "Narration" });
});

afterEach(async () => {
  // Clean overlays + transcriptions + clips but keep track for reuse
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    if (t.type === "graphics") {
      await db.delete(schema.overlays).where(eq(schema.overlays.trackId, t.id));
      await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
    }
  }
  await db.delete(schema.transcriptions).where(eq(schema.transcriptions.trackId, trackId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
});

/** Lay a single audio clip covering source [0, duration] at timeline offset 0. */
async function addFullClip(duration = 200) {
  await createTestClip(trackId, { type: "audio", duration, trimStart: 0, trimEnd: duration, offset: 0 });
}

async function addTranscription(opts: {
  startTime: number;
  endTime: number;
  text: string;
  speaker?: string;
  words?: Array<{ text: string; start: number; end: number }>;
}) {
  await db.insert(schema.transcriptions).values({
    id: newId(),
    trackId,
    startTime: opts.startTime,
    endTime: opts.endTime,
    text: opts.text,
    confidence: 1,
    speaker: opts.speaker,
    words: opts.words ? JSON.stringify(opts.words) : null,
    createdAt: new Date().toISOString(),
  });
}

describe("add_captions_from_transcription", () => {
  test("assembles spans from transcription rows in range", async () => {
    await addFullClip();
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
    await addFullClip();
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

  test("carries per-word timing into spans when transcription has words", async () => {
    await addFullClip();
    await addTranscription({
      startTime: 0,
      endTime: 2,
      text: "hello there world",
      words: [
        { text: "hello", start: 0, end: 0.5 },
        { text: "there", start: 0.7, end: 1.1 },
        { text: "world", start: 1.4, end: 2.0 },
      ],
    });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId }, projectId,
    );
    expect(result.success).toBe(true);
    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    const props = JSON.parse(overlay.properties);

    expect(props.spans).toHaveLength(1);
    expect(props.spans[0].words).toHaveLength(3);
    expect(props.spans[0].words[0]).toMatchObject({ text: "hello", start: 0 });
    expect(props.spans[0].words[1].start).toBeCloseTo(0.7, 3);
    expect(props.spans[0].words[2].start).toBeCloseTo(1.4, 3);
  });

  test("warns when the track has no per-word timings (even-spacing fallback)", async () => {
    await addFullClip();
    await addTranscription({ startTime: 0, endTime: 1.2, text: "hello there" }); // no words[]

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId }, projectId,
    );
    expect(result.success).toBe(true);
    const res = result.result as { warning?: string; wordAlignment?: string };
    expect(res.wordAlignment).toBe("none");
    expect(res.warning).toContain("per-word");
  });

  test("does not warn when every line has per-word timings", async () => {
    await addFullClip();
    await addTranscription({
      startTime: 0, endTime: 1, text: "hi now",
      words: [{ text: "hi", start: 0, end: 0.4 }, { text: "now", start: 0.5, end: 1.0 }],
    });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId }, projectId,
    );
    expect(result.success).toBe(true);
    const res = result.result as { warning?: string; wordAlignment?: string };
    expect(res.warning).toBeUndefined();
    expect(res.wordAlignment).toBeUndefined();
  });

  test("remaps word times through a cut and drops words in removed silence", async () => {
    // Simulate remove_silence: source [1,2] cut. Clip A keeps [0,1] at offset 0;
    // clip B keeps [2,5] at offset 1 (timeline tightened by 1s).
    await createTestClip(trackId, { type: "audio", duration: 5, trimStart: 0, trimEnd: 1, offset: 0 });
    await createTestClip(trackId, { type: "audio", duration: 5, trimStart: 2, trimEnd: 5, offset: 1 });
    await addTranscription({
      startTime: 0,
      endTime: 3.5,
      text: "hello umm world",
      words: [
        { text: "hello", start: 0.0, end: 0.5 },   // in clip A → project 0.0–0.5
        { text: "umm", start: 1.2, end: 1.6 },      // in removed silence → dropped
        { text: "world", start: 3.0, end: 3.5 },    // in clip B → project 2.0–2.5
      ],
    });

    const result = await mediaInfographicTools.add_captions_from_transcription(
      { track_id: trackId }, projectId,
    );
    expect(result.success).toBe(true);
    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    const props = JSON.parse(overlay.properties);

    const allWords = props.spans.flatMap((s: { words?: Array<{ text: string }> }) => s.words ?? []);
    expect(allWords.map((w: { text: string }) => w.text)).toEqual(["hello", "world"]);
    // "world" was spoken at source 3.0s but must render at timeline 2.0s post-cut.
    const world = allWords.find((w: { text: string }) => w.text === "world");
    expect(world.start).toBeCloseTo(2.0, 2);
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

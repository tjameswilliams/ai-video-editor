import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import tracks from "../tracks";
import { db, schema, eq } from "../../__tests__/testHelper";
import {
  createTestProject, createTestTrack, createTestClip, createTestTransition,
  newId,
} from "../../__tests__/testHelper";
import { call } from "./routeHarness";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Tracks Route Test");
});

afterEach(async () => {
  // Clean state between tests; project + tracks are recreated as needed.
  await db.delete(schema.transitions);
  await db.delete(schema.overlays);
  await db.delete(schema.clips);
  await db.delete(schema.tracks).where(eq(schema.tracks.projectId, projectId));
});

describe("GET /projects/:projectId/tracks", () => {
  test("returns tracks ordered by `order`, with clips and transitions assembled", async () => {
    const t2 = await createTestTrack(projectId, { name: "Second", order: 1 });
    const t1 = await createTestTrack(projectId, { name: "First", order: 0 });
    const c1 = await createTestClip(t1, { offset: 0, duration: 5 });
    const c2 = await createTestClip(t1, { offset: 5, duration: 5 });
    await createTestTransition(t1, c1, c2);

    const r = await call<Array<{
      id: string; name: string; clips: unknown[]; overlays: unknown[]; transitions: unknown[];
    }>>(tracks, "GET", `/projects/${projectId}/tracks`);

    expect(r.status).toBe(200);
    expect(r.json.map((t) => t.name)).toEqual(["First", "Second"]);
    expect(r.json[0].clips).toHaveLength(2);
    expect(r.json[0].transitions).toHaveLength(1);
    expect(r.json[0].overlays).toEqual([]);
    expect(r.json[1].clips).toEqual([]);
  });

  test("includes overlays only for graphics tracks", async () => {
    const gt = await createTestTrack(projectId, { name: "Graphics", type: "graphics" });
    const now = new Date().toISOString();
    await db.insert(schema.overlays).values({
      id: newId(), trackId: gt, type: "text", name: "T",
      startTime: 0, endTime: 5, properties: "{}",
      createdAt: now, updatedAt: now,
    });

    const r = await call<Array<{ type: string; overlays: unknown[] }>>(
      tracks, "GET", `/projects/${projectId}/tracks`,
    );
    const graphics = r.json.find((t) => t.type === "graphics")!;
    expect(graphics.overlays).toHaveLength(1);
  });

  test("clips are ordered by offset", async () => {
    const t = await createTestTrack(projectId);
    await createTestClip(t, { offset: 10, duration: 1, fileName: "c10" });
    await createTestClip(t, { offset: 0, duration: 1, fileName: "c0" });
    await createTestClip(t, { offset: 5, duration: 1, fileName: "c5" });

    const r = await call<Array<{ clips: Array<{ offset: number }> }>>(
      tracks, "GET", `/projects/${projectId}/tracks`,
    );
    expect(r.json[0].clips.map((c) => c.offset)).toEqual([0, 5, 10]);
  });
});

describe("PUT /tracks/:id", () => {
  test("updates the track and returns the updated row", async () => {
    const t = await createTestTrack(projectId, { name: "Original" });
    const r = await call<{ name: string; volume: number }>(
      tracks, "PUT", `/tracks/${t}`, { name: "Renamed", volume: 0.5 },
    );
    expect(r.status).toBe(200);
    expect(r.json.name).toBe("Renamed");
    expect(r.json.volume).toBe(0.5);
  });
});

describe("DELETE /tracks/:id", () => {
  test("removes the track", async () => {
    const t = await createTestTrack(projectId);
    const r = await call<{ success: boolean }>(tracks, "DELETE", `/tracks/${t}`);
    expect(r.json.success).toBe(true);

    const remaining = await db.select().from(schema.tracks).where(eq(schema.tracks.id, t));
    expect(remaining).toHaveLength(0);
  });
});

describe("PUT /clips/:clipId/move", () => {
  test("moves clip to a different track and reports source track id", async () => {
    const src = await createTestTrack(projectId, { name: "Source" });
    const dst = await createTestTrack(projectId, { name: "Dest" });
    const clipId = await createTestClip(src);

    const r = await call<{ success: boolean; sourceTrackId: string }>(
      tracks, "PUT", `/clips/${clipId}/move`, { targetTrackId: dst },
    );
    expect(r.status).toBe(200);
    expect(r.json.sourceTrackId).toBe(src);

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    expect(clip.trackId).toBe(dst);
  });

  test("404 when clip missing", async () => {
    const dst = await createTestTrack(projectId);
    const r = await call<{ error: string }>(
      tracks, "PUT", "/clips/missing/move", { targetTrackId: dst },
    );
    expect(r.status).toBe(404);
  });

  test("404 when target track missing", async () => {
    const src = await createTestTrack(projectId);
    const clipId = await createTestClip(src);
    const r = await call<{ error: string }>(
      tracks, "PUT", `/clips/${clipId}/move`, { targetTrackId: "missing" },
    );
    expect(r.status).toBe(404);
  });
});

describe("POST /clips/:clipId/duplicate", () => {
  test("creates a copy at the given offset", async () => {
    const t = await createTestTrack(projectId);
    const clipId = await createTestClip(t, { offset: 0, duration: 5 });

    const r = await call<{ success: boolean; clipId: string }>(
      tracks, "POST", `/clips/${clipId}/duplicate`, { offset: 100 },
    );
    expect(r.status).toBe(201);
    expect(r.json.clipId).not.toBe(clipId);

    const [copy] = await db.select().from(schema.clips).where(eq(schema.clips.id, r.json.clipId));
    expect(copy.offset).toBe(100);
    expect(copy.trackId).toBe(t);
  });

  test("defaults to the original offset when none provided", async () => {
    const t = await createTestTrack(projectId);
    const clipId = await createTestClip(t, { offset: 7 });

    const r = await call<{ clipId: string }>(
      tracks, "POST", `/clips/${clipId}/duplicate`, {},
    );
    const [copy] = await db.select().from(schema.clips).where(eq(schema.clips.id, r.json.clipId));
    expect(copy.offset).toBe(7);
  });

  test("404 when clip missing", async () => {
    const r = await call<{ error: string }>(tracks, "POST", "/clips/missing/duplicate", {});
    expect(r.status).toBe(404);
  });
});

describe("PUT /projects/:projectId/tracks/reorder", () => {
  test("renumbers `order` according to the supplied id list", async () => {
    const a = await createTestTrack(projectId, { name: "A", order: 0 });
    const b = await createTestTrack(projectId, { name: "B", order: 1 });
    const c = await createTestTrack(projectId, { name: "C", order: 2 });

    const r = await call<{ success: boolean }>(
      tracks, "PUT", `/projects/${projectId}/tracks/reorder`,
      { trackIds: [c, a, b] },
    );
    expect(r.json.success).toBe(true);

    const rows = await db.select().from(schema.tracks)
      .where(eq(schema.tracks.projectId, projectId));
    const byId = Object.fromEntries(rows.map((t) => [t.id, t.order]));
    expect(byId[c]).toBe(0);
    expect(byId[a]).toBe(1);
    expect(byId[b]).toBe(2);
  });
});

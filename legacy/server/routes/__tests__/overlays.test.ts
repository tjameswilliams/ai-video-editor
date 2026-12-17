import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import overlays from "../overlays";
import { db, schema, eq } from "../../__tests__/testHelper";
import { createTestProject, createTestTrack, newId } from "../../__tests__/testHelper";
import { call } from "./routeHarness";

let projectId: string;
let graphicsTrackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Overlay Route Test");
  graphicsTrackId = await createTestTrack(projectId, { type: "graphics", name: "Graphics" });
});

afterEach(async () => {
  await db.delete(schema.overlays).where(eq(schema.overlays.trackId, graphicsTrackId));
});

async function insertOverlay(opts: {
  startTime?: number; endTime?: number; type?: string; name?: string;
  trackId?: string; properties?: Record<string, unknown>; keyframes?: unknown[];
} = {}): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.overlays).values({
    id,
    trackId: opts.trackId || graphicsTrackId,
    type: opts.type || "text",
    name: opts.name || "Test",
    startTime: opts.startTime ?? 0,
    endTime: opts.endTime ?? 5,
    properties: JSON.stringify(opts.properties || { text: "hi" }),
    keyframes: JSON.stringify(opts.keyframes || []),
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe("GET /projects/:projectId/overlays", () => {
  test("returns overlays from graphics tracks only, ordered by startTime", async () => {
    await insertOverlay({ startTime: 5 });
    await insertOverlay({ startTime: 1 });
    await insertOverlay({ startTime: 3 });

    const r = await call<Array<{ startTime: number }>>(
      overlays, "GET", `/projects/${projectId}/overlays`,
    );
    expect(r.status).toBe(200);
    expect(r.json.map((o) => o.startTime)).toEqual([1, 3, 5]);
  });

  test("returns [] when project has no graphics tracks", async () => {
    const otherProjectId = await createTestProject("No Graphics");
    await createTestTrack(otherProjectId, { type: "video" });
    const r = await call<unknown[]>(overlays, "GET", `/projects/${otherProjectId}/overlays`);
    expect(r.json).toEqual([]);
  });
});

describe("GET /overlays/:id", () => {
  test("returns the overlay", async () => {
    const id = await insertOverlay({ name: "Hello" });
    const r = await call<{ id: string; name: string }>(overlays, "GET", `/overlays/${id}`);
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(id);
    expect(r.json.name).toBe("Hello");
  });

  test("404 when overlay does not exist", async () => {
    const r = await call<{ error: string }>(overlays, "GET", "/overlays/missing");
    expect(r.status).toBe(404);
  });
});

describe("POST /projects/:projectId/overlays", () => {
  test("creates an overlay on the existing graphics track", async () => {
    const r = await call<{ id: string; trackId: string; type: string }>(
      overlays, "POST", `/projects/${projectId}/overlays`,
      { type: "text", name: "Hi", properties: { text: "Hi" } },
    );
    expect(r.status).toBe(201);
    expect(r.json.trackId).toBe(graphicsTrackId);
    expect(r.json.type).toBe("text");
  });

  test("auto-creates a graphics track when none exists", async () => {
    const otherProjectId = await createTestProject("Auto Graphics");
    const r = await call<{ trackId: string }>(
      overlays, "POST", `/projects/${otherProjectId}/overlays`,
      { type: "text", trackName: "Custom Graphics" },
    );
    expect(r.status).toBe(201);

    const tracks = await db.select().from(schema.tracks)
      .where(eq(schema.tracks.projectId, otherProjectId));
    expect(tracks).toHaveLength(1);
    expect(tracks[0].type).toBe("graphics");
    expect(tracks[0].name).toBe("Custom Graphics");
  });

  test("fills in defaults for omitted fields", async () => {
    const r = await call<{
      type: string; startTime: number; endTime: number; x: number; y: number;
      anchorX: number; anchorY: number; opacity: number;
      enterAnimation: string; exitAnimation: string;
      properties: string; keyframes: string;
    }>(overlays, "POST", `/projects/${projectId}/overlays`, {});
    expect(r.json.type).toBe("text");
    expect(r.json.startTime).toBe(0);
    expect(r.json.endTime).toBe(5);
    expect(r.json.x).toBe(50);
    expect(r.json.y).toBe(50);
    expect(r.json.anchorX).toBe(0.5);
    expect(r.json.opacity).toBe(1);
    expect(r.json.enterAnimation).toBe("none");
    expect(r.json.properties).toBe("{}");
    expect(r.json.keyframes).toBe("[]");
  });

  test("uses explicit trackId from body when provided", async () => {
    const customTrack = await createTestTrack(projectId, { type: "graphics", name: "Other" });
    const r = await call<{ trackId: string }>(
      overlays, "POST", `/projects/${projectId}/overlays`,
      { trackId: customTrack },
    );
    expect(r.json.trackId).toBe(customTrack);
    await db.delete(schema.overlays).where(eq(schema.overlays.trackId, customTrack));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, customTrack));
  });
});

describe("POST /overlays/:id/duplicate", () => {
  test("duplicates an overlay at the requested startTime preserving duration", async () => {
    const id = await insertOverlay({ startTime: 0, endTime: 4, name: "Source" });
    const r = await call<{ id: string; startTime: number; endTime: number; name: string }>(
      overlays, "POST", `/overlays/${id}/duplicate`, { startTime: 10 },
    );
    expect(r.status).toBe(201);
    expect(r.json.id).not.toBe(id);
    expect(r.json.startTime).toBe(10);
    expect(r.json.endTime).toBe(14);
    expect(r.json.name).toBe("Source");
  });

  test("defaults to the original startTime when none provided", async () => {
    const id = await insertOverlay({ startTime: 2, endTime: 6 });
    const r = await call<{ startTime: number; endTime: number }>(
      overlays, "POST", `/overlays/${id}/duplicate`, {},
    );
    expect(r.json.startTime).toBe(2);
    expect(r.json.endTime).toBe(6);
  });

  test("404 when source overlay missing", async () => {
    const r = await call<{ error: string }>(overlays, "POST", "/overlays/nope/duplicate", {});
    expect(r.status).toBe(404);
  });
});

describe("PUT /overlays/:id", () => {
  test("updates simple fields", async () => {
    const id = await insertOverlay({});
    const r = await call<{ x: number; opacity: number; name: string }>(
      overlays, "PUT", `/overlays/${id}`,
      { x: 25, opacity: 0.5, name: "Updated" },
    );
    expect(r.status).toBe(200);
    expect(r.json.x).toBe(25);
    expect(r.json.opacity).toBe(0.5);
    expect(r.json.name).toBe("Updated");
  });

  test("stringifies object properties + keyframes", async () => {
    const id = await insertOverlay({});
    const r = await call<{ properties: string; keyframes: string }>(
      overlays, "PUT", `/overlays/${id}`,
      { properties: { text: "stringified" }, keyframes: [{ time: 0, properties: { x: 1 } }] },
    );
    expect(typeof r.json.properties).toBe("string");
    expect(JSON.parse(r.json.properties)).toEqual({ text: "stringified" });
    expect(JSON.parse(r.json.keyframes)).toHaveLength(1);
  });

  test("accepts string properties / keyframes as-is (already stringified by caller)", async () => {
    const id = await insertOverlay({});
    const r = await call<{ properties: string }>(
      overlays, "PUT", `/overlays/${id}`,
      { properties: '{"text":"raw"}' },
    );
    expect(r.json.properties).toBe('{"text":"raw"}');
  });

  test("ignores unknown fields silently", async () => {
    const id = await insertOverlay({});
    const r = await call<{ id: string }>(
      overlays, "PUT", `/overlays/${id}`,
      { unknownField: "ignore me" },
    );
    expect(r.status).toBe(200);
    expect(r.json.id).toBe(id);
  });
});

describe("DELETE /overlays/:id", () => {
  test("removes the overlay", async () => {
    const id = await insertOverlay({});
    const r = await call<{ success: boolean }>(overlays, "DELETE", `/overlays/${id}`);
    expect(r.json.success).toBe(true);
    const remaining = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(remaining).toHaveLength(0);
  });

  test("succeeds (idempotent) on missing id", async () => {
    const r = await call<{ success: boolean }>(overlays, "DELETE", "/overlays/missing");
    expect(r.json.success).toBe(true);
  });
});

describe("PUT /overlays/:id/keyframes", () => {
  test("replaces the keyframes array", async () => {
    const id = await insertOverlay({});
    const r = await call<{ keyframes: string }>(
      overlays, "PUT", `/overlays/${id}/keyframes`,
      { keyframes: [{ time: 0, properties: { x: 0 } }, { time: 5, properties: { x: 100 } }] },
    );
    const parsed = JSON.parse(r.json.keyframes);
    expect(parsed).toHaveLength(2);
    expect(parsed[1].properties.x).toBe(100);
  });

  test("missing keyframes resets to []", async () => {
    const id = await insertOverlay({ keyframes: [{ time: 1, properties: {} }] });
    const r = await call<{ keyframes: string }>(
      overlays, "PUT", `/overlays/${id}/keyframes`, {},
    );
    expect(JSON.parse(r.json.keyframes)).toEqual([]);
  });
});

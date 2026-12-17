import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, db, schema, eq, newId } from "../../__tests__/testHelper";
import { inferComponentId, backfillOverlayComponents } from "../overlayMigration";

describe("inferComponentId (pure)", () => {
  test("text → text.basic", () => {
    expect(inferComponentId("text", null)).toBe("text.basic");
  });

  test("image → image.basic", () => {
    expect(inferComponentId("image", null)).toBe("image.basic");
  });

  test("shape with circle property → shape.circle", () => {
    expect(inferComponentId("shape", JSON.stringify({ shape: "circle" }))).toBe("shape.circle");
  });

  test("shape with rect property → shape.rect", () => {
    expect(inferComponentId("shape", JSON.stringify({ shape: "rect" }))).toBe("shape.rect");
  });

  test("shape with no property → shape.rect (default)", () => {
    expect(inferComponentId("shape", null)).toBe("shape.rect");
    expect(inferComponentId("shape", "{}")).toBe("shape.rect");
  });

  test("malformed JSON → shape.rect (catches and defaults)", () => {
    expect(inferComponentId("shape", "{not json")).toBe("shape.rect");
  });

  test("unknown type → null (skipped by backfill)", () => {
    expect(inferComponentId("video", null)).toBeNull();
    expect(inferComponentId("", null)).toBeNull();
  });
});

describe("backfillOverlayComponents (integration)", () => {
  let projectId: string;
  let trackId: string;

  beforeAll(async () => {
    projectId = await createTestProject("Migration Test");
    trackId = await createTestTrack(projectId, { type: "graphics" });
  });

  afterEach(async () => {
    await db.delete(schema.overlays).where(eq(schema.overlays.trackId, trackId));
  });

  async function insertOverlay(opts: {
    type: string;
    component?: string | null;
    properties?: string;
  }): Promise<string> {
    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.overlays).values({
      id,
      trackId,
      type: opts.type,
      component: opts.component ?? null,
      schemaVersion: opts.component ? 1 : null,
      name: "test",
      startTime: 0,
      endTime: 5,
      properties: opts.properties ?? "{}",
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  test("backfills legacy text overlay", async () => {
    const id = await insertOverlay({ type: "text" });
    const result = await backfillOverlayComponents();

    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.updated).toBeGreaterThanOrEqual(1);

    const [row] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(row.component).toBe("text.basic");
    expect(row.schemaVersion).toBe(1);
  });

  test("backfills legacy shape overlay using properties.shape", async () => {
    const id = await insertOverlay({
      type: "shape",
      properties: JSON.stringify({ shape: "circle" }),
    });
    await backfillOverlayComponents();

    const [row] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(row.component).toBe("shape.circle");
  });

  test("is idempotent - already-set component is untouched", async () => {
    const id = await insertOverlay({ type: "text", component: "callout.circle" });
    const result = await backfillOverlayComponents();

    // Already has component → not scanned (filter is isNull(component))
    expect(result.scanned).toBe(0);
    expect(result.updated).toBe(0);

    const [row] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(row.component).toBe("callout.circle");
  });

  test("skips rows with unknown type (returns null component)", async () => {
    const id = await insertOverlay({ type: "video" });
    const result = await backfillOverlayComponents();

    expect(result.scanned).toBe(1);
    expect(result.updated).toBe(0);

    const [row] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(row.component).toBeNull();
  });
});

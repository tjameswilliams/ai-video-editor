import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, db, schema, eq, newId } from "../../../__tests__/testHelper";
import { overlayTools } from "../overlayOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Overlay CRUD Test");
  trackId = await createTestTrack(projectId, { type: "graphics", name: "Graphics" });
});

afterEach(async () => {
  await db.delete(schema.overlays).where(eq(schema.overlays.trackId, trackId));
});

async function createOverlayRow(opts: {
  component?: string;
  type?: string;
  properties?: Record<string, unknown>;
  startTime?: number;
}): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.overlays).values({
    id,
    trackId,
    type: opts.type || "text",
    component: opts.component || "text.basic",
    schemaVersion: 1,
    name: "Test",
    startTime: opts.startTime ?? 0,
    endTime: (opts.startTime ?? 0) + 5,
    properties: JSON.stringify(opts.properties || { text: "hi", fontSize: 36, color: "#ffffff" }),
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe("update_overlay", () => {
  test("updates position and timing", async () => {
    const id = await createOverlayRow({});
    await overlayTools.update_overlay({
      overlay_id: id, x: 25, y: 75, start_time: 1, end_time: 10,
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(overlay.x).toBe(25);
    expect(overlay.y).toBe(75);
    expect(overlay.startTime).toBe(1);
    expect(overlay.endTime).toBe(10);
  });

  test("merges properties without replacing", async () => {
    const id = await createOverlayRow({
      properties: { text: "Original", fontSize: 24, color: "#ffffff" },
    });

    await overlayTools.update_overlay({
      overlay_id: id, properties: { color: "#000000" },
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    const props = JSON.parse(overlay.properties);
    expect(props.color).toBe("#000000");
    expect(props.text).toBe("Original");
    expect(props.fontSize).toBe(24);
  });
});

describe("delete_overlay", () => {
  test("removes overlay", async () => {
    const id = await createOverlayRow({});
    await overlayTools.delete_overlay({ overlay_id: id }, projectId);
    const overlays = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(overlays).toHaveLength(0);
  });
});

describe("list_overlays", () => {
  test("returns overlays ordered by startTime and exposes component id", async () => {
    await createOverlayRow({ startTime: 10, properties: { text: "C" } });
    await createOverlayRow({ startTime: 1, properties: { text: "A" } });
    await createOverlayRow({ startTime: 5, component: "shape.rect", type: "shape", properties: { shape: "rect" } });

    const result = await overlayTools.list_overlays({}, projectId);
    expect(result.success).toBe(true);
    const overlays = result.result as Array<{ component: string; properties: { text?: string; shape?: string } }>;
    expect(overlays).toHaveLength(3);
    expect(overlays[0].properties.text).toBe("A");
    expect(overlays[1].component).toBe("shape.rect");
    expect(overlays[2].properties.text).toBe("C");
  });
});

describe("set_overlay_animation", () => {
  test("updates animation fields", async () => {
    const id = await createOverlayRow({});
    await overlayTools.set_overlay_animation({
      overlay_id: id,
      enter_animation: "slideUp",
      exit_animation: "slideDown",
      enter_duration: 1.0,
      exit_duration: 0.8,
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
    expect(overlay.enterAnimation).toBe("slideUp");
    expect(overlay.exitAnimation).toBe("slideDown");
    expect(overlay.enterDuration).toBe(1.0);
    expect(overlay.exitDuration).toBe(0.8);
  });
});

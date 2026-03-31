import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestTrack, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { overlayTools } from "../overlayOps";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Overlay Test");
});

afterEach(async () => {
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    await db.delete(schema.overlays).where(eq(schema.overlays.trackId, t.id));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
  }
});

describe("add_text_overlay", () => {
  test("creates text overlay with properties", async () => {
    const result = await overlayTools.add_text_overlay({
      text: "Hello World", font_size: 48, color: "#ff0000",
      start_time: 2, end_time: 8,
    }, projectId);
    expect(result.success).toBe(true);

    const overlayId = (result.result as any).overlayId;
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.type).toBe("text");
    expect(overlay.startTime).toBe(2);
    expect(overlay.endTime).toBe(8);

    const props = JSON.parse(overlay.properties);
    expect(props.text).toBe("Hello World");
    expect(props.fontSize).toBe(48);
    expect(props.color).toBe("#ff0000");
  });

  test("auto-creates graphics track if none exists", async () => {
    await overlayTools.add_text_overlay({ text: "Test" }, projectId);

    const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    const graphicsTracks = tracks.filter((t) => t.type === "graphics");
    expect(graphicsTracks).toHaveLength(1);
    expect(graphicsTracks[0].name).toBe("Graphics");
  });
});

describe("add_shape_overlay", () => {
  test("creates shape overlay", async () => {
    const result = await overlayTools.add_shape_overlay({
      shape: "circle", fill_color: "#00ff00",
    }, projectId);
    expect(result.success).toBe(true);

    const overlayId = (result.result as any).overlayId;
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.type).toBe("shape");
    const props = JSON.parse(overlay.properties);
    expect(props.shape).toBe("circle");
    expect(props.fillColor).toBe("#00ff00");
  });
});

describe("add_image_overlay", () => {
  test("creates image overlay", async () => {
    const result = await overlayTools.add_image_overlay({
      file_path: "logo.png", x: 10, y: 10,
    }, projectId);
    expect(result.success).toBe(true);

    const overlayId = (result.result as any).overlayId;
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.type).toBe("image");
    expect(overlay.x).toBe(10);
    expect(overlay.y).toBe(10);
  });
});

describe("update_overlay", () => {
  test("updates position and timing", async () => {
    const addResult = await overlayTools.add_text_overlay({ text: "Update Me" }, projectId);
    const overlayId = (addResult.result as any).overlayId;

    await overlayTools.update_overlay({
      overlay_id: overlayId, x: 25, y: 75, start_time: 1, end_time: 10,
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.x).toBe(25);
    expect(overlay.y).toBe(75);
    expect(overlay.startTime).toBe(1);
    expect(overlay.endTime).toBe(10);
  });

  test("merges properties without replacing", async () => {
    const addResult = await overlayTools.add_text_overlay({
      text: "Original", font_size: 24, color: "#ffffff",
    }, projectId);
    const overlayId = (addResult.result as any).overlayId;

    await overlayTools.update_overlay({
      overlay_id: overlayId, properties: { color: "#000000" },
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    const props = JSON.parse(overlay.properties);
    expect(props.color).toBe("#000000");
    expect(props.text).toBe("Original");
    expect(props.fontSize).toBe(24);
  });
});

describe("delete_overlay", () => {
  test("removes overlay", async () => {
    const addResult = await overlayTools.add_text_overlay({ text: "Delete" }, projectId);
    const overlayId = (addResult.result as any).overlayId;

    await overlayTools.delete_overlay({ overlay_id: overlayId }, projectId);

    const overlays = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlays).toHaveLength(0);
  });
});

describe("list_overlays", () => {
  test("returns overlays ordered by startTime", async () => {
    await overlayTools.add_text_overlay({ text: "C", start_time: 10 }, projectId);
    await overlayTools.add_text_overlay({ text: "A", start_time: 1 }, projectId);
    await overlayTools.add_text_overlay({ text: "B", start_time: 5 }, projectId);

    const result = await overlayTools.list_overlays({}, projectId);
    expect(result.success).toBe(true);
    const overlays = result.result as any[];
    expect(overlays).toHaveLength(3);
    expect(overlays[0].properties.text).toBe("A");
    expect(overlays[1].properties.text).toBe("B");
    expect(overlays[2].properties.text).toBe("C");
  });
});

describe("set_overlay_animation", () => {
  test("updates animation fields", async () => {
    const addResult = await overlayTools.add_text_overlay({ text: "Animate" }, projectId);
    const overlayId = (addResult.result as any).overlayId;

    await overlayTools.set_overlay_animation({
      overlay_id: overlayId,
      enter_animation: "slideUp",
      exit_animation: "slideDown",
      enter_duration: 1.0,
      exit_duration: 0.8,
    }, projectId);

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.enterAnimation).toBe("slideUp");
    expect(overlay.exitAnimation).toBe("slideDown");
    expect(overlay.enterDuration).toBe(1.0);
    expect(overlay.exitDuration).toBe(0.8);
  });
});

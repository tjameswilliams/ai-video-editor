import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject,
  db,
  schema,
  eq,
} from "../../../__tests__/testHelper";
import { infographicTools } from "../infographicOps";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Infographic Test");
});

afterEach(async () => {
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    await db.delete(schema.overlays).where(eq(schema.overlays.trackId, t.id));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
  }
  await db.delete(schema.annotationSuggestions).where(eq(schema.annotationSuggestions.clipId, "nonexistent"));
});

describe("list_infographic_components", () => {
  test("returns all registered components with schema info", async () => {
    const result = await infographicTools.list_infographic_components({}, projectId);
    expect(result.success).toBe(true);
    const items = result.result as Array<{ id: string; name: string; category: string; props: Record<string, unknown> }>;
    const ids = items.map((i) => i.id);
    expect(ids).toContain("text.basic");
    expect(ids).toContain("shape.rect");
    expect(ids).toContain("shape.circle");
    expect(ids).toContain("image.basic");

    const textBasic = items.find((i) => i.id === "text.basic")!;
    expect(textBasic.category).toBe("legacy");
    expect(textBasic.props).toHaveProperty("text");
    expect(textBasic.props).toHaveProperty("fontSize");
  });

  test("filters by category", async () => {
    const result = await infographicTools.list_infographic_components({ category: "legacy" }, projectId);
    const items = result.result as Array<{ category: string }>;
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(item.category).toBe("legacy");
  });
});

describe("add_infographic", () => {
  test("creates overlay with component id and validated props", async () => {
    const result = await infographicTools.add_infographic({
      component: "text.basic",
      props: { text: "Hi", fontSize: 64, color: "#ff0000" },
      start_time: 1,
      end_time: 4,
      x: 25,
      y: 80,
      width: 50,
      height: 12,
    }, projectId);
    expect(result.success).toBe(true);

    const { overlayId, component, trackId } = result.result as { overlayId: string; component: string; trackId: string };
    expect(component).toBe("text.basic");

    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.type).toBe("text");
    expect(overlay.component).toBe("text.basic");
    expect(overlay.schemaVersion).toBe(1);
    expect(overlay.startTime).toBe(1);
    expect(overlay.endTime).toBe(4);
    expect(overlay.x).toBe(25);

    const props = JSON.parse(overlay.properties);
    expect(props.text).toBe("Hi");
    expect(props.fontSize).toBe(64);
    expect(props.color).toBe("#ff0000");
    // Zod fills defaults so downstream renderers never get undefined.
    expect(props.textAlign).toBe("center");
    expect(props.lineHeight).toBe(1.2);

    // Graphics track was auto-created.
    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.type).toBe("graphics");
  });

  test("rejects unknown component id", async () => {
    const result = await infographicTools.add_infographic({
      component: "not.a.real.component",
      props: {},
      start_time: 0,
    }, projectId);
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain("Unknown component");
  });

  test("rejects invalid props with a structured error", async () => {
    const result = await infographicTools.add_infographic({
      component: "shape.circle",
      props: { fillColor: "#fff", strokeColor: "#000", strokeWidth: -5 },
      start_time: 0,
      end_time: 2,
    }, projectId);
    expect(result.success).toBe(false);
    expect(String(result.result)).toContain("Invalid props");
    expect(String(result.result)).toContain("strokeWidth");
  });

  test("defaults end_time from manifest defaultDuration", async () => {
    const result = await infographicTools.add_infographic({
      component: "text.basic",
      props: { text: "Default end" },
      start_time: 2,
    }, projectId);
    expect(result.success).toBe(true);
    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    // text.basic defaultDuration is 3
    expect(overlay.endTime).toBe(5);
  });

  test("persists shape.circle with correct component + legacy type", async () => {
    const result = await infographicTools.add_infographic({
      component: "shape.circle",
      props: { fillColor: "transparent", strokeColor: "#ff0000", strokeWidth: 4 },
      start_time: 0,
      end_time: 2,
    }, projectId);
    expect(result.success).toBe(true);
    const { overlayId } = result.result as { overlayId: string };
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    expect(overlay.component).toBe("shape.circle");
    expect(overlay.type).toBe("shape"); // legacy column still valid
  });
});

describe("suggest_annotation_position (cache path only - vision calls not exercised)", () => {
  test("returns cached bbox without hitting vision when prior call exists", async () => {
    const clipId = "nonexistent";
    const now = new Date().toISOString();
    const { newId } = await import("../../nanoid");
    const { createHash } = await import("crypto");
    const targetHash = createHash("sha256").update("the red car".trim().toLowerCase()).digest("hex");

    await db.insert(schema.annotationSuggestions).values({
      id: newId(),
      clipId,
      time: 2.0,
      targetHash,
      targetDescription: "the red car",
      x: 40, y: 60, width: 15, height: 20,
      confidence: "medium",
      reasoning: "cached-test",
      createdAt: now,
    });

    const result = await infographicTools.suggest_annotation_position({
      clip_id: clipId,
      time_in_clip: 2.0,
      target_description: "the red car",
    }, projectId);

    expect(result.success).toBe(true);
    const r = result.result as { x: number; y: number; confidence: string; cached: boolean };
    expect(r.cached).toBe(true);
    expect(r.x).toBe(40);
    expect(r.y).toBe(60);
    expect(r.confidence).toBe("medium");
  });

  test("validates required arguments", async () => {
    const result = await infographicTools.suggest_annotation_position({}, projectId);
    expect(result.success).toBe(false);
  });
});

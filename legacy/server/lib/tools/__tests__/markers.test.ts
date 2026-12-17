import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { markerTools } from "../markers";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject();
});

afterEach(async () => {
  await db.delete(schema.markers).where(eq(schema.markers.projectId, projectId));
});

describe("add_marker", () => {
  test("creates a marker with specified values", async () => {
    const result = await markerTools.add_marker({ time: 5.5, name: "Beat Drop", color: "#ff0000" }, projectId);
    expect(result.success).toBe(true);
    const markerId = (result.result as any).markerId;

    const [marker] = await db.select().from(schema.markers).where(eq(schema.markers.id, markerId));
    expect(marker.time).toBe(5.5);
    expect(marker.name).toBe("Beat Drop");
    expect(marker.color).toBe("#ff0000");
    expect(marker.projectId).toBe(projectId);
  });

  test("uses defaults when name/color omitted", async () => {
    const result = await markerTools.add_marker({ time: 1 }, projectId);
    expect(result.success).toBe(true);
    const markerId = (result.result as any).markerId;

    const [marker] = await db.select().from(schema.markers).where(eq(schema.markers.id, markerId));
    expect(marker.name).toBe("Marker");
    expect(marker.color).toBe("#fbbf24");
  });
});

describe("list_markers", () => {
  test("returns markers ordered by time", async () => {
    await markerTools.add_marker({ time: 10, name: "C" }, projectId);
    await markerTools.add_marker({ time: 2, name: "A" }, projectId);
    await markerTools.add_marker({ time: 5, name: "B" }, projectId);

    const result = await markerTools.list_markers({}, projectId);
    expect(result.success).toBe(true);
    const markers = result.result as any[];
    expect(markers).toHaveLength(3);
    expect(markers[0].name).toBe("A");
    expect(markers[1].name).toBe("B");
    expect(markers[2].name).toBe("C");
  });

  test("returns empty array for project with no markers", async () => {
    const emptyProjectId = await createTestProject("Empty");
    const result = await markerTools.list_markers({}, emptyProjectId);
    expect(result.success).toBe(true);
    expect(result.result).toEqual([]);
    await cleanupProject(emptyProjectId);
  });
});

describe("delete_marker", () => {
  test("removes marker from database", async () => {
    const addResult = await markerTools.add_marker({ time: 3, name: "Delete Me" }, projectId);
    const markerId = (addResult.result as any).markerId;

    const deleteResult = await markerTools.delete_marker({ marker_id: markerId }, projectId);
    expect(deleteResult.success).toBe(true);

    const markers = await db.select().from(schema.markers).where(eq(schema.markers.id, markerId));
    expect(markers).toHaveLength(0);
  });
});

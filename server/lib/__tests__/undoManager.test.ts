import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip,
  cleanupProject, db, schema, eq,
} from "../../__tests__/testHelper";
import { generateGroupId, recordAction, undo, redo, getHistory, clearRedoStack } from "../undoManager";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Undo Test");
});

afterEach(async () => {
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    await db.delete(schema.clips).where(eq(schema.clips.trackId, t.id));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, t.id));
  }
});

describe("generateGroupId", () => {
  test("returns unique strings", () => {
    const a = generateGroupId();
    const b = generateGroupId();
    expect(a).not.toBe(b);
    expect(typeof a).toBe("string");
    expect(a.length).toBeGreaterThan(0);
  });
});

describe("recordAction", () => {
  test("stores action in database", async () => {
    const groupId = generateGroupId();
    await recordAction({
      projectId,
      groupId,
      groupLabel: "Test action",
      seq: 0,
      toolName: "test_tool",
      source: "agent",
      beforeState: [{ table: "tracks", id: "t1", row: { id: "t1", name: "old" } }],
      afterState: [{ table: "tracks", id: "t1", row: { id: "t1", name: "new" } }],
    });

    const actions = await db.select().from(schema.undoActions)
      .where(eq(schema.undoActions.projectId, projectId));
    expect(actions).toHaveLength(1);
    expect(actions[0].groupId).toBe(groupId);
    expect(actions[0].toolName).toBe("test_tool");
    expect(actions[0].undone).toBe(0);
  });
});

describe("undo and redo", () => {
  test("undo reverses a track rename", async () => {
    const trackId = await createTestTrack(projectId, { name: "Original" });
    const [beforeRow] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));

    // Simulate rename
    await db.update(schema.tracks).set({ name: "Renamed" }).where(eq(schema.tracks.id, trackId));
    const [afterRow] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));

    const groupId = generateGroupId();
    await recordAction({
      projectId,
      groupId,
      groupLabel: "Rename track",
      seq: 0,
      toolName: "rename_track",
      source: "agent",
      beforeState: [{ table: "tracks", id: trackId, row: beforeRow as unknown as Record<string, unknown> }],
      afterState: [{ table: "tracks", id: trackId, row: afterRow as unknown as Record<string, unknown> }],
    });

    // Undo should restore "Original"
    const undoResult = await undo(projectId);
    expect(undoResult.success).toBe(true);
    expect(undoResult.label).toBe("Rename track");

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.name).toBe("Original");
  });

  test("redo re-applies after undo", async () => {
    const trackId = await createTestTrack(projectId, { name: "Original" });
    const [beforeRow] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));

    await db.update(schema.tracks).set({ name: "Renamed" }).where(eq(schema.tracks.id, trackId));
    const [afterRow] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));

    const groupId = generateGroupId();
    await recordAction({
      projectId, groupId, groupLabel: "Rename", seq: 0, toolName: "rename_track", source: "agent",
      beforeState: [{ table: "tracks", id: trackId, row: beforeRow as unknown as Record<string, unknown> }],
      afterState: [{ table: "tracks", id: trackId, row: afterRow as unknown as Record<string, unknown> }],
    });

    await undo(projectId);
    const redoResult = await redo(projectId);
    expect(redoResult.success).toBe(true);

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    expect(track.name).toBe("Renamed");
  });

  test("undo with nothing to undo returns success=false", async () => {
    const result = await undo(projectId);
    expect(result.success).toBe(false);
  });
});

describe("getHistory", () => {
  test("returns undo and redo stacks", async () => {
    const trackId = await createTestTrack(projectId, { name: "Test" });

    const groupId = generateGroupId();
    await recordAction({
      projectId, groupId, groupLabel: "Action 1", seq: 0, toolName: "test", source: "agent",
      beforeState: [{ table: "tracks", id: trackId, row: { id: trackId, name: "Test" } }],
      afterState: [{ table: "tracks", id: trackId, row: { id: trackId, name: "Modified" } }],
    });

    const history = await getHistory(projectId);
    expect(history.undoStack).toHaveLength(1);
    expect(history.undoStack[0].label).toBe("Action 1");
    expect(history.canUndo).toBe(true);
  });
});

describe("clearRedoStack", () => {
  test("removes undone actions", async () => {
    const trackId = await createTestTrack(projectId, { name: "Test" });
    const [row] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));

    const groupId = generateGroupId();
    await recordAction({
      projectId, groupId, groupLabel: "Action", seq: 0, toolName: "test", source: "agent",
      beforeState: [{ table: "tracks", id: trackId, row: row as unknown as Record<string, unknown> }],
      afterState: [{ table: "tracks", id: trackId, row: { ...(row as unknown as Record<string, unknown>), name: "X" } }],
    });

    await undo(projectId);
    let history = await getHistory(projectId);
    expect(history.redoStack).toHaveLength(1);

    await clearRedoStack(projectId);
    history = await getHistory(projectId);
    expect(history.redoStack).toHaveLength(0);
  });
});

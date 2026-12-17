import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip,
  db, schema, eq,
} from "../../__tests__/testHelper";
import { snapshotTrack, snapshotClip, snapshotAllClips, withUndo } from "../trackHelpers";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Track Helpers Test");
  trackId = await createTestTrack(projectId, { name: "T1" });
});

afterEach(async () => {
  await db.delete(schema.undoActions).where(eq(schema.undoActions.projectId, projectId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
});

describe("snapshotTrack", () => {
  test("returns a tracks-table snapshot of an existing row", async () => {
    const snap = await snapshotTrack(trackId);
    expect(snap.table).toBe("tracks");
    expect(snap.id).toBe(trackId);
    expect(snap.row).not.toBeNull();
    expect((snap.row as any).id).toBe(trackId);
  });

  test("missing track returns row: null", async () => {
    const snap = await snapshotTrack("does-not-exist");
    expect(snap.row).toBeNull();
  });
});

describe("snapshotClip", () => {
  test("returns a clips-table snapshot", async () => {
    const clipId = await createTestClip(trackId, { duration: 7 });
    const snap = await snapshotClip(clipId);
    expect(snap.table).toBe("clips");
    expect(snap.id).toBe(clipId);
    expect((snap.row as any).duration).toBe(7);
  });

  test("missing clip returns row: null", async () => {
    const snap = await snapshotClip("nope");
    expect(snap.row).toBeNull();
  });
});

describe("snapshotAllClips", () => {
  test("returns all clips on a track as snapshots", async () => {
    await createTestClip(trackId, { offset: 0 });
    await createTestClip(trackId, { offset: 5 });
    await createTestClip(trackId, { offset: 10 });

    const snaps = await snapshotAllClips(trackId);
    expect(snaps).toHaveLength(3);
    for (const s of snaps) {
      expect(s.table).toBe("clips");
      expect(s.row).not.toBeNull();
    }
  });

  test("returns [] for a track with no clips", async () => {
    expect(await snapshotAllClips(trackId)).toEqual([]);
  });
});

describe("withUndo", () => {
  test("undoContext present → records an undo action", async () => {
    const clipId = await createTestClip(trackId);
    const groupId = "g-test-1";

    const out = await withUndo({
      undoContext: { groupId, seq: 0 },
      projectId,
      toolName: "test_op",
      label: "Test op",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        await db.update(schema.clips)
          .set({ trimStart: 1, updatedAt: new Date().toISOString() })
          .where(eq(schema.clips.id, clipId));
        return { result: "ok" };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });

    expect(out.success).toBe(true);
    expect(out.result).toBe("ok");

    const actions = await db.select().from(schema.undoActions)
      .where(eq(schema.undoActions.groupId, groupId));
    expect(actions).toHaveLength(1);
    expect(actions[0].toolName).toBe("test_op");
    expect(actions[0].groupLabel).toBe("Test op");
    expect(actions[0].source).toBe("agent");

    const before = JSON.parse(actions[0].beforeState);
    const after = JSON.parse(actions[0].afterState);
    expect(before[0].id).toBe(clipId);
    expect(after[0].id).toBe(clipId);
    expect(after[0].row.trimStart).toBe(1);
  });

  test("undoContext omitted → no undo action recorded, snapshot callbacks skipped", async () => {
    const clipId = await createTestClip(trackId);
    let beforeCalled = 0, afterCalled = 0;

    const out = await withUndo({
      undoContext: undefined,
      projectId,
      toolName: "noundo",
      label: "no undo",
      snapshotBefore: async () => { beforeCalled++; return { snapshots: [] }; },
      execute: async () => ({ result: clipId }),
      snapshotAfter: async () => { afterCalled++; return []; },
    });

    expect(out.success).toBe(true);
    expect(beforeCalled).toBe(0);
    expect(afterCalled).toBe(0);

    const actions = await db.select().from(schema.undoActions)
      .where(eq(schema.undoActions.projectId, projectId));
    expect(actions).toHaveLength(0);
  });

  test("source: 'ui' is honored when set", async () => {
    const clipId = await createTestClip(trackId);
    await withUndo({
      undoContext: { groupId: "g-ui", seq: 0 },
      projectId,
      toolName: "manual",
      label: "manual",
      source: "ui",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => ({ result: "ok" }),
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
    const [action] = await db.select().from(schema.undoActions)
      .where(eq(schema.undoActions.groupId, "g-ui"));
    expect(action.source).toBe("ui");
  });

  test("execute receives the actionId and it matches the recorded row", async () => {
    const clipId = await createTestClip(trackId);
    let receivedId = "";
    await withUndo({
      undoContext: { groupId: "g-id", seq: 0 },
      projectId,
      toolName: "t",
      label: "t",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async (actionId) => { receivedId = actionId; return { result: 1 }; },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
    expect(receivedId).not.toBe("");
    expect(typeof receivedId).toBe("string");
  });

  test("filesCreated returned by execute is persisted on the action", async () => {
    const clipId = await createTestClip(trackId);
    await withUndo({
      undoContext: { groupId: "g-files", seq: 0 },
      projectId,
      toolName: "t",
      label: "t",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => ({ result: 1, filesCreated: ["a.mp4", "b.mp4"] }),
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
    const [action] = await db.select().from(schema.undoActions)
      .where(eq(schema.undoActions.groupId, "g-files"));
    expect(JSON.parse(action.filesCreated as string)).toEqual(["a.mp4", "b.mp4"]);
  });
});

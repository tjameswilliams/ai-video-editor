import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import {
  createTestProject, createTestTrack, createTestClip,
  cleanupProject, db, schema, eq,
} from "../../../__tests__/testHelper";
import { transitionTools } from "../transitionOps";

let projectId: string;
let trackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Transition Test");
  trackId = await createTestTrack(projectId, { name: "Video Track" });
});

afterEach(async () => {
  await db.delete(schema.transitions).where(eq(schema.transitions.trackId, trackId));
  await db.delete(schema.clips).where(eq(schema.clips.trackId, trackId));
});

describe("add_transition", () => {
  test("creates transition between two clips", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });

    const result = await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB, type: "wipeLeft", duration: 0.5,
    }, projectId);
    expect(result.success).toBe(true);

    const transitionId = (result.result as any).transitionId;
    const [transition] = await db.select().from(schema.transitions).where(eq(schema.transitions.id, transitionId));
    expect(transition.type).toBe("wipeLeft");
    expect(transition.duration).toBe(0.5);
    expect(transition.trackId).toBe(trackId);
  });

  test("returns error when clips are on different tracks", async () => {
    const track2 = await createTestTrack(projectId, { name: "Track 2" });
    const clipA = await createTestClip(trackId);
    const clipB = await createTestClip(track2);

    const result = await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB,
    }, projectId);
    expect(result.success).toBe(false);
    expect(result.result).toContain("same track");

    await db.delete(schema.clips).where(eq(schema.clips.trackId, track2));
    await db.delete(schema.tracks).where(eq(schema.tracks.id, track2));
  });

  test("updates existing transition instead of creating duplicate", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });

    await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB, type: "crossfade", duration: 1.0,
    }, projectId);

    const result = await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB, type: "wipeRight", duration: 0.8,
    }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).updated).toBe(true);

    const transitions = await db.select().from(schema.transitions).where(eq(schema.transitions.trackId, trackId));
    expect(transitions).toHaveLength(1);
    expect(transitions[0].type).toBe("wipeRight");
    expect(transitions[0].duration).toBe(0.8);
  });
});

describe("update_transition", () => {
  test("updates type, duration, and easing", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });
    const addResult = await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB,
    }, projectId);
    const transitionId = (addResult.result as any).transitionId;

    await transitionTools.update_transition({
      transition_id: transitionId, type: "zoomIn", duration: 2.0, easing: "ease-in-out",
    }, projectId);

    const [transition] = await db.select().from(schema.transitions).where(eq(schema.transitions.id, transitionId));
    expect(transition.type).toBe("zoomIn");
    expect(transition.duration).toBe(2.0);
    expect(transition.easing).toBe("ease-in-out");
  });
});

describe("delete_transition", () => {
  test("removes transition", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });
    const addResult = await transitionTools.add_transition({
      clip_a_id: clipA, clip_b_id: clipB,
    }, projectId);
    const transitionId = (addResult.result as any).transitionId;

    await transitionTools.delete_transition({ transition_id: transitionId }, projectId);

    const transitions = await db.select().from(schema.transitions).where(eq(schema.transitions.id, transitionId));
    expect(transitions).toHaveLength(0);
  });
});

describe("list_transitions", () => {
  test("returns all transitions for project", async () => {
    const clipA = await createTestClip(trackId, { offset: 0 });
    const clipB = await createTestClip(trackId, { offset: 5 });
    const clipC = await createTestClip(trackId, { offset: 10 });

    await transitionTools.add_transition({ clip_a_id: clipA, clip_b_id: clipB }, projectId);
    await transitionTools.add_transition({ clip_a_id: clipB, clip_b_id: clipC }, projectId);

    const result = await transitionTools.list_transitions({}, projectId);
    expect(result.success).toBe(true);
    expect(result.result as any[]).toHaveLength(2);
  });
});

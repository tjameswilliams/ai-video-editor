import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as nanoidModule from "../nanoid";
import { cloneProject } from "../cloneProject";
import { db, schema } from "../../db/client";

const NOW = "2026-01-01T00:00:00.000Z";

async function wipe() {
  // Children cascade from projects, but wipe explicitly for determinism.
  await db.delete(schema.overlays);
  await db.delete(schema.clips);
  await db.delete(schema.tracks);
  await db.delete(schema.projects);
}

async function seedProject(id: string) {
  await db.insert(schema.projects).values({
    id, name: "Source", createdAt: NOW, updatedAt: NOW,
  });
  await db.insert(schema.tracks).values([
    { id: `${id}-t1`, projectId: id, name: "V1", type: "video", createdAt: NOW, updatedAt: NOW },
    { id: `${id}-t2`, projectId: id, name: "A1", type: "audio", createdAt: NOW, updatedAt: NOW },
  ]);
  await db.insert(schema.clips).values([
    { id: `${id}-c1`, trackId: `${id}-t1`, type: "video", filePath: "missing-1.mp4", fileName: "1.mp4", createdAt: NOW, updatedAt: NOW },
    { id: `${id}-c2`, trackId: `${id}-t2`, type: "audio", filePath: "missing-2.wav", fileName: "2.wav", createdAt: NOW, updatedAt: NOW },
  ]);
  await db.insert(schema.overlays).values({
    id: `${id}-o1`, trackId: `${id}-t1`, type: "shape", properties: "{}", createdAt: NOW, updatedAt: NOW,
  });
}

beforeEach(wipe);
afterEach(() => { /* spies restored per-test */ });

describe("cloneProject", () => {
  test("deep-clones tracks, clips and overlays into a new project", async () => {
    await seedProject("p1");

    const { newProjectId, counts } = await cloneProject("p1", "My Copy");

    expect(counts.tracks).toBe(2);
    expect(counts.clips).toBe(2);
    expect(counts.overlays).toBe(1);

    // New project exists with the requested name.
    const [proj] = await db.select().from(schema.projects).where(eq(schema.projects.id, newProjectId));
    expect(proj?.name).toBe("My Copy");

    // Children are re-parented under the new project / new track ids.
    const newTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, newProjectId));
    expect(newTracks).toHaveLength(2);
    const newTrackIds = newTracks.map((t: { id: string }) => t.id);
    const newClips = await db.select().from(schema.clips);
    const clonedClips = newClips.filter((c: { trackId: string }) => newTrackIds.includes(c.trackId));
    expect(clonedClips).toHaveLength(2);

    // Source project is untouched.
    const srcTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, "p1"));
    expect(srcTracks).toHaveLength(2);
  });

  test("rolls back completely when an insert fails mid-clone (no ghost project)", async () => {
    await seedProject("p1");

    // Force every generated id to collide → the second track insert violates
    // the primary-key constraint inside the transaction.
    const spy = spyOn(nanoidModule, "newId").mockReturnValue("dup");
    try {
      await expect(cloneProject("p1")).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    // The partially-inserted project row must have been rolled back.
    const ghost = await db.select().from(schema.projects).where(eq(schema.projects.id, "dup"));
    expect(ghost).toHaveLength(0);

    // Only the original project remains.
    const all = await db.select().from(schema.projects);
    expect(all.map((p: { id: string }) => p.id)).toEqual(["p1"]);
  });
});

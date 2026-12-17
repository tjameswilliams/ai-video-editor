import { describe, test, expect, beforeEach } from "bun:test";
import { isValidEasing, validateRegion, getEffectiveDur } from "../zoomValidation";
import { db, schema } from "../../db/client";

const NOW = "2026-01-01T00:00:00.000Z";

async function seedClip(clipId: string, duration = 10) {
  await db.insert(schema.projects).values({ id: "p1", name: "P", createdAt: NOW, updatedAt: NOW });
  await db.insert(schema.tracks).values({ id: "t1", projectId: "p1", name: "V", type: "video", createdAt: NOW, updatedAt: NOW });
  await db.insert(schema.clips).values({
    id: clipId, trackId: "t1", type: "video", filePath: "x.mp4", fileName: "x.mp4",
    duration, trimStart: 0, trimEnd: duration, createdAt: NOW, updatedAt: NOW,
  });
}

beforeEach(async () => {
  await db.delete(schema.clipZooms);
  await db.delete(schema.clips);
  await db.delete(schema.tracks);
  await db.delete(schema.projects);
});

describe("isValidEasing", () => {
  test("accepts the four supported curves", () => {
    for (const e of ["linear", "easeIn", "easeOut", "easeInOut"]) expect(isValidEasing(e)).toBe(true);
  });
  test("rejects anything else", () => {
    expect(isValidEasing("bounce")).toBe(false);
    expect(isValidEasing(null)).toBe(false);
    expect(isValidEasing(3)).toBe(false);
  });
});

describe("validateRegion", () => {
  test("rejects a non-positive span", async () => {
    await seedClip("c1");
    expect(await validateRegion("c1", { startTime: 3, endTime: 1, transitionIn: 0, transitionOut: 0 }))
      .toBe("endTime must be greater than startTime");
  });

  test("rejects a region too short for its transitions", async () => {
    await seedClip("c1");
    const err = await validateRegion("c1", { startTime: 0, endTime: 0.2, transitionIn: 0.2, transitionOut: 0.2 });
    expect(err).toContain("too short");
  });

  test("rejects a region past the clip duration", async () => {
    await seedClip("c1", 5);
    const err = await validateRegion("c1", { startTime: 4, endTime: 9, transitionIn: 0, transitionOut: 0 });
    expect(err).toContain("within clip duration");
  });

  test("reports a missing clip", async () => {
    expect(await validateRegion("nope", { startTime: 0, endTime: 1, transitionIn: 0, transitionOut: 0 }))
      .toBe("clip not found");
  });

  test("detects overlap with an existing region, but excludes self", async () => {
    await seedClip("c1");
    await db.insert(schema.clipZooms).values({
      id: "z1", clipId: "c1", startTime: 2, endTime: 4, targetX: 50, targetY: 50, scale: 1.5,
      createdAt: NOW, updatedAt: NOW,
    });
    // Overlaps z1 → error.
    const overlap = await validateRegion("c1", { startTime: 3, endTime: 5, transitionIn: 0, transitionOut: 0 });
    expect(overlap).toContain("overlaps");
    // Same span but excluding z1 (an update to itself) → valid.
    const selfUpdate = await validateRegion("c1", { startTime: 3, endTime: 5, transitionIn: 0, transitionOut: 0 }, "z1");
    expect(selfUpdate).toBeNull();
  });

  test("accepts a valid in-bounds non-overlapping region", async () => {
    await seedClip("c1");
    expect(await validateRegion("c1", { startTime: 1, endTime: 3, transitionIn: 0.2, transitionOut: 0.2 }))
      .toBeNull();
  });

  test("getEffectiveDur returns null for a missing clip", async () => {
    expect(await getEffectiveDur("ghost")).toBeNull();
  });
});

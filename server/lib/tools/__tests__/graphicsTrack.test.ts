import { describe, test, expect, beforeAll } from "bun:test";
import {
  createTestProject,
  createTestTrack,
  db,
  schema,
  eq,
} from "../../../__tests__/testHelper";
import { resolveGraphicsTrack } from "../graphicsTrack";

let projectId: string;
let otherProjectId: string;
let existingGraphicsTrackId: string;
let videoTrackId: string;

beforeAll(async () => {
  projectId = await createTestProject("Graphics Track Test");
  otherProjectId = await createTestProject("Graphics Track Other");
  existingGraphicsTrackId = await createTestTrack(projectId, {
    type: "graphics",
    name: "Graphics",
  });
  videoTrackId = await createTestTrack(projectId, {
    type: "video",
    name: "Video",
  });
});

describe("resolveGraphicsTrack", () => {
  test("accepts a valid graphics track_id as-is", async () => {
    const r = await resolveGraphicsTrack(projectId, existingGraphicsTrackId);
    expect(r.trackId).toBe(existingGraphicsTrackId);
    expect(r.acceptedRequested).toBe(true);
    expect(r.reroutedReason).toBeUndefined();
  });

  test("reroutes when track_id points at a video track", async () => {
    // The user-reported bug: LLM creates a track named "Infographics" with
    // type=video, then inserts overlays there — preview and list_overlays
    // silently hide them. We reroute to the real graphics track instead.
    const r = await resolveGraphicsTrack(projectId, videoTrackId);
    expect(r.trackId).toBe(existingGraphicsTrackId);
    expect(r.acceptedRequested).toBe(false);
    expect(r.reroutedReason).toContain(`"video"`);
    expect(r.reroutedReason).toContain("hidden in the preview");
  });

  test("reroutes when track_id does not exist", async () => {
    const r = await resolveGraphicsTrack(projectId, "does-not-exist");
    expect(r.trackId).toBe(existingGraphicsTrackId);
    expect(r.acceptedRequested).toBe(false);
    expect(r.reroutedReason).toContain("does not exist");
  });

  test("reroutes when track_id belongs to another project", async () => {
    const otherGraphicsTrackId = await createTestTrack(otherProjectId, {
      type: "graphics",
      name: "Other Graphics",
    });
    const r = await resolveGraphicsTrack(projectId, otherGraphicsTrackId);
    expect(r.trackId).toBe(existingGraphicsTrackId);
    expect(r.acceptedRequested).toBe(false);
    expect(r.reroutedReason).toContain("different project");
  });

  test("returns existing graphics track when no track_id is passed", async () => {
    const r = await resolveGraphicsTrack(projectId);
    expect(r.trackId).toBe(existingGraphicsTrackId);
    expect(r.acceptedRequested).toBe(true);
  });

  test("creates a graphics track when the project has none", async () => {
    const freshProjectId = await createTestProject("Graphics Track Fresh");
    const r = await resolveGraphicsTrack(freshProjectId);
    expect(r.trackId).toBeTruthy();
    expect(r.acceptedRequested).toBe(true);

    const [created] = await db
      .select()
      .from(schema.tracks)
      .where(eq(schema.tracks.id, r.trackId));
    expect(created.type).toBe("graphics");
    expect(created.projectId).toBe(freshProjectId);
  });
});

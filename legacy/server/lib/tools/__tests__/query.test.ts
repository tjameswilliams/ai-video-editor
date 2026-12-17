import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createTestProject, createTestTrack, createTestClip, cleanupProject } from "../../../__tests__/testHelper";
import { queryTools } from "../query";

let projectId: string;
let trackId: string;
let clipId: string;

beforeAll(async () => {
  projectId = await createTestProject("Query Test Project");
  trackId = await createTestTrack(projectId, { name: "Main Video", type: "video" });
  clipId = await createTestClip(trackId, {
    fileName: "intro.mp4",
    duration: 30,
    trimEnd: 30,
    offset: 0,
  });
});

afterAll(async () => {
  await cleanupProject(projectId);
});

describe("get_project_status", () => {
  test("returns project info with tracks and clips", async () => {
    const result = await queryTools.get_project_status({}, projectId);
    expect(result.success).toBe(true);

    const data = result.result as any;
    expect(data.project.name).toBe("Query Test Project");
    expect(data.tracks).toHaveLength(1);
    expect(data.tracks[0].name).toBe("Main Video");
    expect(data.tracks[0].clips).toHaveLength(1);
    expect(data.tracks[0].clips[0].fileName).toBe("intro.mp4");
  });

  test("returns error for non-existent project", async () => {
    const result = await queryTools.get_project_status({}, "nonexistent");
    expect(result.success).toBe(false);
  });
});

describe("get_clip_info", () => {
  test("returns full clip data", async () => {
    const result = await queryTools.get_clip_info({ clip_id: clipId }, projectId);
    expect(result.success).toBe(true);
    const clip = result.result as any;
    expect(clip.fileName).toBe("intro.mp4");
    expect(clip.duration).toBe(30);
    expect(clip.trackId).toBe(trackId);
  });

  test("returns error for non-existent clip", async () => {
    const result = await queryTools.get_clip_info({ clip_id: "nonexistent" }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("get_timeline_overview", () => {
  test("returns formatted text with track/clip layout", async () => {
    const result = await queryTools.get_timeline_overview({}, projectId);
    expect(result.success).toBe(true);
    const text = result.result as string;
    expect(text).toContain("Main Video");
    expect(text).toContain("intro.mp4");
  });

  test("shows (empty) for tracks with no clips", async () => {
    const emptyProjectId = await createTestProject("Empty Timeline");
    await createTestTrack(emptyProjectId, { name: "Empty Track" });

    const result = await queryTools.get_timeline_overview({}, emptyProjectId);
    expect(result.success).toBe(true);
    expect(result.result as string).toContain("(empty)");

    await cleanupProject(emptyProjectId);
  });
});

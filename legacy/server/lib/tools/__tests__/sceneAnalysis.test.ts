import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { writeFileSync, rmSync } from "fs";
import { createTestProject, cleanupProject } from "../../../__tests__/testHelper";
import { registerUploadAsset } from "../../assetRegistry";
import { ensureUploadsDir, resolveUploadPath } from "../../uploadPaths";
import { resolveDescribableAsset } from "../sceneAnalysis";

let projectId: string;
let assetId: string;
const stored = `describe_test_${Date.now()}.mp4`;
const loose = `export_describe_test_${Date.now()}.mp4`;

beforeAll(async () => {
  projectId = await createTestProject("Describe Asset Frame Test");
  const row = await registerUploadAsset({ projectId, storedName: stored, fileName: "interview.mp4", fileSize: 1 });
  assetId = row!.id;
  ensureUploadsDir();
  writeFileSync(resolveUploadPath(loose)!, "x");
});

afterAll(async () => {
  rmSync(resolveUploadPath(loose)!, { force: true });
  await cleanupProject(projectId);
});

describe("resolveDescribableAsset", () => {
  test("resolves by asset id", async () => {
    expect((await resolveDescribableAsset(assetId, projectId))?.id).toBe(assetId);
  });

  test("resolves a stored filename, display name, or uploads URL to the asset", async () => {
    expect((await resolveDescribableAsset(stored, projectId))?.id).toBe(assetId);
    expect((await resolveDescribableAsset("interview.mp4", projectId))?.id).toBe(assetId);
    expect((await resolveDescribableAsset(`/api/uploads/${stored}`, projectId))?.id).toBe(assetId);
  });

  test("falls back to an uploads file with no asset row (exports)", async () => {
    const hit = await resolveDescribableAsset(loose, projectId);
    expect(hit).toMatchObject({ type: "video", filePath: loose, duration: null });
  });

  test("rejects unknown refs, traversal, and non-media files", async () => {
    expect(await resolveDescribableAsset("nope", projectId)).toBeNull();
    expect(await resolveDescribableAsset("../data.db", projectId)).toBeNull();
    expect(await resolveDescribableAsset("../../etc/hosts.png", projectId)).toBeNull();
  });
});

import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, createTestAsset, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { assetTools } from "../assets";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Asset Test Project");
});

afterEach(async () => {
  await db.delete(schema.assetEmbeddings);
  await db.delete(schema.assets).where(eq(schema.assets.projectId, projectId));
});

describe("list_assets", () => {
  test("returns all assets for a project", async () => {
    await createTestAsset(projectId, { type: "image", prompt: "sunset" });
    await createTestAsset(projectId, { type: "video", prompt: "walking" });
    await createTestAsset(projectId, { type: "tts", prompt: "hello world" });

    const result = await assetTools.list_assets({}, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(3);
  });

  test("filters by type", async () => {
    await createTestAsset(projectId, { type: "image", prompt: "img1" });
    await createTestAsset(projectId, { type: "video", prompt: "vid1" });
    await createTestAsset(projectId, { type: "image", prompt: "img2" });

    const result = await assetTools.list_assets({ type: "image" }, projectId);
    expect(result.success).toBe(true);
    const assets = (result.result as any).assets;
    expect(assets).toHaveLength(2);
    expect(assets.every((a: any) => a.type === "image")).toBe(true);
  });

  test("filters favorites only", async () => {
    await createTestAsset(projectId, { prompt: "fav", favorite: 1 });
    await createTestAsset(projectId, { prompt: "normal", favorite: 0 });

    const result = await assetTools.list_assets({ favorite_only: true }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(1);
    expect((result.result as any).assets[0].prompt).toContain("fav");
  });

  test("returns empty array for project with no assets", async () => {
    const emptyProject = await createTestProject("Empty");
    const result = await assetTools.list_assets({}, emptyProject);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(0);
    await cleanupProject(emptyProject);
  });

  test("respects limit parameter", async () => {
    for (let i = 0; i < 5; i++) {
      await createTestAsset(projectId, { prompt: `asset ${i}` });
    }

    const result = await assetTools.list_assets({ limit: 2 }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets.length).toBeLessThanOrEqual(2);
  });
});

describe("search_assets", () => {
  test("finds assets by prompt text", async () => {
    await createTestAsset(projectId, { prompt: "cyberpunk cityscape at night" });
    await createTestAsset(projectId, { prompt: "sunny beach day" });

    const result = await assetTools.search_assets({ query: "cyberpunk" }, projectId);
    expect(result.success).toBe(true);
    const assets = (result.result as any).assets;
    expect(assets).toHaveLength(1);
    expect(assets[0].prompt).toContain("cyberpunk");
  });

  test("searches case-insensitively", async () => {
    await createTestAsset(projectId, { prompt: "Golden Hour Sky" });

    const result = await assetTools.search_assets({ query: "golden hour" }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(1);
  });

  test("searches tags", async () => {
    await createTestAsset(projectId, { prompt: "a photo", tags: JSON.stringify(["landscape", "nature"]) });

    const result = await assetTools.search_assets({ query: "landscape" }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(1);
  });

  test("returns empty for no matches", async () => {
    await createTestAsset(projectId, { prompt: "a cat" });

    const result = await assetTools.search_assets({ query: "xyznonexistent" }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(0);
  });

  test("filters by type in search", async () => {
    await createTestAsset(projectId, { type: "image", prompt: "sunset over mountains" });
    await createTestAsset(projectId, { type: "video", prompt: "sunset timelapse" });

    const result = await assetTools.search_assets({ query: "sunset", type: "video" }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).assets).toHaveLength(1);
    expect((result.result as any).assets[0].type).toBe("video");
  });
});

describe("get_asset_info", () => {
  test("returns full asset details", async () => {
    const assetId = await createTestAsset(projectId, {
      type: "image",
      prompt: "a detailed prompt",
      negativePrompt: "blurry",
      seed: 42,
      workflowName: "SDXL T2I",
      generationTool: "generate_image",
      generationParams: JSON.stringify({ width: 1024, height: 768 }),
      tags: JSON.stringify(["landscape"]),
    });

    const result = await assetTools.get_asset_info({ asset_id: assetId }, projectId);
    expect(result.success).toBe(true);
    const asset = result.result as any;
    expect(asset.id).toBe(assetId);
    expect(asset.prompt).toBe("a detailed prompt");
    expect(asset.negativePrompt).toBe("blurry");
    expect(asset.seed).toBe(42);
    expect(asset.workflowName).toBe("SDXL T2I");
    expect(asset.generationParams).toEqual({ width: 1024, height: 768 });
    expect(asset.tags).toEqual(["landscape"]);
  });

  test("returns error for non-existent asset", async () => {
    const result = await assetTools.get_asset_info({ asset_id: "nonexistent" }, projectId);
    expect(result.success).toBe(false);
  });

  test("returns error for asset in different project", async () => {
    const otherProject = await createTestProject("Other");
    const assetId = await createTestAsset(otherProject, { prompt: "secret" });

    const result = await assetTools.get_asset_info({ asset_id: assetId }, projectId);
    expect(result.success).toBe(false);
    await cleanupProject(otherProject);
  });
});

describe("tag_asset", () => {
  test("sets tags on an asset", async () => {
    const assetId = await createTestAsset(projectId, { prompt: "taggable" });

    const result = await assetTools.tag_asset({ asset_id: assetId, tags: ["nature", "landscape"] }, projectId);
    expect(result.success).toBe(true);
    expect((result.result as any).tags).toEqual(["nature", "landscape"]);

    const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, assetId));
    expect(JSON.parse(asset.tags || "[]")).toEqual(["nature", "landscape"]);
  });

  test("replaces existing tags", async () => {
    const assetId = await createTestAsset(projectId, { tags: JSON.stringify(["old"]) });

    await assetTools.tag_asset({ asset_id: assetId, tags: ["new1", "new2"] }, projectId);
    const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, assetId));
    expect(JSON.parse(asset.tags || "[]")).toEqual(["new1", "new2"]);
  });

  test("returns error for non-existent asset", async () => {
    const result = await assetTools.tag_asset({ asset_id: "nonexistent", tags: ["test"] }, projectId);
    expect(result.success).toBe(false);
  });
});

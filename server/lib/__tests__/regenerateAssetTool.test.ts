import { describe, test, expect, beforeEach } from "bun:test";
import { isRegeneratable, REGENERATABLE_TOOLS, regenerateAsset } from "../regenerateAsset";
import { db, schema } from "../../db/client";

describe("isRegeneratable", () => {
  test("accepts the prompt/workflow-driven generators", () => {
    for (const tool of ["generate_video", "generate_image", "generate_tts", "generate_audio", "run_fflf_workflow"]) {
      expect(isRegeneratable(tool)).toBe(true);
    }
  });

  test("rejects extract_last_frame (a clip op, not a generator)", () => {
    expect(isRegeneratable("extract_last_frame")).toBe(false);
    expect(REGENERATABLE_TOOLS.has("extract_last_frame")).toBe(false);
  });

  test("rejects null / unknown tools", () => {
    expect(isRegeneratable(null)).toBe(false);
    expect(isRegeneratable(undefined)).toBe(false);
    expect(isRegeneratable("something_else")).toBe(false);
  });
});

describe("regenerateAsset - unsupported tool", () => {
  const NOW = "2026-01-01T00:00:00.000Z";

  beforeEach(async () => {
    await db.delete(schema.assets);
    await db.delete(schema.projects);
    await db.insert(schema.projects).values({ id: "p1", name: "P", createdAt: NOW, updatedAt: NOW });
  });

  test("returns a clean 'not supported' error for extract_last_frame instead of the old stub message", async () => {
    await db.insert(schema.assets).values({
      id: "a1", projectId: "p1", type: "image", filePath: "x.png", fileName: "x.png",
      generationTool: "extract_last_frame", createdAt: NOW, updatedAt: NOW,
    });

    const out = await regenerateAsset("p1", "a1", {});
    expect(out.success).toBe(false);
    expect(out.error).toBe("Regeneration not supported for tool: extract_last_frame");
    // The confusing "use the extract_last_frame tool from chat" stub is gone.
    expect(out.error).not.toContain("from chat with the source clip");
  });
});

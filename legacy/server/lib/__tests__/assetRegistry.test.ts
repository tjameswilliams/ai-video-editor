import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createTestProject, cleanupProject, db, schema, eq } from "../../__tests__/testHelper";
import { registerUploadAsset, assetTypeForFileName } from "../assetRegistry";
import { subscribeAppEvents, publishAppEvent, type AppEvent } from "../appEvents";
import { persistUserMessage } from "../chatPersistence";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Asset Registry Test");
});

afterAll(async () => {
  await cleanupProject(projectId);
});

describe("assetTypeForFileName", () => {
  test("classifies by extension", () => {
    expect(assetTypeForFileName("ref.PNG")).toBe("image");
    expect(assetTypeForFileName("take1.mov")).toBe("video");
    expect(assetTypeForFileName("vo.m4a")).toBe("audio");
    expect(assetTypeForFileName("notes.pdf")).toBeNull();
  });
});

describe("registerUploadAsset", () => {
  test("inserts an asset row and publishes asset_created", async () => {
    const seen: AppEvent[] = [];
    const unsub = subscribeAppEvents((ev) => seen.push(ev));
    try {
      const result = await registerUploadAsset({
        projectId, storedName: "abc123.png", fileName: "reference.png", fileSize: 42,
      });
      expect(result).not.toBeNull();
      expect(result!.type).toBe("image");

      const [row] = await db.select().from(schema.assets).where(eq(schema.assets.id, result!.id));
      expect(row.projectId).toBe(projectId);
      expect(row.filePath).toBe("abc123.png");
      expect(row.fileName).toBe("reference.png");
      expect(row.generationTool).toBe("user_upload");
      expect(row.fileSize).toBe(42);

      expect(seen).toEqual([{ type: "asset_created", projectId, assetId: result!.id }]);
    } finally {
      unsub();
    }
  });

  test("skips file types the library does not track", async () => {
    const seen: AppEvent[] = [];
    const unsub = subscribeAppEvents((ev) => seen.push(ev));
    try {
      const result = await registerUploadAsset({
        projectId, storedName: "doc.pdf", fileName: "brief.pdf", fileSize: 10,
      });
      expect(result).toBeNull();
      expect(seen).toEqual([]);
    } finally {
      unsub();
    }
  });
});

describe("appEvents", () => {
  test("unsubscribe stops delivery", () => {
    const seen: AppEvent[] = [];
    const unsub = subscribeAppEvents((ev) => seen.push(ev));
    publishAppEvent({ type: "folders_changed" });
    unsub();
    publishAppEvent({ type: "folders_changed" });
    expect(seen).toHaveLength(1);
  });
});

describe("persistUserMessage attachments", () => {
  test("round-trips attachments as JSON on the row", async () => {
    const id = `att-test-${Date.now()}`;
    const attachments = [{ url: "/api/uploads/abc123.png", name: "reference.png", type: "image/png" }];
    await persistUserMessage({ scope: "project", id: projectId }, { id, content: "look at this", attachments });
    const [row] = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.id, id));
    expect(row.attachments).toBe(JSON.stringify(attachments));
    await db.delete(schema.chatMessages).where(eq(schema.chatMessages.id, id));
  });
});

import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, and, desc } from "drizzle-orm";
import { searchAssetsSemantic } from "../lib/assetEmbeddings";
import { getFilePath } from "../lib/video";
import { existsSync, unlinkSync } from "fs";
import { getAssetForClip, getAssetForOverlay } from "../lib/assetProvenance";
import { regenerateAsset } from "../lib/regenerateAsset";
import { describeImage, setCachedImageDescription } from "../lib/vision";

const app = new Hono();

// Look up the originating generated asset for a focused clip or overlay.
// Returns 404 with a clear shape when the focused item is a user upload (i.e.
// has no matching generated asset row), so the client can hide the UI cleanly.
app.get("/assets/provenance", async (c) => {
  const projectId = c.req.query("projectId");
  const clipId = c.req.query("clipId");
  const overlayId = c.req.query("overlayId");
  if (!projectId) return c.json({ error: "projectId required" }, 400);
  if (!clipId && !overlayId) return c.json({ error: "clipId or overlayId required" }, 400);

  if (clipId) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return c.json({ error: "Clip not found" }, 404);
    const provenance = await getAssetForClip(projectId, clip);
    if (!provenance) return c.json({ provenance: null });
    return c.json({ provenance });
  }
  const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId!));
  if (!overlay) return c.json({ error: "Overlay not found" }, 404);
  const provenance = await getAssetForOverlay(projectId, overlay);
  if (!provenance) return c.json({ provenance: null });
  return c.json({ provenance });
});

// Re-run the original generator for an asset and overwrite the file in place.
// Body: { prompt?, negativePrompt?, seed?, workflowId?, params? }. Any omitted
// override falls back to the value stored on the asset row.
app.post("/assets/:id/regenerate", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const projectId = body.projectId as string | undefined;
  if (!projectId) return c.json({ error: "projectId required in body" }, 400);

  const outcome = await regenerateAsset(projectId, id, {
    prompt: typeof body.prompt === "string" ? body.prompt : undefined,
    negativePrompt: typeof body.negativePrompt === "string" ? body.negativePrompt : undefined,
    seed: typeof body.seed === "number" ? body.seed : undefined,
    workflowId: typeof body.workflowId === "string" ? body.workflowId : undefined,
    params: body.params && typeof body.params === "object" ? body.params : undefined,
  });

  if (!outcome.success) return c.json({ error: outcome.error || "Regeneration failed" }, 400);
  return c.json({ success: true, asset: outcome.asset });
});

// Re-run the vision-language model against an image asset and overwrite its
// `description` field. Optional `prompt` body field steers the describe (e.g.
// "list every object" / "focus on colors"); omitted = generic 2-3 sentence
// summary, same as the auto-describe-on-upload path.
app.post("/assets/:id/describe", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const prompt = typeof body?.prompt === "string" ? body.prompt : undefined;

  const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  if (!asset) return c.json({ error: "Asset not found" }, 404);
  if (asset.type !== "image") return c.json({ error: "Asset is not an image" }, 400);

  const fullPath = getFilePath(asset.filePath);
  if (!existsSync(fullPath)) return c.json({ error: "Asset file missing on disk" }, 404);

  try {
    const description = await describeImage(fullPath, asset.fileName, prompt);
    await db
      .update(schema.assets)
      .set({ description, updatedAt: new Date().toISOString() })
      .where(eq(schema.assets.id, id));
    setCachedImageDescription(asset.filePath, description);
    const [updated] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
    return c.json(updated);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

// Stripped list-view shape - `executed_workflow_json` can be 5–50KB per row
// and is only needed when inspecting a single asset, so we exclude it from
// list/search responses to keep the payload light.
function stripWorkflowJson<T extends { executedWorkflowJson?: string | null }>(asset: T): Omit<T, "executedWorkflowJson"> {
  const { executedWorkflowJson: _unused, ...rest } = asset;
  return rest;
}

// List assets for a project
app.get("/assets", async (c) => {
  const projectId = c.req.query("projectId");
  if (!projectId) return c.json({ error: "projectId required" }, 400);

  const type = c.req.query("type");
  const limit = Math.min(parseInt(c.req.query("limit") || "50"), 100);
  const offset = parseInt(c.req.query("offset") || "0");

  let rows = await db.select().from(schema.assets)
    .where(eq(schema.assets.projectId, projectId))
    .orderBy(desc(schema.assets.createdAt))
    .limit(limit)
    .offset(offset);

  if (type) rows = rows.filter((a) => a.type === type);

  return c.json(rows.map(stripWorkflowJson));
});

// Get single asset
app.get("/assets/:id", async (c) => {
  const id = c.req.param("id");
  const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  if (!asset) return c.json({ error: "Asset not found" }, 404);
  return c.json(asset);
});

// Text search
app.get("/assets/search", async (c) => {
  const projectId = c.req.query("projectId");
  if (!projectId) return c.json({ error: "projectId required" }, 400);

  const q = (c.req.query("q") || "").toLowerCase();
  const type = c.req.query("type");

  const rows = await db.select().from(schema.assets)
    .where(eq(schema.assets.projectId, projectId))
    .orderBy(desc(schema.assets.createdAt));

  const matches = rows.filter((a) => {
    if (type && a.type !== type) return false;
    const searchable = [a.prompt, a.fileName, a.tags, a.workflowName]
      .filter(Boolean).join(" ").toLowerCase();
    return searchable.includes(q);
  });

  return c.json(matches.map(stripWorkflowJson));
});

// Semantic search
app.post("/assets/search-semantic", async (c) => {
  const body = await c.req.json();
  const { projectId, query, topK, type } = body;
  if (!projectId || !query) return c.json({ error: "projectId and query required" }, 400);

  const results = await searchAssetsSemantic(projectId, query, { type, topK });
  return c.json(results);
});

// Update asset (tags, favorite, fileName, description)
app.put("/assets/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();

  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.tags !== undefined) updates.tags = JSON.stringify(body.tags);
  if (body.favorite !== undefined) updates.favorite = body.favorite ? 1 : 0;
  if (body.fileName !== undefined) updates.fileName = body.fileName;
  if (body.description !== undefined) updates.description = body.description;

  await db.update(schema.assets).set(updates).where(eq(schema.assets.id, id));
  const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  return c.json(asset);
});

// Delete asset
app.delete("/assets/:id", async (c) => {
  const id = c.req.param("id");
  const deleteFile = c.req.query("deleteFile") === "true";

  const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  if (!asset) return c.json({ error: "Asset not found" }, 404);

  // Delete embedding records
  await db.delete(schema.assetEmbeddings).where(eq(schema.assetEmbeddings.assetId, id));
  // Delete asset record
  await db.delete(schema.assets).where(eq(schema.assets.id, id));

  // Optionally delete the file
  if (deleteFile) {
    try {
      const fullPath = getFilePath(asset.filePath);
      if (existsSync(fullPath)) unlinkSync(fullPath);
    } catch { /* ignore */ }
  }

  return c.json({ success: true });
});

export default app;

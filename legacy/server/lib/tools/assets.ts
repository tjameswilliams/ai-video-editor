import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and, like, desc } from "drizzle-orm";
import { searchAssetsSemantic } from "../assetEmbeddings";
import { regenerateAsset } from "../regenerateAsset";

export const assetTools: Record<string, ToolHandler> = {
  list_assets: async (args, projectId) => {
    const type = args.type as string | undefined;
    const limit = Math.min((args.limit as number) || 20, 100);
    const offset = (args.offset as number) || 0;
    const favoriteOnly = args.favorite_only as boolean | undefined;

    let query = db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, projectId))
      .orderBy(desc(schema.assets.createdAt))
      .limit(limit)
      .offset(offset);

    const rows = await query;

    let filtered = rows as Array<typeof schema.assets.$inferSelect>;
    if (type) filtered = filtered.filter((a: { type: string }) => a.type === type);
    if (favoriteOnly) filtered = filtered.filter((a: { favorite: number | null }) => a.favorite === 1);

    return {
      success: true,
      result: {
        assets: filtered.map(summarizeAsset),
        total: filtered.length,
        offset,
      },
    };
  },

  search_assets: async (args, projectId) => {
    const query = (args.query as string).toLowerCase();
    const type = args.type as string | undefined;

    const rows = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, projectId))
      .orderBy(desc(schema.assets.createdAt));

    const matches = rows.filter((a: typeof schema.assets.$inferSelect) => {
      if (type && a.type !== type) return false;
      const searchable = [a.prompt, a.fileName, a.tags, a.workflowName, a.negativePrompt, a.description]
        .filter(Boolean).join(" ").toLowerCase();
      return searchable.includes(query);
    });

    return {
      success: true,
      result: {
        assets: matches.slice(0, 20).map(summarizeAsset),
        total: matches.length,
      },
    };
  },

  search_assets_semantic: async (args, projectId) => {
    const query = args.query as string;
    const type = args.type as string | undefined;
    const topK = (args.top_k as number) || 10;

    const results = await searchAssetsSemantic(projectId, query, { type, topK });

    return {
      success: true,
      result: {
        assets: results.map((r) => ({
          assetId: r.assetId,
          type: r.type,
          filePath: r.filePath,
          fileName: r.fileName,
          prompt: r.prompt,
          score: Math.round(r.score * 1000) / 1000,
          createdAt: r.createdAt,
        })),
      },
    };
  },

  get_asset_info: async (args, projectId) => {
    const ref = String(args.asset_id ?? "").trim();
    const asset = await resolveAssetRef(projectId, ref);

    if (!asset) return { success: false, result: await assetNotFoundError(projectId, ref) };

    return {
      success: true,
      result: {
        id: asset.id,
        type: asset.type,
        filePath: asset.filePath,
        fileName: asset.fileName,
        description: asset.description ?? "",
        prompt: asset.prompt,
        negativePrompt: asset.negativePrompt,
        seed: asset.seed,
        workflowId: asset.workflowId,
        workflowName: asset.workflowName,
        generationTool: asset.generationTool,
        generationParams: asset.generationParams ? JSON.parse(asset.generationParams) : null,
        sourceAssetIds: asset.sourceAssetIds ? JSON.parse(asset.sourceAssetIds) : [],
        sourceClipId: asset.sourceClipId,
        duration: asset.duration,
        width: asset.width,
        height: asset.height,
        fileSize: asset.fileSize,
        tags: JSON.parse(asset.tags || "[]"),
        favorite: asset.favorite === 1,
        onTimeline: asset.onTimeline === 1,
        createdAt: asset.createdAt,
      },
    };
  },

  tag_asset: async (args, projectId) => {
    const ref = String(args.asset_id ?? "").trim();
    const tags = args.tags as string[];

    const asset = await resolveAssetRef(projectId, ref);
    if (!asset) return { success: false, result: await assetNotFoundError(projectId, ref) };

    await db.update(schema.assets).set({
      tags: JSON.stringify(tags),
      updatedAt: new Date().toISOString(),
    }).where(eq(schema.assets.id, asset.id));

    return { success: true, result: { assetId: asset.id, tags } };
  },

  regenerate_asset: async (args, projectId) => {
    const ref = String(args.asset_id ?? "").trim();
    if (!ref) return { success: false, result: "asset_id is required" };
    // Same alias tolerance as get_asset_info - a regenerate that fails on a
    // filename is the same loop, just more expensive to discover.
    const target = await resolveAssetRef(projectId, ref);
    if (!target) return { success: false, result: await assetNotFoundError(projectId, ref) };
    const outcome = await regenerateAsset(projectId, target.id, {
      prompt: typeof args.prompt === "string" ? args.prompt : undefined,
      negativePrompt: typeof args.negative_prompt === "string" ? args.negative_prompt : undefined,
      seed: typeof args.seed === "number" ? args.seed : undefined,
      workflowId: typeof args.workflow_id === "string" ? args.workflow_id : undefined,
      params: args.params && typeof args.params === "object" ? args.params as Record<string, unknown> : undefined,
    });
    if (!outcome.success || !outcome.asset) {
      return { success: false, result: outcome.error || "Regeneration failed" };
    }
    return {
      success: true,
      result: {
        assetId: outcome.asset.id,
        filePath: outcome.asset.filePath,
        prompt: outcome.asset.prompt,
        seed: outcome.asset.seed,
        updatedAt: outcome.asset.updatedAt,
        message: "Asset rebuilt in place. Timeline clips and overlays referencing this file will reflect the new bytes after the next refresh.",
      },
    };
  },
};

/**
 * Resolve whatever the model passed as `asset_id` to an actual asset.
 *
 * Strict id-only lookup was the single most repeated tool failure in practice.
 * The model sees an image through several different surfaces - an asset id in
 * the recent-assets block, a `/api/uploads/abc123.png` URL beside a chat
 * attachment, an original filename like `12641_c4r1_full_body.png` in a
 * description - and reasonably reaches for whichever one it last read. Every
 * near-miss returned a bare "Asset not found", which carries no information
 * about what went wrong, so the model retried the identical call.
 *
 * Accepting the obvious aliases costs one extra query and removes the loop.
 */
async function resolveAssetRef(
  projectId: string,
  ref: string,
): Promise<typeof schema.assets.$inferSelect | null> {
  if (!ref) return null;

  const [byId] = await db.select().from(schema.assets)
    .where(and(eq(schema.assets.id, ref), eq(schema.assets.projectId, projectId)));
  if (byId) return byId;

  // Everything else needs the project's rows in hand anyway.
  const rows = await db.select().from(schema.assets)
    .where(eq(schema.assets.projectId, projectId))
    .orderBy(desc(schema.assets.createdAt)) as Array<typeof schema.assets.$inferSelect>;

  const bare = ref.replace(/^\/api\/uploads\//, "").replace(/^.*\//, "");
  const lower = bare.toLowerCase();

  return (
    rows.find((a) => a.filePath === bare) ??
    rows.find((a) => a.fileName === bare) ??
    rows.find((a) => a.filePath?.toLowerCase() === lower || a.fileName?.toLowerCase() === lower) ??
    // Models truncate long ids; accept an unambiguous prefix.
    (ref.length >= 6 && rows.filter((a) => a.id.startsWith(ref)).length === 1
      ? rows.find((a) => a.id.startsWith(ref))!
      : null) ??
    null
  );
}

/**
 * A miss that tells the model how to fix itself in ONE more turn: what was
 * looked for, and the ids actually available. A bare "Asset not found" is what
 * turns a typo into five identical retries.
 */
async function assetNotFoundError(projectId: string, ref: string): Promise<string> {
  const rows = await db.select().from(schema.assets)
    .where(eq(schema.assets.projectId, projectId))
    .orderBy(desc(schema.assets.createdAt))
    .limit(15) as Array<typeof schema.assets.$inferSelect>;

  if (rows.length === 0) {
    return `No asset matches "${ref}", and this project has no assets at all yet. Do not retry - nothing will match.`;
  }
  const listing = rows.map((a) => `${a.id} (${a.type}, ${a.fileName || a.filePath})`).join("; ");
  return (
    `No asset matches "${ref}". asset_id must be an asset ID - a filename, path or /api/uploads/ URL is also accepted, ` +
    `but "${ref}" matched none of those. Do NOT retry with the same value. ` +
    `The ${rows.length} most recent assets in this project are: ${listing}. ` +
    `Pick the id you meant from that list, or call list_assets / search_assets to find it.`
  );
}

function summarizeAsset(a: typeof schema.assets.$inferSelect) {
  return {
    id: a.id,
    type: a.type,
    filePath: a.filePath,
    fileName: a.fileName,
    description: a.description || null,
    prompt: a.prompt ? (a.prompt.length > 100 ? a.prompt.slice(0, 100) + "..." : a.prompt) : null,
    workflowName: a.workflowName,
    generationTool: a.generationTool,
    seed: a.seed,
    favorite: a.favorite === 1,
    onTimeline: a.onTimeline === 1,
    createdAt: a.createdAt,
  };
}

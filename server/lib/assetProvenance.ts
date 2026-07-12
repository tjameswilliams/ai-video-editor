import { db, schema } from "../db/client";
import { and, eq } from "drizzle-orm";

export type AssetRow = typeof schema.assets.$inferSelect;

export interface ProvenanceSummary {
  assetId: string;
  generationTool: string;
  prompt: string | null;
  negativePrompt: string | null;
  seed: number | null;
  workflowId: string | null;
  workflowName: string | null;
  generationParams: Record<string, unknown> | null;
  sourceClipId: string | null;
  sourceAssetIds: string[];
  filePath: string;
  type: string;
  updatedAt: string;
}

function summarize(asset: AssetRow): ProvenanceSummary {
  return {
    assetId: asset.id,
    generationTool: asset.generationTool,
    prompt: asset.prompt,
    negativePrompt: asset.negativePrompt,
    seed: asset.seed,
    workflowId: asset.workflowId,
    workflowName: asset.workflowName,
    generationParams: asset.generationParams ? (safeJson(asset.generationParams) as Record<string, unknown> | null) : null,
    sourceClipId: asset.sourceClipId,
    sourceAssetIds: asset.sourceAssetIds ? ((safeJson(asset.sourceAssetIds) as string[] | null) ?? []) : [],
    filePath: asset.filePath,
    type: asset.type,
    updatedAt: asset.updatedAt,
  };
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}

async function findByPath(projectId: string, filePath: string): Promise<AssetRow | null> {
  const rows = await db.select().from(schema.assets).where(
    and(eq(schema.assets.projectId, projectId), eq(schema.assets.filePath, filePath)),
  );
  return rows[0] ?? null;
}

/**
 * Find the originating generated asset for a timeline clip. Match is by
 * (projectId, filePath) since clips don't carry an explicit FK. Returns null
 * for user uploads (no matching asset row) or for ungenerated assets.
 */
export async function getAssetForClip(
  projectId: string,
  clip: { filePath: string },
): Promise<ProvenanceSummary | null> {
  const asset = await findByPath(projectId, clip.filePath);
  return asset ? summarize(asset) : null;
}

/**
 * Find the originating generated asset for an image overlay. Image overlays
 * store their file path inside `properties.filePath` (or `properties.src`).
 */
export async function getAssetForOverlay(
  projectId: string,
  overlay: { type: string; properties: string | Record<string, unknown> | null },
): Promise<ProvenanceSummary | null> {
  if (overlay.type !== "image") return null;
  const props = typeof overlay.properties === "string"
    ? safeJson(overlay.properties) as Record<string, unknown> | null
    : (overlay.properties as Record<string, unknown> | null);
  const filePath = props && (typeof props.filePath === "string" ? props.filePath
    : typeof props.src === "string" ? props.src as string : null);
  if (!filePath) return null;
  const cleaned = filePath.replace(/^\/api\/uploads\//, "");
  const asset = await findByPath(projectId, cleaned);
  return asset ? summarize(asset) : null;
}

export async function getAssetById(projectId: string, assetId: string): Promise<AssetRow | null> {
  const rows = await db.select().from(schema.assets).where(
    and(eq(schema.assets.id, assetId), eq(schema.assets.projectId, projectId)),
  );
  return rows[0] ?? null;
}

import { db, schema } from "../db/client";
import { newId } from "./nanoid";
import { publishAppEvent } from "./appEvents";

export type UploadAssetType = "image" | "video" | "audio";

/** Classify an upload by its display name; null for anything the asset library does not track. */
export function assetTypeForFileName(fileName: string): UploadAssetType | null {
  if (/\.(png|jpg|jpeg|gif|webp|svg|bmp|tiff)$/i.test(fileName)) return "image";
  if (/\.(mp4|mov|webm|mkv|avi)$/i.test(fileName)) return "video";
  if (/\.(wav|mp3|ogg|flac|aac|m4a)$/i.test(fileName)) return "audio";
  return null;
}

/**
 * Register a stored upload as a project asset so it shows in the asset
 * library and in the agent's recent-asset context. Shared by the HTTP upload
 * route and the external-agent MCP surface, which previously wrote the file
 * to disk without a row (so the library, the vision describe, and the
 * agent's list_assets all missed it).
 *
 * Returns null when the file type is not one the library tracks.
 */
export async function registerUploadAsset(params: {
  projectId: string;
  storedName: string;
  fileName: string;
  fileSize: number;
  generationTool?: string;
}): Promise<{ id: string; type: UploadAssetType } | null> {
  const type = assetTypeForFileName(params.fileName);
  if (!type) return null;

  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.assets).values({
    id,
    projectId: params.projectId,
    type,
    filePath: params.storedName,
    fileName: params.fileName,
    generationTool: params.generationTool || "user_upload",
    fileSize: params.fileSize,
    createdAt: now,
    updatedAt: now,
  });
  publishAppEvent({ type: "asset_created", projectId: params.projectId, assetId: id });
  return { id, type };
}

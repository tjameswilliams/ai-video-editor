import { statSync } from "fs";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { ensureExportFriendlyVideo, getFilePath, getMediaInfo } from "./video";

/**
 * Normalize a stored source file (an uploads/ name as kept in clips.filePath)
 * for editing, then refresh every row that describes it.
 *
 * ensureExportFriendlyVideo rewrites unfriendly sources (HEVC, VP9/AV1, 10-bit)
 * to H.264 in place, and that re-encode also bakes the container rotation into
 * the pixels. Every clip and asset row sharing the file then has stale
 * width/height/codec, and the preview keeps serving its cached copy until
 * updatedAt moves (the `?v=` cache-buster). Refreshing here keeps the
 * fit/cover presets, the resolution gate, and the preview honest about what
 * is actually on disk.
 *
 * Returns true when the file was transcoded. Never throws for a missing or
 * unreadable file: normalization is best-effort and the caller proceeds with
 * whatever is on disk.
 */
export async function normalizeClipSource(storedName: string): Promise<boolean> {
  const abs = getFilePath(storedName);
  let transcoded = false;
  try {
    transcoded = await ensureExportFriendlyVideo(abs);
  } catch (err) {
    console.warn("[normalize] source normalization failed:", storedName, err);
    return false;
  }
  if (!transcoded) return false;

  const info = await getMediaInfo(abs).catch(() => null);
  const now = new Date().toISOString();
  const dims = info?.width && info?.height ? { width: info.width, height: info.height } : {};
  let fileSize: number | undefined;
  try { fileSize = statSync(abs).size; } catch { /* ignore */ }

  await db.update(schema.clips)
    .set({ ...dims, codec: info?.videoCodec ?? "h264", updatedAt: now })
    .where(eq(schema.clips.filePath, storedName));
  await db.update(schema.assets)
    .set({ ...dims, ...(fileSize ? { fileSize } : {}), updatedAt: now })
    .where(eq(schema.assets.filePath, storedName));
  return true;
}

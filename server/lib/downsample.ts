import { existsSync, renameSync, unlinkSync, statSync } from "fs";
import { dirname, basename, resolve } from "path";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { getFilePath, getMediaInfo, scaleVideoToFit } from "./video";
import { downscaleBoxFor, type Resolution } from "./videoResolutionGate";

/**
 * Downsample oversized clip source files in place, so heavy phone/4K footage
 * can be pre-shrunk to the project's working resolution before VL analysis or
 * editing. The re-encode preserves aspect ratio (fit-within, orientation-aware
 * via downscaleBoxFor) and never upscales. Because the file is replaced at its
 * stored path, every clip row sharing that filePath (split pieces, duplicates,
 * clips on other tracks) picks up the new bytes; their width/height/updatedAt
 * are refreshed here so the preview cache-busts and eligibility checks stay
 * accurate. Matching asset rows get their dimensions/size refreshed too.
 *
 * Deliberately not undoable: no UI-initiated file-modifying operation in this
 * codebase participates in undo, and keeping the original would defeat the
 * point of shrinking the working set.
 */

type ClipRow = typeof schema.clips.$inferSelect;

/** True when the source doesn't fit the orientation-aware target box. */
export function exceedsTarget(video: Resolution, target: Resolution): boolean {
  const box = downscaleBoxFor(video, target);
  return video.width > box.width || video.height > box.height;
}

export interface DownsampleResult {
  /** Unique source files re-encoded. */
  files: number;
  /** Clip rows whose metadata was refreshed. */
  clips: number;
  /** Eligible video clips already within the target (left untouched). */
  skipped: number;
}

export async function downsampleClips(
  clipRows: ClipRow[],
  target: Resolution,
): Promise<{ success: boolean; result?: DownsampleResult; error?: string }> {
  if (!Number.isFinite(target.width) || !Number.isFinite(target.height) ||
      target.width < 16 || target.height < 16) {
    return { success: false, error: "Invalid target resolution" };
  }

  const candidates = clipRows.filter(
    (c) => c.type === "video" && (c.width || 0) > 0 && (c.height || 0) > 0,
  );
  const oversized = candidates.filter((c) =>
    exceedsTarget({ width: c.width as number, height: c.height as number }, target),
  );
  const skipped = candidates.length - oversized.length;
  if (oversized.length === 0) {
    return { success: true, result: { files: 0, clips: 0, skipped } };
  }

  const uniquePaths = [...new Set(oversized.map((c) => c.filePath))];
  let files = 0;
  let clips = 0;

  for (const filePath of uniquePaths) {
    const abs = getFilePath(filePath);
    if (!existsSync(abs)) {
      return { success: false, error: `Source file missing: ${filePath}` };
    }

    // Probe the real file: clip metadata can be stale, and scaleVideoToFit's
    // box must match the file's actual orientation.
    const info = await getMediaInfo(abs).catch(() => null);
    if (!info || !info.width || !info.height) {
      return { success: false, error: `Could not read video info for ${filePath}` };
    }
    const source = { width: info.width, height: info.height };
    if (!exceedsTarget(source, target)) continue; // already small on disk

    const box = downscaleBoxFor(source, target);
    const tmp = resolve(dirname(abs), `.downsample_${basename(abs)}_${Date.now()}.mp4`);
    const scaled = await scaleVideoToFit(abs, tmp, box.width, box.height);
    if (!scaled.success) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best effort */ }
      return { success: false, error: `Downsample failed for ${filePath}: ${(scaled.error || "").slice(-400)}` };
    }

    try {
      renameSync(tmp, abs);
    } catch (err) {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best effort */ }
      return { success: false, error: `Could not replace ${filePath}: ${(err as Error).message}` };
    }

    const after = await getMediaInfo(abs).catch(() => null);
    const newW = after?.width ?? box.width;
    const newH = after?.height ?? box.height;
    const now = new Date().toISOString();

    // Refresh every clip sharing this file, not just the ones passed in: the
    // bytes changed for all of them, and `?v=<updatedAt>` cache-busting needs
    // the bump to show the new file in the preview.
    const updated = await db.update(schema.clips)
      .set({ width: newW, height: newH, codec: "h264", updatedAt: now })
      .where(eq(schema.clips.filePath, filePath))
      .returning({ id: schema.clips.id });
    clips += updated.length;

    let fileSize: number | undefined;
    try { fileSize = statSync(abs).size; } catch { /* ignore */ }
    await db.update(schema.assets)
      .set({ width: newW, height: newH, ...(fileSize ? { fileSize } : {}), updatedAt: now })
      .where(eq(schema.assets.filePath, filePath));

    files++;
  }

  return { success: true, result: { files, clips, skipped } };
}

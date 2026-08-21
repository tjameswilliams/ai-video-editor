/**
 * Stitch adjacent clips on a track into one. Two modes, chosen automatically:
 *  - merge  (lossless): the clips are contiguous slices of the SAME file at 1x
 *    with matching canvas - just extend the first clip's trim over all of them
 *    and drop the rest. Instant, no re-encode.
 *  - concat (re-encode): otherwise render the selection (laid out back-to-back,
 *    closing any gaps) into one new file via the normal compose pipeline, then
 *    replace the selection with a single clip referencing it.
 */

import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { statSync } from "fs";
import { resolve } from "path";
import { newId } from "./nanoid";
import { getUploadsDir } from "./config";
import { generateThumbnails } from "./thumbnails";
import {
  getFilePath, getMediaInfoForUpload, computeEffectiveDuration, composeTimeline,
  type VideoClipSpec, type TimelineComposition,
} from "./video";

type ClipRow = typeof schema.clips.$inferSelect;

const EPS = 0.05;

function effectiveDur(c: ClipRow): number {
  const raw = (c.trimEnd ?? c.duration ?? 0) - (c.trimStart ?? 0);
  return computeEffectiveDuration(raw, c.speed || 1, c.speedRampIn || 0, c.speedRampOut || 0);
}

function sameCanvas(a: ClipRow, b: ClipRow): boolean {
  const g = (v: number | null, d: number) => v ?? d;
  return (
    g(a.canvasX, 50) === g(b.canvasX, 50) &&
    g(a.canvasY, 50) === g(b.canvasY, 50) &&
    g(a.canvasWidth, 100) === g(b.canvasWidth, 100) &&
    g(a.canvasHeight, 100) === g(b.canvasHeight, 100)
  );
}

/** Lossless-mergeable = same file, contiguous source trims, 1x, matching
 *  canvas and orientation, no chroma key, no reverse (i.e. pieces of one
 *  clip that were split apart). Reversing each piece individually is not the
 *  same as reversing the merged span, so reversed pieces never merge. */
function canMerge(clips: ClipRow[]): boolean {
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if ((c.speed || 1) !== 1 || (c.speedRampIn || 0) !== 0 || (c.speedRampOut || 0) !== 0) return false;
    if (c.chromaKeyEnabled) return false;
    if (c.reverse) return false;
    if (i > 0) {
      const p = clips[i - 1];
      if (c.filePath !== p.filePath) return false;
      if (Math.abs((c.trimStart ?? 0) - (p.trimEnd ?? p.duration ?? 0)) > EPS) return false;
      if (!sameCanvas(c, p)) return false;
      if ((c.flipH || 0) !== (p.flipH || 0) || (c.flipV || 0) !== (p.flipV || 0) || (c.rotation || 0) !== (p.rotation || 0)) return false;
    }
  }
  return true;
}

export interface StitchResult {
  clipId: string;
  mode: "merge" | "concat";
  pieces: number;
  duration?: number;
}

export async function stitchClips(
  projectId: string,
  clipIds: string[],
): Promise<{ success: boolean; result?: StitchResult; error?: string }> {
  if (!clipIds || clipIds.length < 2) return { success: false, error: "Select at least two clips to stitch." };

  const rows: ClipRow[] = [];
  for (const id of clipIds) {
    const [c] = await db.select().from(schema.clips).where(eq(schema.clips.id, id));
    if (c) rows.push(c);
  }
  if (rows.length < 2) return { success: false, error: "Could not find the selected clips." };

  const trackId = rows[0].trackId;
  if (!rows.every((c) => c.trackId === trackId)) return { success: false, error: "All clips must be on the same track." };
  if (rows.some((c) => c.type !== "video")) return { success: false, error: "Only video clips can be stitched." };

  rows.sort((a, b) => (a.offset || 0) - (b.offset || 0));
  const now = new Date().toISOString();
  const startOffset = rows[0].offset || 0;

  // ── Lossless merge ──
  if (canMerge(rows)) {
    const last = rows[rows.length - 1];
    await db.update(schema.clips).set({
      trimEnd: last.trimEnd ?? last.duration ?? 0,
      offset: startOffset,
      updatedAt: now,
    }).where(eq(schema.clips.id, rows[0].id));
    for (const c of rows.slice(1)) await db.delete(schema.clips).where(eq(schema.clips.id, c.id));
    return { success: true, result: { clipId: rows[0].id, mode: "merge", pieces: rows.length } };
  }

  // ── Re-encode concat (closes gaps: clips laid out contiguously from 0) ──
  const [proj] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  const [pw, ph] = (proj?.resolution || "1920x1080").split("x").map(Number);
  const resolution = { width: pw || 1920, height: ph || 1080 };
  const frameRate = proj?.frameRate || 30;

  let cursor = 0;
  const videoClips: VideoClipSpec[] = [];
  const audioClips: TimelineComposition["audioClips"] = [];
  for (const c of rows) {
    const eff = effectiveDur(c);
    videoClips.push({
      filePath: getFilePath(c.filePath),
      offset: cursor,
      trimStart: c.trimStart || 0,
      trimEnd: c.trimEnd || c.duration || 0,
      duration: c.duration || 0,
      speed: c.speed || 1,
      speedRampIn: c.speedRampIn || 0,
      speedRampOut: c.speedRampOut || 0,
      fadeIn: c.fadeIn || 0,
      fadeOut: c.fadeOut || 0,
      chromaKeyEnabled: !!c.chromaKeyEnabled,
      chromaKeyColor: c.chromaKeyColor || "#00ff00",
      chromaKeySimilarity: c.chromaKeySimilarity ?? 0.3,
      chromaKeyBlend: c.chromaKeyBlend ?? 0.05,
      canvasX: c.canvasX ?? 50, canvasY: c.canvasY ?? 50,
      canvasWidth: c.canvasWidth ?? 100, canvasHeight: c.canvasHeight ?? 100,
    });
    if (c.sampleRate) {
      audioClips.push({
        filePath: getFilePath(c.filePath),
        offset: cursor,
        trimStart: c.trimStart || 0,
        trimEnd: c.trimEnd || c.duration || 0,
        duration: c.duration || 0,
        volume: c.volume ?? 1,
        speed: c.speed || 1,
        preservePitch: c.preservePitch !== 0,
        fadeIn: 0, fadeOut: 0,
      });
    }
    cursor += eff;
  }

  const outId = newId();
  const storedName = `stitch_${outId}.mp4`;
  const outPath = resolve(getUploadsDir(), storedName);
  const composition: TimelineComposition = {
    resolution, frameRate, duration: cursor,
    videoClips, audioClips,
    videoTracks: [{ trackOrder: 0, clips: videoClips }],
    crf: 20, format: "mp4",
  };
  const res = await composeTimeline(composition, outPath, () => {});
  if (!res.success) return { success: false, error: `Stitch failed while rendering: ${res.error || "unknown error"}` };

  const info = await getMediaInfoForUpload(outPath);
  const thumbs = info.hasVideo ? await generateThumbnails(outId, outPath, info.duration) : null;

  await db.insert(schema.assets).values({
    id: newId(), projectId, type: "video", filePath: storedName, fileName: storedName,
    generationTool: "stitch",
    width: info.width, height: info.height, duration: info.duration,
    fileSize: statSync(outPath).size, onTimeline: 1, createdAt: now, updatedAt: now,
  });

  const newClipId = newId();
  await db.insert(schema.clips).values({
    id: newClipId, trackId, type: "video", filePath: storedName, fileName: storedName,
    duration: info.duration, trimStart: 0, trimEnd: info.duration, offset: startOffset, order: rows[0].order || 0,
    width: info.width, height: info.height, frameRate: info.frameRate, codec: info.videoCodec,
    thumbnailsPath: thumbs, sampleRate: info.sampleRate, channels: info.channels, audioCodec: info.audioCodec,
    createdAt: now, updatedAt: now,
  });
  for (const c of rows) await db.delete(schema.clips).where(eq(schema.clips.id, c.id));

  return { success: true, result: { clipId: newClipId, mode: "concat", pieces: rows.length, duration: info.duration } };
}

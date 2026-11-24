/**
 * Effect bakes: client-rendered GPU effect intermediates used by export.
 *
 * The browser renders a clip's opaque shader effects with WebGL and encodes
 * the frames to Annex B H.264 with WebCodecs (client/src/lib/effects/bake.ts).
 * This module stores that stream as an MP4 in the uploads directory, keyed by
 * a content hash the client computes, and rewrites a clip's export spec to
 * read from the bake instead of the original source.
 */

import { existsSync } from "fs";
import { unlink, writeFile } from "fs/promises";
import { getFilePath, runFFmpeg } from "./video";

const BAKE_KEY_RE = /^[a-f0-9]{16,64}$/;

export function isValidBakeKey(key: unknown): key is string {
  return typeof key === "string" && BAKE_KEY_RE.test(key);
}

export function bakeStoredName(key: string): string {
  return `bake_${key}.mp4`;
}

export function bakeExists(key: string): boolean {
  return existsSync(getFilePath(bakeStoredName(key)));
}

/**
 * Wrap a raw Annex B H.264 elementary stream into an MP4 without re-encoding.
 * The raw stream carries no container timestamps, and the SPS timing the
 * WebCodecs encoder writes is not reliable (it reported a 60 Hz tick for a
 * 30 fps encode), so `-r` as an INPUT option makes ffmpeg ignore stream
 * timing and stamp constant-rate frames at the rate the client rendered.
 */
export async function storeBake(
  key: string,
  h264AnnexB: Buffer,
  frameRate: number,
): Promise<{ storedName: string; error?: string }> {
  const storedName = bakeStoredName(key);
  const outPath = getFilePath(storedName);
  const rawPath = getFilePath(`bake_${key}.h264`);
  await writeFile(rawPath, h264AnnexB);
  try {
    const res = await runFFmpeg([
      "-fflags", "+genpts",
      "-r", String(frameRate),
      "-f", "h264", "-i", rawPath,
      "-c:v", "copy",
      "-movflags", "+faststart",
      "-y", outPath,
    ]);
    if (!res.success) return { storedName, error: res.error || "ffmpeg remux failed" };
    return { storedName };
  } finally {
    await unlink(rawPath).catch(() => {});
  }
}

/**
 * Sanitize the export request's clip -> bake map: keys must be well-formed
 * and the bake file must exist. Unknown or missing bakes are dropped so the
 * export falls back to the original source rather than failing.
 */
export function resolveBakedSources(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || typeof raw !== "object") return out;
  for (const [clipId, storedName] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof storedName !== "string") continue;
    const m = /^bake_([a-f0-9]{16,64})\.mp4$/.exec(storedName);
    if (!m || !bakeExists(m[1])) continue;
    out.set(clipId, storedName);
  }
  return out;
}

/**
 * Point a clip spec at its baked intermediate. The bake covers exactly the
 * clip's trimmed range, so trim is rebased to start at 0. Everything else in
 * the FFmpeg chain (speed, orientation, zoom, chroma key, placement) is
 * unchanged and applies to the baked pixels.
 */
export function applyBakedSource<T extends { filePath: string; trimStart: number; trimEnd: number; duration: number }>(
  spec: T,
  bakedFilePath: string,
): T {
  const length = Math.max(0, spec.trimEnd - spec.trimStart);
  return { ...spec, filePath: bakedFilePath, trimStart: 0, trimEnd: length, duration: length };
}

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and } from "drizzle-orm";
import { newId } from "../nanoid";
import { getFilePath } from "../video";
import { spawnProcess } from "../compat";
import { getFfmpegPath, getUploadsDir } from "../config";
import { resolve } from "path";
import { existsSync, mkdirSync, statSync } from "fs";
import { readFile } from "fs/promises";

/**
 * Marker field on a tool result whose images should be surfaced to the main
 * (image-capable) model. The chat loop strips this out of the textual tool
 * result and re-injects the images as a follow-up user message so the model
 * actually *sees* the pixels. See server/routes/chat.ts.
 */
export interface InjectableImage {
  /** Full data URL (data:image/jpeg;base64,...). */
  dataUrl: string;
  /** Short human-readable label, e.g. "asset abc123 (image)". */
  label: string;
}

const MAX_VIEW_DIM = 1280; // cap the long edge to keep payloads/tokens sane

/**
 * Render any image or video-frame source to a downscaled JPEG via ffmpeg and
 * return its path. Works for both still images and (with `time`) video frames,
 * and normalizes everything to JPEG so the model always gets a clean part.
 */
async function renderViewableJpeg(src: string, time?: number): Promise<string> {
  const outDir = resolve(getUploadsDir(), ".scenes", ".view");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const outPath = resolve(outDir, `${newId()}.jpg`);

  const args: string[] = [];
  // Seek before -i for fast keyframe seeking on videos; harmless for images.
  if (typeof time === "number" && time > 0) args.push("-ss", time.toFixed(3));
  args.push(
    "-i", src,
    "-frames:v", "1",
    "-vf", `scale='min(${MAX_VIEW_DIM},iw)':-2`,
    "-q:v", "3",
    "-y", outPath,
  );

  const proc = spawnProcess(getFfmpegPath(), args);
  await proc.collectStderr(); // drain so the process can exit
  const code = await proc.exited;
  if (code !== 0 || !existsSync(outPath) || statSync(outPath).size === 0) {
    throw new Error("ffmpeg could not render the image for viewing");
  }
  return outPath;
}

async function toDataUrl(jpegPath: string): Promise<string> {
  const buf = await readFile(jpegPath);
  return `data:image/jpeg;base64,${buf.toString("base64")}`;
}

export const viewImageTools: Record<string, ToolHandler> = {
  /**
   * Load the actual pixels of an image/video frame into the model's vision so
   * it can inspect the content directly (rather than relying on a separate
   * vision model's text description). Accepts an asset, a timeline clip, or a
   * raw uploads filename.
   */
  view_image: async (args, projectId) => {
    const assetId = args.asset_id as string | undefined;
    const clipId = args.clip_id as string | undefined;
    const filePath = args.file_path as string | undefined;
    const requestedTime = typeof args.time === "number" ? (args.time as number) : undefined;

    let src: string;
    let frameTime: number | undefined;
    let label: string;

    try {
      if (assetId) {
        const [asset] = await db.select().from(schema.assets)
          .where(and(eq(schema.assets.id, assetId), eq(schema.assets.projectId, projectId)));
        if (!asset) return { success: false, result: `Asset ${assetId} not found in this project` };
        src = getFilePath(asset.filePath);
        if (!existsSync(src)) return { success: false, result: `Asset file missing on disk: ${asset.filePath}` };
        if (asset.type === "video") {
          const duration = asset.duration ?? 0;
          frameTime = requestedTime ?? (duration > 0 ? duration / 2 : 0);
          label = `asset ${assetId} (video frame @ ${frameTime.toFixed(1)}s)`;
        } else if (asset.type === "image") {
          label = `asset ${assetId} (image)`;
        } else {
          return { success: false, result: `view_image supports image and video assets (got ${asset.type})` };
        }
      } else if (clipId) {
        const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
        if (!clip) return { success: false, result: `Clip ${clipId} not found` };
        if (clip.type !== "video") return { success: false, result: `view_image clip must be a video clip (got ${clip.type})` };
        src = getFilePath(clip.filePath);
        if (!existsSync(src)) return { success: false, result: `Clip file missing on disk: ${clip.filePath}` };
        const trimStart = clip.trimStart ?? 0;
        const trimEnd = clip.trimEnd ?? 0;
        const offset = clip.offset ?? 0;
        const speed = clip.speed ?? 1;
        const usedSource = Math.max(0, (clip.duration ?? 0) - trimStart - trimEnd);
        // `time` is project-timeline seconds; translate to source time. Omitted
        // → midpoint of the clip's visible range.
        const t = requestedTime !== undefined
          ? Math.max(0, trimStart + (requestedTime - offset) * speed)
          : trimStart + usedSource / 2;
        frameTime = t;
        label = `clip ${clipId} (frame @ source ${t.toFixed(1)}s)`;
      } else if (filePath) {
        // Bare uploads filename (e.g. a freshly generated image) or absolute path.
        src = filePath.startsWith("/") ? filePath : getFilePath(filePath);
        if (!existsSync(src)) return { success: false, result: `File not found: ${filePath}` };
        label = `file ${filePath}`;
      } else {
        return { success: false, result: "Provide one of: asset_id, clip_id, or file_path" };
      }

      const jpeg = await renderViewableJpeg(src, frameTime);
      const dataUrl = await toDataUrl(jpeg);
      const images: InjectableImage[] = [{ dataUrl, label }];

      return {
        success: true,
        result: {
          message: `Loaded ${label} for visual inspection — the image is attached below. Inspect it and, if changes are needed, use the appropriate edit/generation tools (e.g. regenerate_asset, generate_image with input_image, or overlay tools).`,
          source: label,
          __injectImages: images,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, result: `Could not load image: ${msg}` };
    }
  },
};

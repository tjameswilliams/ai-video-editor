import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and, or } from "drizzle-orm";
import { newId } from "../nanoid";
import { getFilePath } from "../video";
import { extractSceneFrames, extractFrameAtTime } from "../sceneDetection";
import { describeFrame } from "../vision";
import { resolve } from "path";
import { getUploadsDir } from "../config";
import { existsSync, mkdirSync, statSync } from "fs";
import { resolveUploadPath } from "../uploadPaths";
import { assetTypeForFileName } from "../assetRegistry";

/**
 * Resolve whatever the agent passed as `asset_id` to something describable.
 * Agents routinely hand over a stored filename or an `/api/uploads/...` URL
 * instead of the asset id (export results only ever expose a filename, and
 * exports are not asset rows at all), so fall back from id, to an asset whose
 * stored/display name matches, to a bare file inside the uploads dir.
 */
export async function resolveDescribableAsset(
  ref: string,
  projectId: string,
): Promise<{ id: string; type: string; filePath: string; fileName: string; duration: number | null } | null> {
  const [byId] = await db.select().from(schema.assets)
    .where(and(eq(schema.assets.id, ref), eq(schema.assets.projectId, projectId)));
  if (byId) return byId;

  const name = ref.replace(/^.*\/api\/uploads\//, "").split(/[?#]/)[0];
  if (!name) return null;
  const [byName] = await db.select().from(schema.assets)
    .where(and(
      eq(schema.assets.projectId, projectId),
      or(eq(schema.assets.filePath, name), eq(schema.assets.fileName, name)),
    ));
  if (byName) return byName;

  const onDisk = resolveUploadPath(name);
  const type = assetTypeForFileName(name);
  if (!onDisk || !type || !existsSync(onDisk) || !statSync(onDisk).isFile()) return null;
  return { id: name, type, filePath: name, fileName: name, duration: null };
}

export const sceneAnalysisTools: Record<string, ToolHandler> = {
  analyze_scenes: async (args, projectId) => {
    const trackId = args.track_id as string;
    const threshold = (args.threshold as number) ?? 0.3;

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    if (!track) return { success: false, result: "Track not found" };

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    if (clips.length === 0) return { success: false, result: "Track has no clips" };

    // Clear existing scene descriptions for this track
    await db.delete(schema.sceneDescriptions).where(eq(schema.sceneDescriptions.trackId, trackId));

    const now = new Date().toISOString();
    let totalScenes = 0;
    const previews: string[] = [];

    for (const clip of clips) {
      if (clip.type !== "video") continue;

      const filePath = getFilePath(clip.filePath);
      console.log(`[scene] Analyzing scenes for clip ${clip.id} (${clip.fileName})`);

      // Detect scenes and extract frames
      const sceneFrames = await extractSceneFrames(clip.id, filePath, threshold);

      // Describe each frame with vision LLM
      for (const scene of sceneFrames) {
        const fullFramePath = resolve(getUploadsDir(), scene.frameFilePath);
        let description = "";
        let tags: string[] = [];

        try {
          const result = await describeFrame(fullFramePath, `Video: "${track.name}", time: ${scene.time.toFixed(1)}s`);
          description = result.description;
          tags = result.tags;
        } catch (err) {
          console.error(`[scene] Vision description failed for frame at ${scene.time}s:`, (err as Error).message);
          description = `Scene at ${scene.time.toFixed(1)}s (description unavailable)`;
        }

        await db.insert(schema.sceneDescriptions).values({
          id: newId(),
          trackId,
          clipId: clip.id,
          time: scene.time,
          frameFilePath: scene.frameFilePath,
          description,
          tags: JSON.stringify(tags),
          createdAt: now,
        });

        totalScenes++;
        if (previews.length < 3) {
          previews.push(`[${scene.time.toFixed(1)}s] ${description.slice(0, 80)}`);
        }
      }
    }

    return {
      success: true,
      result: {
        message: `Analyzed ${totalScenes} scenes in "${track.name}"`,
        sceneCount: totalScenes,
        preview: previews,
        hint: "Use get_scene_descriptions to see all scenes, or search_scenes to find specific content.",
      },
    };
  },

  get_scene_descriptions: async (args, projectId) => {
    const trackId = args.track_id as string;
    const timeStart = args.time_start as number | undefined;
    const timeEnd = args.time_end as number | undefined;

    let rows = await db.select().from(schema.sceneDescriptions)
      .where(eq(schema.sceneDescriptions.trackId, trackId));

    if (timeStart !== undefined) rows = rows.filter((r) => r.time >= timeStart);
    if (timeEnd !== undefined) rows = rows.filter((r) => r.time <= timeEnd);
    rows.sort((a, b) => a.time - b.time);

    return {
      success: true,
      result: rows.map((r) => ({
        time: r.time,
        description: r.description,
        tags: JSON.parse(r.tags || "[]"),
        clipId: r.clipId,
      })),
    };
  },

  search_scenes: async (args, projectId) => {
    const query = (args.query as string).toLowerCase();
    const trackId = args.track_id as string | undefined;

    const tracks = trackId
      ? [{ id: trackId }]
      : await db.select({ id: schema.tracks.id }).from(schema.tracks)
          .where(eq(schema.tracks.projectId, projectId));

    const matches: Array<{ trackId: string; time: number; description: string; tags: string[] }> = [];

    for (const t of tracks) {
      const rows = await db.select().from(schema.sceneDescriptions)
        .where(eq(schema.sceneDescriptions.trackId, t.id));
      for (const r of rows) {
        const tags: string[] = JSON.parse(r.tags || "[]");
        const desc = (r.description || "").toLowerCase();
        const tagStr = tags.join(" ").toLowerCase();
        if (desc.includes(query) || tagStr.includes(query)) {
          matches.push({
            trackId: t.id,
            time: r.time,
            description: r.description || "",
            tags,
          });
        }
      }
    }

    matches.sort((a, b) => a.time - b.time);
    return { success: true, result: { matches, totalMatches: matches.length } };
  },

  describe_frame_at: async (args, projectId) => {
    const trackId = args.track_id as string;
    const time = args.time as number;

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    type ClipRow = typeof clips[number];
    const videoClips = clips.filter((c: ClipRow) => c.type === "video");
    if (videoClips.length === 0) return { success: false, result: "No video clip found on track" };

    // The agent passes project-timeline time. Find the clip whose timeline
    // span [offset, offset + outputLen] covers `time`, then translate to
    // source-file time using trimStart and speed.
    const clip = videoClips.find((c: ClipRow) => {
      const offset = c.offset ?? 0;
      const trimStart = c.trimStart ?? 0;
      const trimEnd = c.trimEnd ?? 0;
      const speed = c.speed ?? 1;
      const sourceDuration = c.duration ?? 0;
      const usedSource = Math.max(0, sourceDuration - trimStart - trimEnd);
      const outputLen = speed > 0 ? usedSource / speed : usedSource;
      return time >= offset && time <= offset + outputLen + 1e-3;
    });
    if (!clip) {
      const ranges = videoClips
        .map((c: ClipRow) => {
          const offset = c.offset ?? 0;
          const trimStart = c.trimStart ?? 0;
          const trimEnd = c.trimEnd ?? 0;
          const speed = c.speed ?? 1;
          const usedSource = Math.max(0, (c.duration ?? 0) - trimStart - trimEnd);
          const outputLen = speed > 0 ? usedSource / speed : usedSource;
          return `${offset.toFixed(2)}–${(offset + outputLen).toFixed(2)}s`;
        })
        .join(", ");
      return {
        success: false,
        result: `No video clip on track ${trackId} covers project time ${time.toFixed(2)}s. Clip ranges on this track: ${ranges}.`,
      };
    }

    const offset = clip.offset ?? 0;
    const trimStart = clip.trimStart ?? 0;
    const speed = clip.speed ?? 1;
    const sourceTime = Math.max(0, trimStart + (time - offset) * speed);

    const filePath = getFilePath(clip.filePath);
    const sceneDir = resolve(getUploadsDir(), ".scenes", clip.id);
    if (!existsSync(sceneDir)) mkdirSync(sceneDir, { recursive: true });

    const frameName = `frame_${sourceTime.toFixed(2).replace(".", "_")}.jpg`;
    const framePath = resolve(sceneDir, frameName);
    const storedPath = `.scenes/${clip.id}/${frameName}`;

    const extractResult = await extractFrameAtTime(filePath, sourceTime, framePath);
    if (!extractResult.success) {
      return { success: false, result: `Frame extraction failed at source time ${sourceTime.toFixed(2)}s: ${extractResult.error}` };
    }
    if (!existsSync(framePath) || statSync(framePath).size === 0) {
      return {
        success: false,
        result: `Frame extraction at source time ${sourceTime.toFixed(2)}s produced no output - the requested time may be past the clip's source duration.`,
      };
    }

    let description = "";
    let tags: string[] = [];
    try {
      const result = await describeFrame(framePath, `Video: track ${trackId}, time: ${time.toFixed(1)}s (clip source ${sourceTime.toFixed(2)}s)`);
      description = result.description;
      tags = result.tags;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        result: `Vision description failed: ${msg}. Check the Vision settings (API URL / key / model).`,
      };
    }

    const now = new Date().toISOString();
    await db.insert(schema.sceneDescriptions).values({
      id: newId(),
      trackId,
      clipId: clip.id,
      time,
      frameFilePath: storedPath,
      description,
      tags: JSON.stringify(tags),
      createdAt: now,
    });

    return { success: true, result: { time, description, tags, clipId: clip.id, sourceTime } };
  },

  describe_asset_frame: async (args, projectId) => {
    const assetRef = String(args.asset_id ?? "");
    const requestedTime = args.time as number | undefined;

    const asset = await resolveDescribableAsset(assetRef, projectId);
    if (!asset) {
      return {
        success: false,
        result: `Asset ${assetRef} not found in this project (no asset with that id or filename, and no such file in uploads). Use list_assets to get valid asset ids.`,
      };
    }
    const assetId = asset.id;

    if (asset.type === "image") {
      // Images: skip ffmpeg, describe the file directly via vision.
      const filePath = getFilePath(asset.filePath);
      if (!existsSync(filePath)) return { success: false, result: `Asset file missing on disk: ${asset.filePath}` };
      try {
        const { description, tags } = await describeFrame(filePath, `Asset: ${asset.fileName}`);
        return { success: true, result: { assetId, type: "image", description, tags } };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { success: false, result: `Vision description failed: ${msg}. Check the Vision settings (API URL / key / model).` };
      }
    }

    if (asset.type !== "video") {
      return { success: false, result: `describe_asset_frame only supports video and image assets (got ${asset.type})` };
    }

    const duration = asset.duration ?? 0;
    // Default to the midpoint - the opening frame of many generated clips is
    // black or near-black, and the midpoint is a more representative sample.
    const time = typeof requestedTime === "number"
      ? requestedTime
      : Math.max(0, duration > 0 ? duration / 2 : 0);

    if (duration > 0 && time > duration + 1e-3) {
      return {
        success: false,
        result: `Requested time ${time.toFixed(2)}s is past the asset's duration (${duration.toFixed(2)}s).`,
      };
    }

    const filePath = getFilePath(asset.filePath);
    if (!existsSync(filePath)) return { success: false, result: `Asset file missing on disk: ${asset.filePath}` };

    const frameDir = resolve(getUploadsDir(), ".scenes", `asset_${assetId}`);
    if (!existsSync(frameDir)) mkdirSync(frameDir, { recursive: true });
    const frameName = `frame_${time.toFixed(2).replace(".", "_")}.jpg`;
    const framePath = resolve(frameDir, frameName);

    const extractResult = await extractFrameAtTime(filePath, time, framePath);
    if (!extractResult.success) {
      return { success: false, result: `Frame extraction failed at ${time.toFixed(2)}s: ${extractResult.error}` };
    }
    if (!existsSync(framePath) || statSync(framePath).size === 0) {
      return {
        success: false,
        result: `Frame extraction at ${time.toFixed(2)}s produced no output - the requested time may be past the asset's source duration.`,
      };
    }

    try {
      const { description, tags } = await describeFrame(framePath, `Asset: ${asset.fileName}, time: ${time.toFixed(1)}s`);
      return { success: true, result: { assetId, type: "video", time, description, tags } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, result: `Vision description failed: ${msg}. Check the Vision settings (API URL / key / model).` };
    }
  },

  describe_last_frame: async (args, projectId) => {
    // Accept either a clip_id (timeline-aware: respects trimEnd and speed)
    // or an asset_id (uses the asset's full source duration). The whole
    // point of this tool is that the agent never has to compute the right
    // "near-end" timestamp itself - trimming, split clips, and decoder
    // duration mismatches are all handled here.
    const clipId = args.clip_id as string | undefined;
    const assetId = args.asset_id as string | undefined;
    if (!clipId && !assetId) {
      return { success: false, result: "Provide either clip_id or asset_id" };
    }

    let filePath: string;
    let sourceTime: number;
    let label: string;
    let context: { clipId?: string; assetId?: string };

    if (clipId) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
      if (!clip) return { success: false, result: `Clip ${clipId} not found` };
      if (clip.type !== "video") {
        return { success: false, result: `describe_last_frame requires a video clip (got ${clip.type})` };
      }
      const trimStart = clip.trimStart ?? 0;
      const trimEnd = clip.trimEnd ?? 0;
      const sourceDuration = clip.duration ?? 0;
      // The last visible source frame of the clip lives at (duration - trimEnd).
      // Step back one frame so we don't ask ffmpeg for a sample past the
      // decodable range; extractFrameAtTime will retry with backoff if even
      // this lands past the actual decoded end.
      const fps = 24;
      sourceTime = Math.max(trimStart, sourceDuration - trimEnd - 1 / fps);
      filePath = getFilePath(clip.filePath);
      label = `Clip ${clipId} last frame (source ${sourceTime.toFixed(2)}s)`;
      context = { clipId };
    } else {
      const [asset] = await db.select().from(schema.assets)
        .where(and(eq(schema.assets.id, assetId!), eq(schema.assets.projectId, projectId)));
      if (!asset) return { success: false, result: `Asset ${assetId} not found in this project` };
      if (asset.type !== "video") {
        return { success: false, result: `describe_last_frame requires a video asset (got ${asset.type})` };
      }
      const duration = asset.duration ?? 0;
      if (duration <= 0) {
        return { success: false, result: `Asset ${assetId} has no recorded duration; cannot infer last-frame timestamp` };
      }
      sourceTime = Math.max(0, duration - 1 / 24);
      filePath = getFilePath(asset.filePath);
      label = `Asset ${asset.fileName} last frame (${sourceTime.toFixed(2)}s)`;
      context = { assetId };
    }

    if (!existsSync(filePath)) return { success: false, result: `Source file missing on disk: ${filePath}` };

    const frameDir = resolve(getUploadsDir(), ".scenes", clipId ? clipId : `asset_${assetId}`);
    if (!existsSync(frameDir)) mkdirSync(frameDir, { recursive: true });
    const frameName = `lastframe_${sourceTime.toFixed(2).replace(".", "_")}.jpg`;
    const framePath = resolve(frameDir, frameName);

    const extractResult = await extractFrameAtTime(filePath, sourceTime, framePath);
    if (!extractResult.success || !existsSync(framePath) || statSync(framePath).size === 0) {
      return { success: false, result: `Frame extraction failed near end of video: ${extractResult.error ?? "no output"}` };
    }

    try {
      const { description, tags } = await describeFrame(framePath, label);
      return { success: true, result: { ...context, time: sourceTime, description, tags } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, result: `Vision description failed: ${msg}. Check the Vision settings (API URL / key / model).` };
    }
  },
};

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { getFilePath } from "../video";
import { extractSceneFrames, extractFrameAtTime } from "../sceneDetection";
import { describeFrame } from "../vision";
import { resolve } from "path";
import { getUploadsDir } from "../config";
import { existsSync, mkdirSync } from "fs";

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
    const clip = clips.find((c) => c.type === "video");
    if (!clip) return { success: false, result: "No video clip found on track" };

    const filePath = getFilePath(clip.filePath);
    const sceneDir = resolve(getUploadsDir(), ".scenes", clip.id);
    if (!existsSync(sceneDir)) mkdirSync(sceneDir, { recursive: true });

    const frameName = `frame_${time.toFixed(2).replace(".", "_")}.jpg`;
    const framePath = resolve(sceneDir, frameName);
    const storedPath = `.scenes/${clip.id}/${frameName}`;

    const extractResult = await extractFrameAtTime(filePath, time, framePath);
    if (!extractResult.success) return { success: false, result: `Frame extraction failed: ${extractResult.error}` };

    const { description, tags } = await describeFrame(framePath, `Video: track ${trackId}, time: ${time.toFixed(1)}s`);

    // Store the description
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

    return { success: true, result: { time, description, tags } };
  },
};

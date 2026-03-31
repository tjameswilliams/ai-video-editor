import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";

export const queryTools: Record<string, ToolHandler> = {
  get_project_status: async (_args, projectId) => {
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
    if (!project) return { success: false, result: "Project not found" };

    const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    const trackData = [];
    for (const track of tracks) {
      const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, track.id));
      trackData.push({
        id: track.id,
        name: track.name,
        type: track.type,
        order: track.order,
        volume: track.volume,
        muted: track.muted,
        visible: track.visible,
        clips: clips.map((c) => ({
          id: c.id,
          type: c.type,
          fileName: c.fileName,
          offset: c.offset,
          duration: c.duration,
          trimStart: c.trimStart,
          trimEnd: c.trimEnd,
          width: c.width,
          height: c.height,
        })),
      });
    }

    return {
      success: true,
      result: {
        project: { id: project.id, name: project.name, resolution: project.resolution, frameRate: project.frameRate },
        tracks: trackData,
      },
    };
  },

  get_clip_info: async (args) => {
    const clipId = args.clip_id as string;
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    return { success: true, result: clip };
  },

  get_timeline_overview: async (_args, projectId) => {
    const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    const overview: string[] = [];

    for (const track of tracks) {
      const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, track.id));
      overview.push(`Track "${track.name}" (${track.type}, ID: ${track.id}):`);
      if (clips.length === 0) {
        overview.push("  (empty)");
      } else {
        for (const c of clips) {
          const off = c.offset || 0;
          const ts = c.trimStart || 0;
          const te = c.trimEnd || c.duration || 0;
          const effectiveDur = te - ts;
          overview.push(`  [${off.toFixed(1)}s - ${(off + effectiveDur).toFixed(1)}s] "${c.fileName}" (clip ${c.id})`);
        }
      }
    }

    return { success: true, result: overview.join("\n") };
  },
};

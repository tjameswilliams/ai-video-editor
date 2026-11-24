import type { ToolHandler } from "../types";
import { zoomRowsToRegions } from "../../../infographics/zoom";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { composeTimeline, getFilePath, resolveOverlayImagePath, type TimelineComposition, type OverlaySpec } from "../video";
import { normalizeClipSource } from "../sourceNormalize";

export const exportTools: Record<string, ToolHandler> = {
  compose_and_export: async (args, projectId) => {
    const format = (args.format as string) || "mp4";
    const resolutionOverride = args.resolution as string | undefined;
    const quality = (args.quality as string) || "medium";
    const crf = quality === "high" ? 18 : quality === "low" ? 28 : 23;

    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
    if (!project) return { success: false, result: "Project not found" };

    const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    const videoClips: TimelineComposition["videoClips"] = [];
    const videoClipIds: string[] = []; // parallel array to map clip IDs to indices
    const videoStoredNames = new Set<string>();
    const audioClips: TimelineComposition["audioClips"] = [];
    const overlays: OverlaySpec[] = [];
    const allTransitions: Array<{ clipAId: string; clipBId: string; type: string; duration: number }> = [];

    for (const track of tracks) {
      // `muted` only suppresses audio; video still renders when `visible`.
      // (`set_track_enabled` flips both flags together for "fully off".)

      if (track.type === "graphics" && track.visible) {
        const trackOverlays = await db.select().from(schema.overlays).where(eq(schema.overlays.trackId, track.id));
        for (const o of trackOverlays) {
          const props = JSON.parse(o.properties || "{}");
          overlays.push({
            type: o.type as "text" | "shape" | "image",
            component: o.component ?? undefined,
            startTime: o.startTime,
            endTime: o.endTime,
            x: o.x || 50,
            y: o.y || 50,
            width: o.width || 50,
            height: o.height || 10,
            rotation: o.rotation || 0,
            opacity: o.opacity || 1,
            anchorX: o.anchorX || 0.5,
            anchorY: o.anchorY || 0.5,
            properties: props,
            enterAnimation: o.enterAnimation || "none",
            exitAnimation: o.exitAnimation || "none",
            enterDuration: o.enterDuration || 0.5,
            exitDuration: o.exitDuration || 0.5,
            filePath: o.type === "image" ? resolveOverlayImagePath(props) : undefined,
          });
        }
        continue;
      }

      // Gather transitions for this track
      const trackTransitions = await db.select().from(schema.transitions)
        .where(eq(schema.transitions.trackId, track.id));
      allTransitions.push(...trackTransitions.map((t) => ({
        clipAId: t.clipAId, clipBId: t.clipBId, type: t.type, duration: t.duration || 1.0,
      })));

      const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, track.id));
      // Sort by offset for correct ordering
      clips.sort((a, b) => (a.offset || 0) - (b.offset || 0));
      for (const clip of clips) {
        if (clip.type === "video" && track.visible) {
          videoClipIds.push(clip.id);
          videoStoredNames.add(clip.filePath);
          // Zoom cuts, including tracked ones, built the same way as the
          // editor's export route.
          const zoomRows = await db.select().from(schema.clipZooms)
            .where(eq(schema.clipZooms.clipId, clip.id));
          const zooms = zoomRowsToRegions(zoomRows, {
            trimStart: clip.trimStart || 0,
            trimEnd: clip.trimEnd || clip.duration || 0,
            speed: clip.speed || 1,
            speedRampIn: clip.speedRampIn || 0,
            speedRampOut: clip.speedRampOut || 0,
            reverse: !!clip.reverse,
            flipH: !!clip.flipH,
            flipV: !!clip.flipV,
            rotation: clip.rotation ?? 0,
          });
          videoClips.push({
            zooms,
            filePath: getFilePath(clip.filePath),
            offset: clip.offset || 0,
            trimStart: clip.trimStart || 0,
            trimEnd: clip.trimEnd || clip.duration || 0,
            duration: clip.duration || 0,
            speed: clip.speed || 1,
            speedRampIn: clip.speedRampIn || 0,
            speedRampOut: clip.speedRampOut || 0,
            fadeIn: clip.fadeIn || 0,
            fadeOut: clip.fadeOut || 0,
            flipH: !!clip.flipH,
            flipV: !!clip.flipV,
            rotation: clip.rotation ?? 0,
            reverse: !!clip.reverse,
            backdropEffect: (clip.backdropEffect ?? track.backdropEffect ?? "none") as string,
            backdropIntensity: clip.backdropIntensity ?? track.backdropIntensity ?? 0.5,
            backdropColor: clip.backdropColor ?? track.backdropColor ?? "#000000",
            // Canvas position/size drives auto-crop ("crop to fill") and manual
            // repositioning; without these the crop would be lost on export.
            canvasX: clip.canvasX ?? 50,
            canvasY: clip.canvasY ?? 50,
            canvasWidth: clip.canvasWidth ?? 100,
            canvasHeight: clip.canvasHeight ?? 100,
          });
        }
        const hasAudio = clip.type === "audio" || (clip.type === "video" && clip.sampleRate);
        if (hasAudio && !clip.audioMuted && !track.muted) {
          audioClips.push({
            filePath: getFilePath(clip.filePath),
            offset: clip.offset || 0,
            trimStart: clip.trimStart || 0,
            trimEnd: clip.trimEnd || clip.duration || 0,
            duration: clip.duration || 0,
            volume: (clip.volume ?? 1.0) * (track.volume || 1.0),
            speed: clip.speed || 1,
            preservePitch: clip.preservePitch !== 0,
            speedRampIn: clip.speedRampIn || 0,
            speedRampOut: clip.speedRampOut || 0,
            fadeIn: clip.fadeIn || 0,
            fadeOut: clip.fadeOut || 0,
          });
        }
      }
    }

    // Map transitions from clip IDs to clip indices
    const compositionTransitions: TimelineComposition["transitions"] = [];
    for (const t of allTransitions) {
      const aIdx = videoClipIds.indexOf(t.clipAId);
      const bIdx = videoClipIds.indexOf(t.clipBId);
      if (aIdx >= 0 && bIdx >= 0) {
        compositionTransitions.push({
          clipAIndex: aIdx, clipBIndex: bIdx, type: t.type, duration: t.duration,
        });
      }
    }

    const resString = resolutionOverride || project.resolution || "1920x1080";
    const [w, h] = resString.split("x").map(Number);
    const outputId = newId();
    const outputPath = getFilePath(`export_${outputId}.${format}`);

    const composition: TimelineComposition = {
      resolution: { width: w, height: h },
      frameRate: project.frameRate || 30,
      duration: 0,
      videoClips,
      audioClips,
      overlays: overlays.length > 0 ? overlays : undefined,
      transitions: compositionTransitions.length > 0 ? compositionTransitions : undefined,
      crf,
      format,
    };

    // Same pre-export safety net as the HTTP export route: re-encode any
    // preview/export-hostile source in place and refresh its rows. No-op for
    // sources normalized on ingest.
    for (const storedName of videoStoredNames) {
      await normalizeClipSource(storedName);
    }

    const result = await composeTimeline(composition, outputPath);
    if (!result.success) return { success: false, result: `Export failed: ${result.error}` };

    return { success: true, result: { downloadUrl: `/api/uploads/export_${outputId}.${format}`, fileName: `${project.name}.${format}` } };
  },
};

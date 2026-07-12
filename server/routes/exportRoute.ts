import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { composeTimeline, getFilePath, resolveOverlayImagePath, type TimelineComposition, type VideoTrackSpec, type OverlaySpec } from "../lib/video";

const app = new Hono();

app.post("/projects/:projectId/export", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json().catch(() => ({}));
  const format = (body.format as string) || "mp4";
  const resolutionOverride = body.resolution as string | undefined;
  const quality = (body.quality as string) || "medium";

  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) return c.json({ error: "Project not found" }, 404);

  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  const videoClips: TimelineComposition["videoClips"] = [];
  const videoClipIds: string[] = [];
  const audioClips: TimelineComposition["audioClips"] = [];
  const overlays: OverlaySpec[] = [];
  const allTransitions: Array<{ clipAId: string; clipBId: string; type: string; duration: number }> = [];
  const videoTrackSpecs: VideoTrackSpec[] = [];

  for (const track of tracks) {
    // `muted` only suppresses audio; video still renders when `visible`.
    // (`set_track_enabled` flips both flags together for "fully off".)

    if (track.type === "graphics" && track.visible) {
      const trackOverlays = await db.select().from(schema.overlays).where(eq(schema.overlays.trackId, track.id));
      // Sort overlays by order within the track for correct z-stacking
      trackOverlays.sort((a: { order: number | null }, b: { order: number | null }) => (a.order ?? 0) - (b.order ?? 0));
      for (const o of trackOverlays) {
        const props = JSON.parse(o.properties || "{}");
        overlays.push({
          type: o.type as "text" | "shape" | "image",
          component: o.component ?? undefined,
          startTime: o.startTime, endTime: o.endTime,
          x: o.x || 50, y: o.y || 50, width: o.width || 50, height: o.height || 10,
          rotation: o.rotation || 0, opacity: o.opacity || 1,
          anchorX: o.anchorX || 0.5, anchorY: o.anchorY || 0.5,
          properties: props,
          enterAnimation: o.enterAnimation || "none", exitAnimation: o.exitAnimation || "none",
          enterDuration: o.enterDuration || 0.5, exitDuration: o.exitDuration || 0.5,
          filePath: o.type === "image" ? resolveOverlayImagePath(props) : undefined,
          trackOrder: track.order || 0,
          overlayOrder: o.order ?? 0,
        });
      }
      continue;
    }

    const trackTransitions = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, track.id));
    allTransitions.push(...trackTransitions.map((t) => ({
      clipAId: t.clipAId, clipBId: t.clipBId, type: t.type, duration: t.duration || 1.0,
    })));

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, track.id));
    clips.sort((a, b) => (a.offset || 0) - (b.offset || 0));

    // Build per-track video clip list for multi-track compositing
    const trackVideoClipIds: string[] = [];
    const trackVideoClips: VideoTrackSpec["clips"] = [];

    for (const clip of clips) {
      if (clip.type === "video" && track.visible) {
        videoClipIds.push(clip.id);
        trackVideoClipIds.push(clip.id);
        // Resolve track-level backdrop with any clip-level override.
        const backdropEffect = (clip.backdropEffect ?? track.backdropEffect ?? "none") as string;
        const backdropIntensity = clip.backdropIntensity ?? track.backdropIntensity ?? 0.5;
        const backdropColor = clip.backdropColor ?? track.backdropColor ?? "#000000";
        const zoomRows = await db.select().from(schema.clipZooms)
          .where(eq(schema.clipZooms.clipId, clip.id));
        const zooms = zoomRows.map((z: typeof schema.clipZooms.$inferSelect) => ({
          startTime: z.startTime,
          endTime: z.endTime,
          transitionIn: z.transitionIn ?? 0.4,
          transitionOut: z.transitionOut ?? 0.4,
          targetX: z.targetX ?? 50,
          targetY: z.targetY ?? 50,
          scale: z.scale ?? 2,
          easing: (z.easing ?? "easeInOut") as "linear" | "easeIn" | "easeOut" | "easeInOut",
        }));
        const clipSpec = {
          filePath: getFilePath(clip.filePath),
          offset: clip.offset || 0,
          trimStart: clip.trimStart || 0,
          trimEnd: clip.trimEnd || clip.duration || 0,
          duration: clip.duration || 0,
          speed: clip.speed || 1,
          fadeIn: clip.fadeIn || 0,
          fadeOut: clip.fadeOut || 0,
          chromaKeyEnabled: !!clip.chromaKeyEnabled,
          chromaKeyColor: clip.chromaKeyColor || "#00ff00",
          chromaKeySimilarity: clip.chromaKeySimilarity ?? 0.3,
          chromaKeyBlend: clip.chromaKeyBlend ?? 0.05,
          canvasX: clip.canvasX ?? 50,
          canvasY: clip.canvasY ?? 50,
          canvasWidth: clip.canvasWidth ?? 100,
          canvasHeight: clip.canvasHeight ?? 100,
          backdropEffect, backdropIntensity, backdropColor,
          zooms,
        };
        videoClips.push(clipSpec);
        trackVideoClips.push(clipSpec);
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
          fadeIn: clip.fadeIn || 0,
          fadeOut: clip.fadeOut || 0,
        });
      }
    }

    // Build per-track transitions
    if (trackVideoClips.length > 0) {
      const trackCompositionTransitions: VideoTrackSpec["transitions"] = [];
      for (const t of allTransitions) {
        const aIdx = trackVideoClipIds.indexOf(t.clipAId);
        const bIdx = trackVideoClipIds.indexOf(t.clipBId);
        if (aIdx >= 0 && bIdx >= 0) {
          trackCompositionTransitions.push({ clipAIndex: aIdx, clipBIndex: bIdx, type: t.type, duration: t.duration });
        }
      }
      videoTrackSpecs.push({
        trackOrder: track.order || 0,
        clips: trackVideoClips,
        transitions: trackCompositionTransitions.length > 0 ? trackCompositionTransitions : undefined,
      });
    }
  }

  const compositionTransitions: TimelineComposition["transitions"] = [];
  for (const t of allTransitions) {
    const aIdx = videoClipIds.indexOf(t.clipAId);
    const bIdx = videoClipIds.indexOf(t.clipBId);
    if (aIdx >= 0 && bIdx >= 0) {
      compositionTransitions.push({ clipAIndex: aIdx, clipBIndex: bIdx, type: t.type, duration: t.duration });
    }
  }

  const resString = resolutionOverride || project.resolution || "1920x1080";
  const [w, h] = resString.split("x").map(Number);
  // Design resolution the project (and its overlays) was authored at — used
  // to size infographic renders so text stays proportional to the overlay
  // box when the export resolution differs. Falls back to the export
  // resolution when the project has none set.
  const designResString = project.resolution || resString;
  const [dw, dh] = designResString.split("x").map(Number);
  const outputId = newId();
  const outputPath = getFilePath(`export_${outputId}.${format}`);
  const crf = quality === "high" ? 18 : quality === "low" ? 28 : 23;
  const fileName = `${project.name}.${format}`;

  const composition: TimelineComposition = {
    resolution: { width: w, height: h },
    designResolution: { width: dw, height: dh },
    frameRate: project.frameRate || 30,
    duration: 0,
    videoClips,
    audioClips,
    overlays: overlays.length > 0 ? overlays : undefined,
    transitions: compositionTransitions.length > 0 ? compositionTransitions : undefined,
    videoTracks: videoTrackSpecs.length > 0 ? videoTrackSpecs : undefined,
    crf,
    format,
  };

  // Estimate total duration for progress
  const totalDuration = videoClips.reduce((sum, c) => sum + (c.trimEnd - c.trimStart), 0);

  // SSE response with progress
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      function sendEvent(eventType: string, data: unknown) {
        controller.enqueue(encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`));
      }

      try {
        sendEvent("progress", { percent: 0, stage: "Preparing export..." });

        const result = await composeTimeline(composition, outputPath, (timeSeconds) => {
          const percent = totalDuration > 0 ? Math.min(99, Math.round((timeSeconds / totalDuration) * 100)) : 50;
          sendEvent("progress", { percent, stage: "Rendering..." });
        });

        if (!result.success) {
          // Mirror the FFmpeg failure to the server console — the SSE stream
          // is the only other consumer, so without this log a failed export
          // disappears into the client UI without leaving a server-side trail
          // to diagnose against.
          console.error("[export] composeTimeline failed:\n" + (result.error || "(no error message)"));
          sendEvent("error", { error: result.error || "Export failed" });
        } else {
          sendEvent("progress", { percent: 100, stage: "Done!" });
          sendEvent("done", { downloadUrl: `/api/uploads/export_${outputId}.${format}`, fileName });
        }
      } catch (err: unknown) {
        console.error("[export] threw:", err);
        sendEvent("error", { error: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
});

export default app;

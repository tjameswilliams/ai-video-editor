import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { composeTimeline, getFilePath, type TimelineComposition, type OverlaySpec } from "../lib/video";

const app = new Hono();

app.post("/projects/:projectId/export", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json().catch(() => ({}));
  const format = (body.format as string) || "mp4";

  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) return c.json({ error: "Project not found" }, 404);

  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  const videoClips: TimelineComposition["videoClips"] = [];
  const videoClipIds: string[] = [];
  const audioClips: TimelineComposition["audioClips"] = [];
  const overlays: OverlaySpec[] = [];
  const allTransitions: Array<{ clipAId: string; clipBId: string; type: string; duration: number }> = [];

  for (const track of tracks) {
    if (track.muted) continue;

    if (track.type === "graphics" && track.visible) {
      const trackOverlays = await db.select().from(schema.overlays).where(eq(schema.overlays.trackId, track.id));
      for (const o of trackOverlays) {
        const props = JSON.parse(o.properties || "{}");
        overlays.push({
          type: o.type as "text" | "shape" | "image",
          startTime: o.startTime, endTime: o.endTime,
          x: o.x || 50, y: o.y || 50, width: o.width || 50, height: o.height || 10,
          rotation: o.rotation || 0, opacity: o.opacity || 1,
          anchorX: o.anchorX || 0.5, anchorY: o.anchorY || 0.5,
          properties: props,
          enterAnimation: o.enterAnimation || "none", exitAnimation: o.exitAnimation || "none",
          enterDuration: o.enterDuration || 0.5, exitDuration: o.exitDuration || 0.5,
          filePath: o.type === "image" ? getFilePath(props.filePath || "") : undefined,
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
    for (const clip of clips) {
      if (clip.type === "video" && track.visible) {
        videoClipIds.push(clip.id);
        videoClips.push({
          filePath: getFilePath(clip.filePath),
          offset: clip.offset || 0,
          trimStart: clip.trimStart || 0,
          trimEnd: clip.trimEnd || clip.duration || 0,
          duration: clip.duration || 0,
          speed: clip.speed || 1,
          fadeIn: clip.fadeIn || 0,
          fadeOut: clip.fadeOut || 0,
        });
      }
      const hasAudio = clip.type === "audio" || (clip.type === "video" && clip.sampleRate);
      if (hasAudio && !clip.audioMuted) {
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
  }

  const compositionTransitions: TimelineComposition["transitions"] = [];
  for (const t of allTransitions) {
    const aIdx = videoClipIds.indexOf(t.clipAId);
    const bIdx = videoClipIds.indexOf(t.clipBId);
    if (aIdx >= 0 && bIdx >= 0) {
      compositionTransitions.push({ clipAIndex: aIdx, clipBIndex: bIdx, type: t.type, duration: t.duration });
    }
  }

  const [w, h] = (project.resolution || "1920x1080").split("x").map(Number);
  const outputId = newId();
  const outputPath = getFilePath(`export_${outputId}.${format}`);
  const fileName = `${project.name}.${format}`;

  const composition: TimelineComposition = {
    resolution: { width: w, height: h },
    frameRate: project.frameRate || 30,
    duration: 0,
    videoClips,
    audioClips,
    overlays: overlays.length > 0 ? overlays : undefined,
    transitions: compositionTransitions.length > 0 ? compositionTransitions : undefined,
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
          sendEvent("error", { error: result.error || "Export failed" });
        } else {
          sendEvent("progress", { percent: 100, stage: "Done!" });
          sendEvent("done", { downloadUrl: `/api/uploads/export_${outputId}.${format}`, fileName });
        }
      } catch (err: unknown) {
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

import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { composeTimeline, getFilePath, resolveOverlayImagePath, getMediaInfo, type TimelineComposition, type VideoTrackSpec, type OverlaySpec } from "../lib/video";
import { normalizeClipSource } from "../lib/sourceNormalize";
import { applyBakedSource, resolveBakedSources } from "../lib/effectBakes";
import { mergeEffectFields } from "../../infographics/clipEffects";
import { zoomRowsToRegions } from "../../infographics/zoom";
import { scheduleRemotionCachePrune } from "../lib/remotionCachePrune";

const app = new Hono();

app.post("/projects/:projectId/export", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json().catch(() => ({}));
  const format = (body.format as string) || "mp4";
  const resolutionOverride = body.resolution as string | undefined;
  const quality = (body.quality as string) || "medium";
  // Client-rendered GPU effect intermediates (clipId -> bake_<key>.mp4).
  // Bakes are already H.264 8-bit, so they skip source normalization.
  const bakedSources = resolveBakedSources(body.bakedSources);

  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) return c.json({ error: "Project not found" }, 404);

  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  const videoClips: TimelineComposition["videoClips"] = [];
  const videoClipIds: string[] = [];
  // Stored (uploads/) names of every video source, for pre-export normalization.
  const videoStoredNames = new Set<string>();
  const audioClips: TimelineComposition["audioClips"] = [];
  const overlays: OverlaySpec[] = [];
  const allTransitions: Array<{ clipAId: string; clipBId: string; type: string; duration: number }> = [];
  const videoTrackSpecs: VideoTrackSpec[] = [];

  for (const track of tracks) {
    // Hiding a VIDEO track (`visible=0`) drops its whole layer - picture AND its
    // embedded audio - to match the preview. `muted` suppresses audio only.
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
        const bakedName = bakedSources.get(clip.id);
        if (!bakedName) videoStoredNames.add(clip.filePath);
        // Resolve track-level backdrop with any clip-level override.
        const backdropEffect = (clip.backdropEffect ?? track.backdropEffect ?? "none") as string;
        const backdropIntensity = clip.backdropIntensity ?? track.backdropIntensity ?? 0.5;
        const backdropColor = clip.backdropColor ?? track.backdropColor ?? "#000000";
        const zoomRows = await db.select().from(schema.clipZooms)
          .where(eq(schema.clipZooms.clipId, clip.id));
        // Tracked zooms get their path built here, against this clip's trim,
        // speed and orientation, by the same helper the preview uses.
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
        // Track-level effects apply unless the clip enables the same effect.
        // Opaque effects arrive pre-baked; chroma key still runs here.
        const effects = mergeEffectFields(track, clip);
        const rawSpec = {
          filePath: getFilePath(clip.filePath),
          offset: clip.offset || 0,
          trimStart: clip.trimStart || 0,
          trimEnd: clip.trimEnd || clip.duration || 0,
          duration: clip.duration || 0,
          speed: clip.speed || 1,
          fadeIn: clip.fadeIn || 0,
          fadeOut: clip.fadeOut || 0,
          flipH: !!clip.flipH,
          flipV: !!clip.flipV,
          rotation: clip.rotation ?? 0,
          reverse: !!clip.reverse,
          chromaKeyEnabled: !!effects.chromaKeyEnabled,
          chromaKeyColor: effects.chromaKeyColor || "#00ff00",
          chromaKeySimilarity: effects.chromaKeySimilarity ?? 0.3,
          chromaKeyBlend: effects.chromaKeyBlend ?? 0.05,
          canvasX: clip.canvasX ?? 50,
          canvasY: clip.canvasY ?? 50,
          canvasWidth: clip.canvasWidth ?? 100,
          canvasHeight: clip.canvasHeight ?? 100,
          backdropEffect, backdropIntensity, backdropColor,
          zooms,
        };
        const clipSpec = bakedName ? applyBakedSource(rawSpec, getFilePath(bakedName)) : rawSpec;
        videoClips.push(clipSpec);
        trackVideoClips.push(clipSpec);
      }
      // A hidden VIDEO track contributes neither picture (excluded above) nor
      // sound - matching the preview, where hiding removes the track's whole
      // layer (video + its embedded audio). Audio-type tracks stay governed by
      // `muted`, not visibility.
      const hiddenVideoTrack = track.type === "video" && !track.visible;
      let clipHasAudio = clip.type === "audio" || (clip.type === "video" && !!clip.sampleRate);
      // Older reaction/imported clips can be missing probed audio metadata, which
      // would silently drop their sound (the amix gate keys on sampleRate). Probe
      // on demand and backfill so the audio is included now and cached for next
      // time. Only runs for clips that lack the metadata, so it's a rare cost.
      if (clip.type === "video" && !clip.sampleRate) {
        const probed = await getMediaInfo(getFilePath(clip.filePath)).catch(() => null);
        if (probed?.hasAudio) {
          clipHasAudio = true;
          await db.update(schema.clips).set({
            sampleRate: probed.sampleRate ?? null,
            channels: probed.channels ?? null,
            audioCodec: probed.audioCodec ?? null,
          }).where(eq(schema.clips.id, clip.id)).catch(() => {});
        }
      }
      if (clipHasAudio && !clip.audioMuted && !track.muted && !hiddenVideoTrack) {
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
  // Design resolution the project (and its overlays) was authored at - used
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
      // A long export can outlive the client's EventSource connection. When the
      // client disconnects the runtime closes `controller`, but composeTimeline
      // keeps running and its ffmpeg progress callback fires from a socket-data
      // event tick - OUTSIDE the try/catch below - so an unguarded enqueue()
      // throws ERR_INVALID_STATE ("Controller is already closed") as an uncaught
      // exception and takes down the Electron main process. Guard every send.
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      function sendEvent(eventType: string, data: unknown) {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          // Client vanished between the `closed` check and here - stop emitting.
          closed = true;
        }
      }

      // Client navigated away / cancelled: stop forwarding progress. The export
      // itself continues in the background so its render cache still warms.
      c.req.raw.signal.addEventListener("abort", close, { once: true });

      try {
        sendEvent("progress", { percent: 0, stage: "Preparing export..." });

        // Normalize any browser/export-unfriendly source clips (e.g. YouTube
        // VP9/AV1, often 10-bit) to H.264 8-bit in place so they composite (and
        // preview) correctly. Uploads are normalized on ingest now, so this is
        // a safety net for files that arrived by other routes; it is a no-op
        // for already-friendly files. When it does transcode, the clip/asset
        // rows are refreshed so the stored dimensions match the new file.
        let normalized = 0;
        for (const storedName of videoStoredNames) {
          if (await normalizeClipSource(storedName)) {
            normalized++;
            sendEvent("progress", { percent: 0, stage: `Converting clip ${normalized}…` });
          }
        }

        const result = await composeTimeline(composition, outputPath, (timeSeconds) => {
          const percent = totalDuration > 0 ? Math.min(99, Math.round((timeSeconds / totalDuration) * 100)) : 50;
          sendEvent("progress", { percent, stage: "Rendering..." });
        });

        if (!result.success) {
          // Mirror the FFmpeg failure to the server console - the SSE stream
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
        close();
        scheduleRemotionCachePrune();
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

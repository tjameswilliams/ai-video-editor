import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getMediaInfoForUpload, getFilePath, generateWaveformData, computeEffectiveDuration, transcodeToH264Mp4, ensureExportFriendlyVideo } from "../lib/video";
import { generateThumbnails } from "../lib/thumbnails";
import { resolve } from "path";
import { getUploadsDir } from "../lib/config";
import { existsSync, mkdirSync, statSync } from "fs";
import { writeFile, rm } from "fs/promises";
import { planReactionClips, type MediaInfo, type ClipSpec } from "../lib/reactionPlacement";
import type { ReactionSession } from "../lib/reactionTypes";
import { stitchClips } from "../lib/stitch";
import { downsampleClips } from "../lib/downsample";

const app = new Hono();

// List tracks for a project (with clips)
app.get("/projects/:projectId/tracks", async (c) => {
  const projectId = c.req.param("projectId");
  const tracks = await db.select().from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId))
    .orderBy(asc(schema.tracks.order));

  const result = [];
  for (const track of tracks) {
    const clips = await db.select().from(schema.clips)
      .where(eq(schema.clips.trackId, track.id))
      .orderBy(asc(schema.clips.offset));
    const clipsWithZooms = await Promise.all(clips.map(async (clip: typeof schema.clips.$inferSelect) => {
      if (clip.type !== "video") {
        return {
          ...clip,
          zooms: [] as Array<typeof schema.clipZooms.$inferSelect>,
          hotspots: [] as Array<typeof schema.hotspots.$inferSelect>,
          effectWindows: [] as Array<typeof schema.effectWindows.$inferSelect>,
        };
      }
      const [zooms, hotspots, effectWindows] = await Promise.all([
        db.select().from(schema.clipZooms)
          .where(eq(schema.clipZooms.clipId, clip.id))
          .orderBy(asc(schema.clipZooms.startTime)),
        db.select().from(schema.hotspots)
          .where(eq(schema.hotspots.clipId, clip.id))
          .orderBy(asc(schema.hotspots.time)),
        db.select().from(schema.effectWindows)
          .where(eq(schema.effectWindows.clipId, clip.id))
          .orderBy(asc(schema.effectWindows.startTime)),
      ]);
      return { ...clip, zooms, hotspots, effectWindows };
    }));
    const trackTransitions = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, track.id));
    const trackEffectWindows = await db.select().from(schema.effectWindows)
      .where(eq(schema.effectWindows.trackId, track.id))
      .orderBy(asc(schema.effectWindows.startTime));
    if (track.type === "graphics") {
      const overlays = await db.select().from(schema.overlays)
        .where(eq(schema.overlays.trackId, track.id))
        .orderBy(asc(schema.overlays.startTime));
      result.push({ ...track, clips: clipsWithZooms, overlays, transitions: trackTransitions, effectWindows: trackEffectWindows });
    } else {
      result.push({ ...track, clips: clipsWithZooms, overlays: [], transitions: trackTransitions, effectWindows: trackEffectWindows });
    }
  }
  return c.json(result);
});

// Upload a media file and create a track + clip
app.post("/projects/:projectId/tracks/upload", async (c) => {
  const projectId = c.req.param("projectId");
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  if (!file) return c.json({ error: "No file provided" }, 400);

  const trackId = newId();
  const clipId = newId();
  const ext = file.name.split(".").pop() || "mp4";
  const storedName = `${clipId}.${ext}`;

  const uploadsDir = getUploadsDir();
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });

  const filePath = resolve(uploadsDir, storedName);
  const arrayBuffer = await file.arrayBuffer();
  await writeFile(filePath, Buffer.from(arrayBuffer));

  // Normalize before probing so the stored dimensions/codec describe the file
  // the preview and export will actually read. Phone HEVC in particular gets
  // its rotation applied differently by Chromium and ffmpeg; re-encoding to
  // H.264 here bakes the orientation in once, so both agree from the start
  // instead of the first export silently rewriting the file underneath the
  // clip's metadata.
  await ensureExportFriendlyVideo(filePath).catch((err) => {
    console.warn("[upload] source normalization failed, keeping original:", storedName, err);
  });

  const info = await getMediaInfoForUpload(filePath);
  const now = new Date().toISOString();
  const trackType = info.hasVideo ? "video" : "audio";

  // Count existing tracks for order
  const existing = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));

  await db.insert(schema.tracks).values({
    id: trackId,
    projectId,
    name: file.name.replace(/\.[^.]+$/, ""),
    type: trackType,
    order: existing.length,
    createdAt: now,
    updatedAt: now,
  });

  const clipData: any = {
    id: clipId,
    trackId,
    type: trackType,
    filePath: storedName,
    fileName: file.name,
    duration: info.duration,
    trimStart: 0,
    trimEnd: info.duration,
    offset: 0,
    order: 0,
    createdAt: now,
    updatedAt: now,
  };

  if (info.hasVideo) {
    clipData.width = info.width;
    clipData.height = info.height;
    clipData.frameRate = info.frameRate;
    clipData.codec = info.videoCodec;
    const thumbDir = await generateThumbnails(clipId, filePath, info.duration);
    clipData.thumbnailsPath = thumbDir;
  }

  if (info.hasAudio) {
    clipData.sampleRate = info.sampleRate;
    clipData.channels = info.channels;
    if (!info.hasVideo) {
      const waveform = await generateWaveformData(filePath);
      clipData.waveformData = JSON.stringify(waveform);
    }
  }

  await db.insert(schema.clips).values(clipData);

  // Track as an asset in the library
  await db.insert(schema.assets).values({
    id: newId(),
    projectId,
    type: trackType,
    filePath: storedName,
    fileName: file.name,
    generationTool: "user_upload",
    width: info.hasVideo ? info.width : undefined,
    height: info.hasVideo ? info.height : undefined,
    duration: info.duration,
    fileSize: statSync(filePath).size,
    onTimeline: 1,
    createdAt: now,
    updatedAt: now,
  });

  const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  return c.json({ ...track, clips }, 201);
});

// Upload a reaction take + its captured session, sliced into a synced
// Reaction (webcam, PiP over sources) track and a Source track. See
// server/lib/reactionPlacement.ts for the layout math.
app.post("/projects/:projectId/tracks/reaction-upload", async (c) => {
  const projectId = c.req.param("projectId");
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  const sessionRaw = formData.get("session");
  const anchor = Number(formData.get("anchor") ?? 0) || 0;
  if (!file) return c.json({ error: "No file provided" }, 400);
  if (typeof sessionRaw !== "string") return c.json({ error: "No session provided" }, 400);

  let session: ReactionSession;
  try { session = JSON.parse(sessionRaw); } catch { return c.json({ error: "Invalid session JSON" }, 400); }
  if (!session?.segments?.length) return c.json({ error: "Session has no segments" }, 400);

  // 1. Persist the take, then NORMALIZE it to a clean, seekable H.264 MP4. The
  //    take gets sliced into many clips and overlaid as a PiP, which browser
  //    WebM/fragmented-MP4 captures handle unreliably (sparse keyframes, no seek
  //    index) - so re-encode once here before slicing.
  const takeKey = newId();
  const uploadsDir = getUploadsDir();
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });
  const rawExt = file.name.split(".").pop() || "webm";
  const rawPath = resolve(uploadsDir, `${takeKey}_raw.${rawExt}`);
  const arrayBuffer = await file.arrayBuffer();
  await writeFile(rawPath, Buffer.from(arrayBuffer));

  const storedName = `${takeKey}.mp4`;
  const filePath = resolve(uploadsDir, storedName);
  const normalized = await transcodeToH264Mp4(rawPath, filePath);
  await rm(rawPath, { force: true }).catch(() => {});
  if (!normalized) return c.json({ error: "Failed to process the recording (transcode)." }, 500);

  const info = await getMediaInfoForUpload(filePath);
  const now = new Date().toISOString();
  const takeThumbs = info.hasVideo ? await generateThumbnails(takeKey, filePath, info.duration) : null;

  await db.insert(schema.assets).values({
    id: newId(), projectId, type: "video", filePath: storedName, fileName: file.name,
    generationTool: "reaction_recording",
    width: info.hasVideo ? info.width : undefined, height: info.hasVideo ? info.height : undefined,
    duration: info.duration, fileSize: statSync(filePath).size, onTimeline: 1,
    createdAt: now, updatedAt: now,
  });

  // 2. Resolve the reacted-to source clips (they already exist on the review track).
  const sources = new Map<string, MediaInfo>();
  for (const id of new Set(session.segments.map((s) => s.sourceClipId))) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, id));
    if (clip) sources.set(id, {
      filePath: clip.filePath, fileName: clip.fileName, duration: clip.duration ?? 0,
      width: clip.width, height: clip.height, frameRate: clip.frameRate, codec: clip.codec,
      thumbnailsPath: clip.thumbnailsPath,
      sampleRate: clip.sampleRate, channels: clip.channels, audioCodec: clip.audioCodec,
    });
  }

  const take: MediaInfo = {
    filePath: storedName, fileName: file.name, duration: info.duration,
    width: info.width, height: info.height, frameRate: info.frameRate,
    codec: info.videoCodec, thumbnailsPath: takeThumbs,
    sampleRate: info.sampleRate, channels: info.channels, audioCodec: info.audioCodec,
  };
  // Project frame dimensions → cover-crop the source clips so a landscape source
  // fills a vertical project rather than letterboxing.
  const [proj] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  const [fw, fh] = (proj?.resolution || "1920x1080").split("x").map(Number);
  const frame = fw && fh ? { width: fw, height: fh } : undefined;
  const layout = session.layout === "split-screen-top" ? "split-screen-top" : "overlay-fill";
  const plan = planReactionClips(session, take, sources, anchor, layout, frame);

  // 3. Reaction/Source go on top (lower order = foreground in the preview), so
  //    push existing tracks down by two slots.
  const existing = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of existing) {
    await db.update(schema.tracks).set({ order: (t.order ?? 0) + 2, updatedAt: now }).where(eq(schema.tracks.id, t.id));
  }
  const reactionTrackId = newId();
  const sourceTrackId = newId();
  await db.insert(schema.tracks).values([
    { id: reactionTrackId, projectId, name: "🎬 Reaction", type: "video", order: 0, color: "#a855f7", createdAt: now, updatedAt: now },
    { id: sourceTrackId, projectId, name: "🎬 Source", type: "video", order: 1, color: "#0ea5e9", createdAt: now, updatedAt: now },
  ]);

  // 4. Materialize the planned clips.
  const toRow = (s: ClipSpec, trackId: string) => ({
    id: newId(), trackId, type: "video" as const,
    filePath: s.filePath, fileName: s.fileName, duration: s.duration,
    trimStart: s.trimStart, trimEnd: s.trimEnd, offset: s.offset, order: s.order,
    width: s.width ?? undefined, height: s.height ?? undefined,
    frameRate: s.frameRate ?? undefined, codec: s.codec ?? undefined,
    thumbnailsPath: s.thumbnailsPath ?? undefined,
    sampleRate: s.sampleRate ?? undefined, channels: s.channels ?? undefined, audioCodec: s.audioCodec ?? undefined,
    canvasX: s.canvasX, canvasY: s.canvasY, canvasWidth: s.canvasWidth, canvasHeight: s.canvasHeight,
    locked: s.locked ?? 0,
    createdAt: now, updatedAt: now,
  });
  const reactionRows = plan.reactionClips.map((s) => toRow(s, reactionTrackId));
  const sourceRows = plan.sourceClips.map((s) => toRow(s, sourceTrackId));
  if (reactionRows.length) await db.insert(schema.clips).values(reactionRows);
  if (sourceRows.length) await db.insert(schema.clips).values(sourceRows);

  return c.json({
    success: true, reactionTrackId, sourceTrackId,
    reactionClips: reactionRows.length, sourceClips: sourceRows.length,
  }, 201);
});

// Stitch adjacent clips into one (lossless merge when possible, else re-encode).
app.post("/projects/:projectId/clips/stitch", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json().catch(() => ({}));
  const clipIds = Array.isArray(body.clipIds) ? (body.clipIds as string[]) : [];
  const result = await stitchClips(projectId, clipIds);
  if (!result.success) return c.json({ error: result.error }, 400);
  return c.json(result.result);
});

function parseTargetResolution(body: Record<string, unknown>): { width: number; height: number } | null {
  const width = Math.round(Number(body.width));
  const height = Math.round(Number(body.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 16 || height < 16) return null;
  return { width, height };
}

// Downsample every oversized video clip source on a track to fit the target
// resolution (re-encodes the files in place; aspect preserved, never upscales).
app.post("/tracks/:id/downsample", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const target = parseTargetResolution(body);
  if (!target) return c.json({ error: "width and height (min 16) are required" }, 400);
  const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, id));
  const result = await downsampleClips(clips, target);
  if (!result.success) return c.json({ error: result.error }, 500);
  return c.json(result.result);
});

// Downsample a single clip's source file to fit the target resolution.
app.post("/clips/:clipId/downsample", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json().catch(() => ({}));
  const target = parseTargetResolution(body);
  if (!target) return c.json({ error: "width and height (min 16) are required" }, 400);
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);
  const result = await downsampleClips([clip], target);
  if (!result.success) return c.json({ error: result.error }, 500);
  return c.json(result.result);
});

// Pack a track's clips end to end in start-time order, closing the gaps left
// by trimming. Undoable: registers a UI-sourced undo group.
app.post("/tracks/:id/close-gaps", async (c) => {
  const id = c.req.param("id");
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, id));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const { executeToolCall } = await import("../lib/toolExecutor");
  const result = await executeToolCall("close_track_gaps", { track_id: id }, track.projectId, {
    groupId: newId(),
    seq: 0,
  });
  return c.json(result);
});

// Update a track
app.put("/tracks/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  await db.update(schema.tracks).set({ ...body, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, id));
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, id));
  return c.json(track);
});

// Delete a track
app.delete("/tracks/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.tracks).where(eq(schema.tracks.id, id));
  return c.json({ success: true });
});

// Upload a clip to an existing track (append at end)
app.post("/tracks/:trackId/clips/upload", async (c) => {
  const trackId = c.req.param("trackId");
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  if (!file) return c.json({ error: "No file provided" }, 400);

  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);

  const clipId = newId();
  const ext = file.name.split(".").pop() || "mp4";
  const storedName = `${clipId}.${ext}`;

  const uploadsDir = getUploadsDir();
  if (!existsSync(uploadsDir)) mkdirSync(uploadsDir, { recursive: true });

  const filePath = resolve(uploadsDir, storedName);
  const arrayBuffer = await file.arrayBuffer();
  await writeFile(filePath, Buffer.from(arrayBuffer));

  // See the project-level upload route: bake orientation / codec now so the
  // preview and export read the same pixels.
  await ensureExportFriendlyVideo(filePath).catch((err) => {
    console.warn("[upload] source normalization failed, keeping original:", storedName, err);
  });

  const info = await getMediaInfoForUpload(filePath);
  const now = new Date().toISOString();

  // Compute offset: place after the last clip on the track
  const existingClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  let maxEnd = 0;
  for (const c of existingClips) {
    const clipEnd = (c.offset || 0) + computeEffectiveDuration(
      (c.trimEnd || c.duration || 0) - (c.trimStart || 0),
      c.speed || 1, c.speedRampIn || 0, c.speedRampOut || 0
    );
    if (clipEnd > maxEnd) maxEnd = clipEnd;
  }

  const clipData: any = {
    id: clipId,
    trackId,
    type: info.hasVideo ? "video" : "audio",
    filePath: storedName,
    fileName: file.name,
    duration: info.duration,
    trimStart: 0,
    trimEnd: info.duration,
    offset: maxEnd,
    order: existingClips.length,
    createdAt: now,
    updatedAt: now,
  };

  if (info.hasVideo) {
    clipData.width = info.width;
    clipData.height = info.height;
    clipData.frameRate = info.frameRate;
    clipData.codec = info.videoCodec;
    const thumbDir = await generateThumbnails(clipId, filePath, info.duration);
    clipData.thumbnailsPath = thumbDir;
  }

  if (info.hasAudio) {
    clipData.sampleRate = info.sampleRate;
    clipData.channels = info.channels;
    if (!info.hasVideo) {
      const waveform = await generateWaveformData(filePath);
      clipData.waveformData = JSON.stringify(waveform);
    }
  }

  await db.insert(schema.clips).values(clipData);

  // Track as an asset in the library
  await db.insert(schema.assets).values({
    id: newId(),
    projectId: track.projectId,
    type: info.hasVideo ? "video" : "audio",
    filePath: storedName,
    fileName: file.name,
    generationTool: "user_upload",
    width: info.hasVideo ? info.width : undefined,
    height: info.hasVideo ? info.height : undefined,
    duration: info.duration,
    fileSize: statSync(filePath).size,
    onTimeline: 1,
    createdAt: now,
    updatedAt: now,
  });

  return c.json({ success: true, clipId }, 201);
});

// Move a clip to a different track
app.put("/clips/:clipId/move", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json();
  const { targetTrackId } = body;

  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);

  const [targetTrack] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, targetTrackId));
  if (!targetTrack) return c.json({ error: "Target track not found" }, 404);

  const sourceTrackId = clip.trackId;
  const now = new Date().toISOString();

  await db.update(schema.clips)
    .set({ trackId: targetTrackId, updatedAt: now })
    .where(eq(schema.clips.id, clipId));

  return c.json({ success: true, sourceTrackId });
});

// Duplicate a clip at a new offset
app.post("/clips/:clipId/duplicate", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json();
  const { offset } = body;

  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);

  const now = new Date().toISOString();
  const newId_ = newId();
  const { id: _id, createdAt: _ca, updatedAt: _ua, ...rest } = clip;
  await db.insert(schema.clips).values({
    ...rest,
    id: newId_,
    offset: offset ?? clip.offset,
    createdAt: now,
    updatedAt: now,
  });

  return c.json({ success: true, clipId: newId_ }, 201);
});

// Reorder tracks
app.put("/projects/:projectId/tracks/reorder", async (c) => {
  const body = await c.req.json();
  const { trackIds } = body;
  for (let i = 0; i < trackIds.length; i++) {
    await db.update(schema.tracks).set({ order: i, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackIds[i]));
  }
  return c.json({ success: true });
});

// Update a clip
app.put("/clips/:clipId", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json();

  // Get clip before update for cascade comparison
  const [before] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));

  await db.update(schema.clips).set({ ...body, updatedAt: new Date().toISOString() }).where(eq(schema.clips.id, clipId));
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));

  // Cascade offset/trim changes to locked linked audio
  if (before && before.type === "video") {
    const { cascadeMove, cascadeTrim } = await import("../lib/linkedClipCascade");
    const newOffset = clip.offset || 0;
    const oldOffset = before.offset || 0;
    if (newOffset !== oldOffset) {
      await cascadeMove(clipId, newOffset, oldOffset);
    }
    const newTs = clip.trimStart || 0;
    const newTe = clip.trimEnd || clip.duration || 0;
    const oldTs = before.trimStart || 0;
    const oldTe = before.trimEnd || before.duration || 0;
    if (newTs !== oldTs || newTe !== oldTe) {
      await cascadeTrim(clipId, oldTs, oldTe, newTs, newTe);
    }
  }

  // Ripple subsequent clips when speed or ramp changes
  if (before) {
    const oldSpeed = before.speed || 1;
    const newSpeed = clip.speed || 1;
    const oldRi = before.speedRampIn || 0;
    const oldRo = before.speedRampOut || 0;
    const newRi = clip.speedRampIn || 0;
    const newRo = clip.speedRampOut || 0;
    if (oldSpeed !== newSpeed || oldRi !== newRi || oldRo !== newRo) {
      const ts = clip.trimStart || 0;
      const te = clip.trimEnd || clip.duration || 0;
      const rawDur = te - ts;
      const oldEffective = computeEffectiveDuration(rawDur, oldSpeed, oldRi, oldRo);
      const newEffective = computeEffectiveDuration(rawDur, newSpeed, newRi, newRo);
      const delta = newEffective - oldEffective;
      const clipEnd = (before.offset || 0) + oldEffective;
      const now = new Date().toISOString();

      if (delta !== 0) {
        const { cascadeMove } = await import("../lib/linkedClipCascade");
        const trackClips = await db.select().from(schema.clips)
          .where(eq(schema.clips.trackId, clip.trackId));
        for (const tc of trackClips) {
          if (tc.id === clipId) continue;
          const tcOffset = tc.offset || 0;
          if (tcOffset >= clipEnd - 0.01) {
            const newOff = Math.max(0, tcOffset + delta);
            await db.update(schema.clips).set({ offset: newOff, updatedAt: now })
              .where(eq(schema.clips.id, tc.id));
            if (tc.type === "video") {
              await cascadeMove(tc.id, newOff, tcOffset);
            }
          }
        }
      }
    }
  }

  return c.json(clip);
});

// Delete a clip
app.delete("/clips/:clipId", async (c) => {
  const clipId = c.req.param("clipId");
  // Cascade delete to locked linked audio
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (clip?.type === "video") {
    const { cascadeDelete } = await import("../lib/linkedClipCascade");
    await cascadeDelete(clipId);
  }
  await db.delete(schema.clips).where(eq(schema.clips.id, clipId));
  return c.json({ success: true });
});

// Split a clip at a time point
app.post("/tracks/:trackId/clips/:clipId/split", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json();
  const time = body.time as number;
  const { executeToolCall } = await import("../lib/toolExecutor");
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, clip.trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const result = await executeToolCall("split_clip", { clip_id: clipId, time }, track.projectId);
  return c.json(result);
});

// Freeze frame - split clip and insert a still frame
app.post("/clips/:clipId/freeze-frame", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json();
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, clip.trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const { executeToolCall } = await import("../lib/toolExecutor");
  const result = await executeToolCall("freeze_frame", {
    clip_id: clipId,
    time: body.time,
    duration: body.duration || 3,
  }, track.projectId);
  return c.json(result);
});

// Extract audio from a video clip
app.post("/clips/:clipId/extract-audio", async (c) => {
  const clipId = c.req.param("clipId");
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return c.json({ error: "Clip not found" }, 404);
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, clip.trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const { executeToolCall } = await import("../lib/toolExecutor");
  const result = await executeToolCall("extract_audio", { clip_id: clipId }, track.projectId);
  return c.json(result);
});

// List transcriptions for a track
app.get("/tracks/:trackId/transcriptions", async (c) => {
  const trackId = c.req.param("trackId");
  const rows = await db.select().from(schema.transcriptions)
    .where(eq(schema.transcriptions.trackId, trackId));
  return c.json(rows);
});

// Transcribe a track
app.post("/tracks/:trackId/transcribe", async (c) => {
  const trackId = c.req.param("trackId");
  const body = await c.req.json().catch(() => ({}));
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const { executeToolCall } = await import("../lib/toolExecutor");
  const result = await executeToolCall("transcribe_track", {
    track_id: trackId,
    language: body.language,
  }, track.projectId);
  return c.json(result);
});

// List scene descriptions for a track
app.get("/tracks/:trackId/scenes", async (c) => {
  const trackId = c.req.param("trackId");
  const rows = await db.select().from(schema.sceneDescriptions)
    .where(eq(schema.sceneDescriptions.trackId, trackId));
  rows.sort((a, b) => a.time - b.time);
  return c.json(rows);
});

// Analyze scenes for a track
app.post("/tracks/:trackId/analyze-scenes", async (c) => {
  const trackId = c.req.param("trackId");
  const body = await c.req.json().catch(() => ({}));
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  if (!track) return c.json({ error: "Track not found" }, 404);
  const { executeToolCall } = await import("../lib/toolExecutor");
  const result = await executeToolCall("analyze_scenes", {
    track_id: trackId,
    threshold: body.threshold,
  }, track.projectId);
  return c.json(result);
});

export default app;

import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getMediaInfo, getFilePath, generateWaveformData, computeEffectiveDuration } from "../lib/video";
import { generateThumbnails } from "../lib/thumbnails";
import { resolve } from "path";
import { getUploadsDir } from "../lib/config";
import { existsSync, mkdirSync } from "fs";
import { writeFile } from "fs/promises";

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
    const trackTransitions = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, track.id));
    if (track.type === "graphics") {
      const overlays = await db.select().from(schema.overlays)
        .where(eq(schema.overlays.trackId, track.id))
        .orderBy(asc(schema.overlays.startTime));
      result.push({ ...track, clips, overlays, transitions: trackTransitions });
    } else {
      result.push({ ...track, clips, overlays: [], transitions: trackTransitions });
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

  const info = await getMediaInfo(filePath);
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

  const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  return c.json({ ...track, clips }, 201);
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

// Freeze frame — split clip and insert a still frame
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

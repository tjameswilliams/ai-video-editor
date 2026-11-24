/**
 * Create a tracked zoom: the user (or the agent) points at an object on one
 * frame of a clip, the object is tracked through the following frames, and
 * the result is stored as a zoom region whose target follows the object.
 * Shared by the REST route and the chat tool.
 */
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { newId } from "./nanoid";
import { getFilePath, getMediaInfo } from "./video";
import { trackObject } from "./objectTracker";
import { getEffectiveDur, validateRegion } from "./zoomValidation";
import {
  clipOutputToSourceTime,
  displayToSourcePoint,
  sourceToClipOutputTime,
  type ZoomClipTiming,
} from "../../infographics/zoom";

/** Longest stretch of source video tracked in one go (seconds). */
const MAX_TRACK_SECONDS = 60;

export interface TrackedZoomInput {
  /** Clip-output seconds of the frame the prompt was placed on. */
  time: number;
  /** Click on the object, in % of the displayed (flipped/rotated) frame. */
  x?: number;
  y?: number;
  /** Or a box around it, same coordinate space. */
  box?: { x: number; y: number; w: number; h: number };
  /** Zoom level, or the upper bound when `fill` is set. Default 2.5. */
  scale?: number;
  /** Auto-size: keep the object at this % of the frame. */
  fill?: number | null;
  /** Stop tracking here (clip-output seconds). Default: until the object is lost or the clip ends. */
  endTime?: number;
}

export type TrackedZoomResult =
  | { ok: true; zoom: typeof schema.clipZooms.$inferSelect; lost: boolean; trackedSeconds: number }
  | { ok: false; error: string; status: 400 | 404 | 500 };

export async function createTrackedZoom(
  clipId: string,
  input: TrackedZoomInput,
  onProgress?: (fraction: number) => void,
): Promise<TrackedZoomResult> {
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return { ok: false, error: "clip not found", status: 404 };
  const effDur = await getEffectiveDur(clipId);
  if (effDur === null || !(effDur > 0)) return { ok: false, error: "clip has no duration", status: 400 };

  const hasBox = !!input.box && input.box.w > 0 && input.box.h > 0;
  if (!hasBox && (typeof input.x !== "number" || typeof input.y !== "number")) {
    return { ok: false, error: "x and y (or box) are required", status: 400 };
  }
  const time = Math.max(0, Math.min(effDur, Number(input.time) || 0));
  const timing: ZoomClipTiming = {
    trimStart: clip.trimStart || 0,
    trimEnd: clip.trimEnd || clip.duration || 0,
    speed: clip.speed || 1,
    speedRampIn: clip.speedRampIn || 0,
    speedRampOut: clip.speedRampOut || 0,
    reverse: !!clip.reverse,
    flipH: !!clip.flipH,
    flipV: !!clip.flipV,
    rotation: clip.rotation ?? 0,
  };

  // The prompt arrives in displayed-frame %, the tracker works on the raw source.
  let point: { x: number; y: number } | undefined;
  let box: { x: number; y: number; w: number; h: number } | undefined;
  if (hasBox) {
    const a = displayToSourcePoint(input.box!.x, input.box!.y, timing);
    const b = displayToSourcePoint(input.box!.x + input.box!.w, input.box!.y + input.box!.h, timing);
    box = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
  } else {
    point = displayToSourcePoint(input.x!, input.y!, timing);
  }

  // Tracking runs forward in output time. For a reversed clip that is
  // backwards through the source, so the decoded range ends at the seed.
  const stopOut = Math.max(time, Math.min(effDur, input.endTime ?? effDur));
  const seedSrc = clipOutputToSourceTime(time, timing);
  const stopSrc = clipOutputToSourceTime(stopOut, timing);
  const reverse = !!timing.reverse;
  const start = reverse ? Math.max(stopSrc, seedSrc - MAX_TRACK_SECONDS) : seedSrc;
  const end = reverse ? seedSrc : Math.min(stopSrc, seedSrc + MAX_TRACK_SECONDS);
  if (Math.abs(end - start) < 0.1) {
    return { ok: false, error: "nothing to track: the selected frame is at the end of the clip", status: 400 };
  }

  const videoPath = getFilePath(clip.filePath);
  const info = await getMediaInfo(videoPath);
  if (!info.width || !info.height) return { ok: false, error: "clip has no video stream", status: 400 };

  let tracked;
  try {
    tracked = await trackObject({
      videoPath,
      width: info.width,
      height: info.height,
      sourceFps: info.frameRate ?? 30,
      start,
      end,
      seed: seedSrc,
      point,
      box,
      reverse,
    }, onProgress);
  } catch (err) {
    return { ok: false, error: (err as Error).message, status: 500 };
  }

  // Region spans the tracked samples, plus room to ease back out once the
  // object is gone (the path holds its last position during that).
  const outTimes = tracked.track.points.map((p) => sourceToClipOutputTime(p[0], timing));
  const trackedEnd = Math.max(...outTimes);
  const startTime = Math.max(0, Math.min(...outTimes));
  let transitionIn = 0.4;
  let transitionOut = 0.4;
  const endTime = Math.min(effDur, trackedEnd + transitionOut);
  const span = endTime - startTime;
  if (span < 0.3) {
    return { ok: false, error: "the object was lost almost immediately; try a frame where it is clearer", status: 400 };
  }
  if (transitionIn + transitionOut + 0.05 > span) {
    const k = (span - 0.05) / (transitionIn + transitionOut);
    transitionIn *= k;
    transitionOut *= k;
  }
  const err = await validateRegion(clipId, { startTime, endTime, transitionIn, transitionOut });
  if (err) return { ok: false, error: err, status: 400 };

  const seedPoint = tracked.track.points[reverse ? tracked.track.points.length - 1 : 0];
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.clipZooms).values({
    id,
    clipId,
    startTime,
    endTime,
    transitionIn,
    transitionOut,
    // Fallback target if the track is ever cleared: where the object started.
    targetX: input.x ?? (input.box ? input.box.x + input.box.w / 2 : seedPoint[1]),
    targetY: input.y ?? (input.box ? input.box.y + input.box.h / 2 : seedPoint[2]),
    scale: Math.max(1.1, Math.min(10, Number(input.scale) || 2.5)),
    easing: "easeInOut",
    order: 0,
    trackPath: JSON.stringify(tracked.track),
    trackFill: input.fill && input.fill > 0 ? Math.max(5, Math.min(100, input.fill)) : null,
    createdAt: now,
    updatedAt: now,
  });
  const [zoom] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, id));
  return { ok: true, zoom, lost: tracked.lost, trackedSeconds: trackedEnd - startTime };
}

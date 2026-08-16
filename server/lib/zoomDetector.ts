/**
 * Auto-detect zoom-cut moments in a screen recording clip.
 *
 * Strategy: pairwise pixel diffing between frames sampled densely. The
 * three patterns we care about have very different signatures:
 *
 *   - Click / button press: a small region of pixels changes for 1-3
 *     consecutive samples (button hover/press state, dropdown opens).
 *   - Typing into an input: a small region of pixels changes repeatedly
 *     over a longer window (caret blink + characters appearing).
 *   - Scrolling: a large fraction of rows change simultaneously
 *     (vertical translation of content).
 *
 * Static screens produce zero diff. Page nav / route changes produce
 * a single very-large diff (most of the frame), which we deliberately
 * skip - there's no useful "zoom target" for a full-screen change.
 *
 * No vision LLM call here. The diff signal is far more reliable for
 * these three cases than an LLM asked "where's the activity?".
 */
import { resolve } from "path";
import { existsSync, mkdirSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { getFilePath, computeEffectiveDuration, runFFmpeg } from "./video";
import type { ZoomRegion, ZoomEasing } from "../../infographics/zoom";

// Diff-pass tunables
const SAMPLE_INTERVAL = 0.5;      // seconds between sampled frames
const DIFF_W = 192;               // downsample width for fast pairwise diff
const PIXEL_THRESHOLD = 28;       // mean RGB diff above this = changed pixel
const LOCALIZED_MIN_RATIO = 0.0008; // < this is just noise / cursor blink
const LOCALIZED_MAX_RATIO = 0.18;   // > this is a route change / large diff
const SCROLL_ROW_RATIO = 0.45;      // fraction of rows that must be active
const CLUSTER_DRIFT_PCT = 14;       // how far centroid can drift within an event
const CLUSTER_TIME_GAP = 1.2;       // max seconds between samples in same event

// Region-shaping constants come from zoomShaping (shared with hotspot regen)
import {
  shapeRegionsToSuggestions,
  type RawZoomRegion,
  PRE_ROLL_DEFAULT as PRE_ROLL,
  HOLD_AFTER_DEFAULT as HOLD_AFTER,
  TRANSITION_IN_DEFAULT as TRANSITION_IN,
  TRANSITION_OUT_DEFAULT as TRANSITION_OUT,
} from "./zoomShaping";

interface FrameDiff {
  time: number;        // clip-output seconds (later of the two frames)
  centerX: number;     // 0-100 (centroid of changed pixels)
  centerY: number;
  activityRatio: number;
  localized: boolean;
  wideMotion: boolean;
}

interface FrameImage {
  data: Uint8ClampedArray;
  w: number;
  h: number;
}

async function loadAndDownsample(framePath: string): Promise<FrameImage> {
  const img = await loadImage(framePath);
  const aspect = img.height / Math.max(1, img.width);
  const w = DIFF_W;
  const h = Math.max(1, Math.round(w * aspect));
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.drawImage(img, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);
  return { data: imageData.data as unknown as Uint8ClampedArray, w, h };
}

function diffImages(A: FrameImage, B: FrameImage): Omit<FrameDiff, "time"> {
  const w = Math.min(A.w, B.w);
  const h = Math.min(A.h, B.h);
  const total = w * h;

  let sumX = 0;
  let sumY = 0;
  let count = 0;
  const rowActivity = new Array<number>(h).fill(0);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ia = (y * A.w + x) * 4;
      const ib = (y * B.w + x) * 4;
      const dr = Math.abs(A.data[ia] - B.data[ib]);
      const dg = Math.abs(A.data[ia + 1] - B.data[ib + 1]);
      const db = Math.abs(A.data[ia + 2] - B.data[ib + 2]);
      const d = (dr + dg + db) / 3;
      if (d > PIXEL_THRESHOLD) {
        sumX += x;
        sumY += y;
        count++;
        rowActivity[y]++;
      }
    }
  }

  const activityRatio = count / total;
  const localized = activityRatio > LOCALIZED_MIN_RATIO && activityRatio < LOCALIZED_MAX_RATIO;
  // Wide vertical motion = scrolling: many rows have substantial activity
  const activeRows = rowActivity.filter((r) => r > w * 0.06).length;
  const wideMotion = activeRows > h * SCROLL_ROW_RATIO;

  return {
    centerX: count > 0 ? (sumX / count / w) * 100 : 50,
    centerY: count > 0 ? (sumY / count / h) * 100 : 50,
    activityRatio,
    localized,
    wideMotion,
  };
}

/**
 * Batch-extract sample frames in a single FFmpeg call. Much faster than
 * one ffmpeg invocation per frame (~30x for a 60-second clip).
 *
 * Uses -ss before -i for source-relative trim, and a target fps of
 * 1/SAMPLE_INTERVAL with -frames:v cap. Filenames are numeric (1-based)
 * so we can map back to clip-output times.
 */
async function batchExtractFrames(
  sourcePath: string,
  trimStart: number,
  trimEnd: number,
  speed: number,
  effectiveDur: number,
  tmpDir: string,
): Promise<Array<{ outT: number; path: string } | null>> {
  // We extract from the source's raw time range [trimStart, trimEnd] at
  // a sample rate that maps to one frame per SAMPLE_INTERVAL of OUTPUT
  // time. With speed=s, output_dt = source_dt / s, so to sample every
  // SAMPLE_INTERVAL of output we sample every SAMPLE_INTERVAL*s of source.
  const sourceFps = 1 / (SAMPLE_INTERVAL * speed);
  const frameCount = Math.max(1, Math.floor(effectiveDur / SAMPLE_INTERVAL) + 1);
  const sourceDur = trimEnd - trimStart;

  const result = await runFFmpeg([
    "-ss", trimStart.toFixed(3),
    "-t", sourceDur.toFixed(3),
    "-i", sourcePath,
    "-vf", `fps=${sourceFps.toFixed(4)},scale=${DIFF_W}:-2`,
    "-frames:v", String(frameCount),
    "-q:v", "3",
    resolve(tmpDir, "f_%04d.jpg"),
  ]);
  if (!result.success) {
    console.warn(`[zoomDetect] batch extract failed: ${result.error}`);
    return [];
  }

  const frames: Array<{ outT: number; path: string } | null> = [];
  for (let i = 0; i < frameCount; i++) {
    const path = resolve(tmpDir, `f_${String(i + 1).padStart(4, "0")}.jpg`);
    if (!existsSync(path)) {
      frames.push(null);
      continue;
    }
    frames.push({ outT: i * SAMPLE_INTERVAL, path });
  }
  return frames;
}

async function runDiffPass(
  sourcePath: string,
  effectiveDur: number,
  trimStart: number,
  trimEnd: number,
  speed: number,
  tmpDir: string,
): Promise<FrameDiff[]> {
  const framePaths = await batchExtractFrames(
    sourcePath, trimStart, trimEnd, speed, effectiveDur, tmpDir,
  );
  if (framePaths.length === 0) return [];

  const images: Array<{ outT: number; img: FrameImage } | null> = [];
  for (const f of framePaths) {
    if (!f) { images.push(null); continue; }
    try {
      const img = await loadAndDownsample(f.path);
      images.push({ outT: f.outT, img });
    } catch (e) {
      console.warn(`[zoomDetect] frame load failed at t=${f.outT}:`, (e as Error).message);
      images.push(null);
    }
    try { unlinkSync(f.path); } catch { /* best-effort cleanup */ }
  }

  const diffs: FrameDiff[] = [];
  for (let i = 1; i < images.length; i++) {
    const prev = images[i - 1];
    const curr = images[i];
    if (!prev || !curr) continue;
    const d = diffImages(prev.img, curr.img);
    diffs.push({ time: curr.outT, ...d });
  }
  return diffs;
}

export interface DetectedEvent {
  type: "click" | "typing" | "scroll";
  startTime: number;
  endTime: number;
  centerX: number;
  centerY: number;
  detectionCount: number;
}

function clusterEvents(diffs: FrameDiff[]): DetectedEvent[] {
  const events: DetectedEvent[] = [];
  let i = 0;

  while (i < diffs.length) {
    const d = diffs[i];

    // Scroll first - wideMotion frames cluster into one scroll event
    if (d.wideMotion) {
      let j = i;
      let sumX = 0;
      let sumY = 0;
      let count = 0;
      while (j < diffs.length && diffs[j].wideMotion) {
        sumX += diffs[j].centerX;
        sumY += diffs[j].centerY;
        count++;
        j++;
      }
      events.push({
        type: "scroll",
        startTime: Math.max(0, diffs[i].time - SAMPLE_INTERVAL),
        endTime: diffs[j - 1].time,
        centerX: count > 0 ? sumX / count : 50,
        centerY: count > 0 ? sumY / count : 50,
        detectionCount: count,
      });
      i = j;
      continue;
    }

    // Localized - small change, possibly multi-frame (typing)
    if (d.localized) {
      let j = i;
      let sumX = d.centerX;
      let sumY = d.centerY;
      let count = 1;
      let lastTime = d.time;
      while (j + 1 < diffs.length) {
        const next = diffs[j + 1];
        if (!next.localized) break;
        const dx = next.centerX - sumX / count;
        const dy = next.centerY - sumY / count;
        const drift = Math.hypot(dx, dy);
        const gap = next.time - lastTime;
        if (drift > CLUSTER_DRIFT_PCT || gap > CLUSTER_TIME_GAP) break;
        sumX += next.centerX;
        sumY += next.centerY;
        count++;
        lastTime = next.time;
        j++;
      }
      const duration = lastTime - diffs[i].time;
      // Sustained input = typing; brief = click
      const type: "click" | "typing" = duration > 1.2 ? "typing" : "click";
      events.push({
        type,
        startTime: Math.max(0, diffs[i].time - SAMPLE_INTERVAL),
        endTime: lastTime + 0.3,
        centerX: sumX / count,
        centerY: sumY / count,
        detectionCount: count,
      });
      i = j + 1;
      continue;
    }

    i++;
  }

  return events;
}

interface ZoomSuggestion extends ZoomRegion {
  reason: string;
  detectionCount: number;
}

/**
 * Pure transform from clustered events to final zoom suggestions.
 * Exported for testing. Wraps each event with pre-roll/hold-after defaults
 * and event-type-specific scale, then runs the shared shaping pipeline
 * (merge nearby, cooldown, min-duration) in zoomShaping.ts.
 */
export function eventsToSuggestions(
  events: DetectedEvent[],
  effectiveDur: number,
): ZoomSuggestion[] {
  // Build raw regions with event-type-specific scale baked in. The shaper
  // then merges, applies cooldown, and drops sub-minimum regions.
  const raw: RawZoomRegion[] = events.map((e) => {
    const { scale } = scaleForType(e.type);
    return {
      startTime: Math.max(0, e.startTime - PRE_ROLL),
      endTime: Math.min(effectiveDur, e.endTime + HOLD_AFTER),
      rawStart: e.startTime,
      centerX: e.centerX,
      centerY: e.centerY,
      scale,
      transitionIn: TRANSITION_IN,
      transitionOut: TRANSITION_OUT,
      easing: "easeInOut",
      weight: e.detectionCount,
      // Auto-detect doesn't have stable IDs per event, so leave sourceIds empty.
      sourceIds: [],
    };
  });

  const shaped = shapeRegionsToSuggestions(raw);

  // Re-attach a "reason" string for the UI - pick the broadest scale's
  // label, matching the old behavior of "broader type wins on merge".
  return shaped.map((r) => {
    const label = labelForScale(r.scale);
    return {
      startTime: r.startTime,
      endTime: r.endTime,
      transitionIn: r.transitionIn,
      transitionOut: r.transitionOut,
      targetX: r.centerX,
      targetY: r.centerY,
      scale: r.scale,
      easing: r.easing,
      reason: `${label} (auto-detected, +${HOLD_AFTER}s hold)`,
      detectionCount: 0, // shaped regions don't expose individual contributions
    };
  });
}

export async function suggestZooms(clipId: string): Promise<ZoomSuggestion[]> {
  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) throw new Error(`Clip not found: ${clipId}`);
  if (clip.type !== "video") throw new Error("Zoom suggest only works on video clips");

  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  const speed = clip.speed || 1;
  const effectiveDur = computeEffectiveDuration(
    trimEnd - trimStart,
    speed,
    clip.speedRampIn || 0,
    clip.speedRampOut || 0,
  );
  if (effectiveDur <= 1) return [];

  const sourcePath = getFilePath(clip.filePath);
  const tmpDir = resolve(tmpdir(), "zoom-detect", clipId);
  if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });

  const diffs = await runDiffPass(sourcePath, effectiveDur, trimStart, trimEnd, speed, tmpDir);
  if (diffs.length === 0) return [];

  const events = clusterEvents(diffs);
  return eventsToSuggestions(events, effectiveDur);
}

function scaleForType(t: DetectedEvent["type"]): { scale: number; label: string } {
  switch (t) {
    case "click":
      return { scale: 2.3, label: "Click / micro-interaction" };
    case "typing":
      return { scale: 1.8, label: "Typing / sustained input" };
    case "scroll":
      return { scale: 1.4, label: "Scrolling / panning content" };
  }
}

/**
 * After shaping, the surviving region's scale tells us which event-class
 * it belongs to (or which broader class won a merge). We use it to pick
 * a human-readable label for the suggestion's `reason` field.
 */
function labelForScale(scale: number): string {
  if (scale <= 1.5) return "Scrolling / panning content";
  if (scale <= 2.0) return "Typing / sustained input";
  return "Click / micro-interaction";
}

/**
 * Shared helpers for "zoom cut" regions on a clip.
 *
 * A zoom region defines a window of clip-output time during which the clip
 * pixels animate from no-zoom to (scale, targetX, targetY), hold there, then
 * animate back out. The same evaluator drives:
 *
 *   - the browser preview (<video> CSS transform)
 *   - server-side FFmpeg filter expressions (buildZoomCropFilter)
 *
 * Keeping the evaluator and easing in one place means preview and export
 * can't drift visually.
 */

export type ZoomEasing = "linear" | "easeIn" | "easeOut" | "easeInOut";

export interface ZoomRegion {
  id?: string;
  startTime: number;     // clip-output seconds (post-speed-ramp)
  endTime: number;
  transitionIn: number;  // duration (s) of zoom-in animation, starting at startTime
  transitionOut: number; // duration (s) of zoom-out animation, ending at endTime
  targetX: number;       // 0-100 % of post-pad frame, center of zoom
  targetY: number;
  scale: number;         // 1.0 = no zoom
  easing: ZoomEasing;
  order?: number;
  /**
   * Tracked zoom: the target follows this path instead of the fixed
   * (targetX, targetY). Sorted by time. Built by buildZoomPath from a raw
   * object track; when a point carries its own scale, `scale` above acts as
   * the upper bound it was clamped to.
   */
  path?: ZoomPathPoint[];
}

/** One sample of a tracked zoom path, in clip-output seconds and % of the displayed frame. */
export interface ZoomPathPoint {
  t: number;
  x: number;
  y: number;
  /** Zoom level at this sample (auto-size mode). Absent = use the region's scale. */
  scale?: number;
}

/**
 * Raw object track as stored on a zoom region. Points are
 * [sourceSeconds, centerX, centerY, width, height], with positions and sizes
 * in % of the source frame before any flip or rotation. Keeping it in source
 * terms means trims, speed changes and orientation fixes never invalidate it.
 */
export interface ZoomTrack {
  v: 1;
  points: Array<[number, number, number, number, number]>;
}

/** The clip fields that decide how source time and pixels map to the output. */
export interface ZoomClipTiming {
  trimStart: number;
  trimEnd: number;
  speed?: number | null;
  speedRampIn?: number | null;
  speedRampOut?: number | null;
  reverse?: boolean | number | null;
  flipH?: boolean | number | null;
  flipV?: boolean | number | null;
  rotation?: number | null;
}

export interface ZoomPathOptions {
  /** Gaussian sigma in output seconds for position smoothing. 0 disables. */
  smoothing?: number;
  /** Auto-size: keep the object at this % of the frame. Null/undefined = fixed scale. */
  fill?: number | null;
  /** Upper bound for auto-size zoom. */
  maxScale: number;
}

export const DEFAULT_TRACK_SMOOTHING = 0.1;

export interface ZoomState {
  scale: number;
  /** Raw target point (0-100), unclamped. Useful for debugging / display. */
  targetXPct: number;
  targetYPct: number;
  /**
   * Center of the visible window in source coords (0-100), clamped so the
   * window of size 100/scale stays inside the source. At scale=1 this is
   * always (50, 50). The FFmpeg crop and CSS preview both use this so
   * "zoom into target" means "target moves to center of view" with the
   * window pinned to the source edges when target is near them.
   */
  centerXPct: number;
  centerYPct: number;
}

export function parseZoomTrack(json: string | null | undefined): ZoomTrack | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as ZoomTrack;
    if (!parsed || !Array.isArray(parsed.points) || parsed.points.length === 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clampedRamps(rawDur: number, rampIn: number, rampOut: number): { ri: number; ro: number } {
  let ri = Math.max(0, rampIn);
  let ro = Math.max(0, rampOut);
  if (ri + ro > rawDur && ri + ro > 0) {
    const k = rawDur / (ri + ro);
    ri *= k;
    ro *= k;
  }
  return { ri, ro };
}

/**
 * Map a time within the trimmed span (0..rawDur, already un-reversed) to
 * clip-output seconds. Mirrors the setpts math in server/lib/video.ts:
 * speed ramps linearly 1 -> speed over rampIn, and speed -> 1 over rampOut.
 */
export function sourceToOutputTime(
  local: number,
  rawDur: number,
  speed: number,
  rampIn: number,
  rampOut: number,
): number {
  const t = Math.max(0, Math.min(rawDur, local));
  if (!(speed > 0) || speed === 1) return t;
  const { ri, ro } = clampedRamps(rawDur, rampIn, rampOut);
  // Output time spent crossing `d` source seconds of a ramp s1 -> s2 lasting `len`.
  const ramp = (d: number, len: number, s1: number, s2: number) => {
    if (d <= 0 || len <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return (len / (s2 - s1)) * Math.log(1 + ((s2 - s1) * d) / (s1 * len));
  };
  const roStart = rawDur - ro;
  let out = ramp(Math.min(t, ri), ri, 1, speed);
  if (t > ri) out += (Math.min(t, roStart) - ri) / speed;
  if (t > roStart) out += ramp(t - roStart, ro, speed, 1);
  return out;
}

/** Inverse of sourceToOutputTime (which is monotonic), by bisection. */
export function outputToSourceTime(
  out: number,
  rawDur: number,
  speed: number,
  rampIn: number,
  rampOut: number,
): number {
  if (!(speed > 0) || speed === 1) return Math.max(0, Math.min(rawDur, out));
  let lo = 0;
  let hi = rawDur;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (sourceToOutputTime(mid, rawDur, speed, rampIn, rampOut) < out) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Clip-output seconds to absolute source-file seconds, honouring trim, speed and reverse. */
export function clipOutputToSourceTime(out: number, timing: ZoomClipTiming): number {
  const rawDur = timing.trimEnd - timing.trimStart;
  let local = outputToSourceTime(out, rawDur, timing.speed || 1, timing.speedRampIn || 0, timing.speedRampOut || 0);
  if (timing.reverse) local = rawDur - local;
  return timing.trimStart + local;
}

/** Absolute source-file seconds to clip-output seconds. */
export function sourceToClipOutputTime(source: number, timing: ZoomClipTiming): number {
  const rawDur = timing.trimEnd - timing.trimStart;
  let local = source - timing.trimStart;
  if (timing.reverse) local = rawDur - local;
  return sourceToOutputTime(local, rawDur, timing.speed || 1, timing.speedRampIn || 0, timing.speedRampOut || 0);
}

/**
 * Regions for the evaluator from stored zoom rows: tracked rows get their
 * path built for the clip's current trim, speed and orientation. Shared by
 * the preview and the export so both follow the same path.
 */
export interface ZoomRowLike {
  id?: string;
  startTime: number;
  endTime: number;
  transitionIn?: number | null;
  transitionOut?: number | null;
  targetX?: number | null;
  targetY?: number | null;
  scale?: number | null;
  easing?: string | null;
  order?: number | null;
  trackPath?: string | null;
  trackFill?: number | null;
  trackSmoothing?: number | null;
}

export function zoomRowsToRegions(rows: ZoomRowLike[] | undefined, timing: ZoomClipTiming): ZoomRegion[] {
  if (!rows || rows.length === 0) return [];
  return rows.map((z) => {
    const scale = z.scale ?? 2;
    const track = parseZoomTrack(z.trackPath);
    const path = track
      ? buildZoomPath(track, timing, {
          smoothing: z.trackSmoothing ?? DEFAULT_TRACK_SMOOTHING,
          fill: z.trackFill,
          maxScale: scale,
        })
      : [];
    return {
      id: z.id,
      startTime: z.startTime,
      endTime: z.endTime,
      transitionIn: z.transitionIn ?? 0.4,
      transitionOut: z.transitionOut ?? 0.4,
      targetX: z.targetX ?? 50,
      targetY: z.targetY ?? 50,
      scale,
      easing: (z.easing as ZoomEasing) ?? "easeInOut",
      order: z.order ?? 0,
      ...(path.length > 0 ? { path } : {}),
    };
  });
}

/** Apply the clip's flips, then its rotation, to a point and box in frame %. */
function orientPoint(
  x: number, y: number, w: number, h: number, timing: ZoomClipTiming,
): { x: number; y: number; w: number; h: number } {
  if (timing.flipH) x = 100 - x;
  if (timing.flipV) y = 100 - y;
  const rot = ((((timing.rotation ?? 0) % 360) + 360) % 360);
  if (rot === 90) return { x: 100 - y, y: x, w: h, h: w };
  if (rot === 180) return { x: 100 - x, y: 100 - y, w, h };
  if (rot === 270) return { x: y, y: 100 - x, w: h, h: w };
  return { x, y, w, h };
}

/** Inverse of orientPoint for a single point: displayed-frame % back to source %. */
export function displayToSourcePoint(
  x: number, y: number, timing: Pick<ZoomClipTiming, "flipH" | "flipV" | "rotation">,
): { x: number; y: number } {
  const rot = ((((timing.rotation ?? 0) % 360) + 360) % 360);
  let sx = x;
  let sy = y;
  if (rot === 90) { sx = y; sy = 100 - x; }
  else if (rot === 180) { sx = 100 - x; sy = 100 - y; }
  else if (rot === 270) { sx = 100 - y; sy = x; }
  if (timing.flipV) sy = 100 - sy;
  if (timing.flipH) sx = 100 - sx;
  return { x: sx, y: sy };
}

/**
 * Kernel-weighted local linear fit of `values` at each sample time. Unlike a
 * plain moving average this does not lag or lead at the ends of the track,
 * where a fast-moving object would otherwise drift off centre.
 */
function smoothSeries(times: number[], values: number[], sigma: number): number[] {
  if (!(sigma > 0) || times.length < 3) return values.slice();
  const reach = sigma * 3;
  const out = new Array<number>(times.length);
  let lo = 0;
  for (let i = 0; i < times.length; i++) {
    while (times[i] - times[lo] > reach) lo++;
    let s0 = 0, s1 = 0, s2 = 0, v0 = 0, v1 = 0;
    for (let j = lo; j < times.length && times[j] - times[i] <= reach; j++) {
      const dt = times[j] - times[i];
      const wgt = Math.exp(-0.5 * (dt / sigma) * (dt / sigma));
      s0 += wgt; s1 += wgt * dt; s2 += wgt * dt * dt;
      v0 += wgt * values[j]; v1 += wgt * dt * values[j];
    }
    const det = s0 * s2 - s1 * s1;
    out[i] = det > 1e-9 * s0 * s0 ? (s2 * v0 - s1 * v1) / det : v0 / s0;
  }
  return out;
}

/**
 * Turn a raw object track into the smoothed path a zoom region follows:
 * source time becomes clip-output time, source % becomes displayed-frame %,
 * jitter is smoothed, and in auto-size mode each point gets the zoom level
 * that keeps the object at `fill` % of the frame.
 */
export function buildZoomPath(
  track: ZoomTrack,
  timing: ZoomClipTiming,
  opts: ZoomPathOptions,
): ZoomPathPoint[] {
  const rawDur = timing.trimEnd - timing.trimStart;
  if (!(rawDur > 0)) return [];
  const pts: Array<{ t: number; x: number; y: number; w: number; h: number }> = [];
  for (const [ts, cx, cy, w, h] of track.points) {
    const local = ts - timing.trimStart;
    if (local < -1e-3 || local > rawDur + 1e-3) continue;
    const t = sourceToClipOutputTime(ts, timing);
    pts.push({ t, ...orientPoint(cx, cy, w, h, timing) });
  }
  pts.sort((a, b) => a.t - b.t);
  if (pts.length === 0) return [];

  const sigma = opts.smoothing ?? DEFAULT_TRACK_SMOOTHING;
  const times = pts.map((p) => p.t);
  const xs = smoothSeries(times, pts.map((p) => p.x), sigma);
  const ys = smoothSeries(times, pts.map((p) => p.y), sigma);
  const fill = opts.fill && opts.fill > 0 ? opts.fill : null;
  let scales: number[] | null = null;
  if (fill !== null) {
    // Object size pulses (wing beats, limbs), so smooth it harder than position.
    const sizeSigma = Math.max(sigma * 2, 0.2);
    const ws = smoothSeries(times, pts.map((p) => p.w), sizeSigma);
    const hs = smoothSeries(times, pts.map((p) => p.h), sizeSigma);
    scales = ws.map((w, i) => {
      const fit = Math.min(fill / Math.max(w, 0.1), fill / Math.max(hs[i], 0.1));
      return Math.max(1, Math.min(opts.maxScale, fit));
    });
  }
  return pts.map((p, i) => ({
    t: p.t,
    x: Math.max(0, Math.min(100, xs[i])),
    y: Math.max(0, Math.min(100, ys[i])),
    ...(scales ? { scale: scales[i] } : {}),
  }));
}

/** Linear interpolation along a path, holding the end values outside it. */
function samplePath(path: ZoomPathPoint[], t: number): { x: number; y: number; scale?: number } {
  if (t <= path[0].t) return path[0];
  const last = path[path.length - 1];
  if (t >= last.t) return last;
  let lo = 0;
  let hi = path.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path[mid].t <= t) lo = mid; else hi = mid;
  }
  const a = path[lo];
  const b = path[hi];
  const k = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return {
    x: a.x + (b.x - a.x) * k,
    y: a.y + (b.y - a.y) * k,
    scale: a.scale !== undefined && b.scale !== undefined ? a.scale + (b.scale - a.scale) * k : undefined,
  };
}

const NO_ZOOM: ZoomState = {
  scale: 1,
  targetXPct: 50,
  targetYPct: 50,
  centerXPct: 50,
  centerYPct: 50,
};

/**
 * Compute the clamped center of a zoom window of size 100/scale, with the
 * given target point as the desired center. Clamping keeps the window
 * inside source bounds; near an edge the center sticks to keep the
 * window valid (so we don't try to display non-existent pixels).
 */
export function clampZoomCenter(
  targetX: number,
  targetY: number,
  scale: number,
): { centerX: number; centerY: number } {
  if (scale <= 1) return { centerX: 50, centerY: 50 };
  const halfW = 50 / scale;
  const halfH = 50 / scale;
  return {
    centerX: Math.max(halfW, Math.min(100 - halfW, targetX)),
    centerY: Math.max(halfH, Math.min(100 - halfH, targetY)),
  };
}

export function applyEasing(t: number, easing: ZoomEasing): number {
  const x = Math.max(0, Math.min(1, t));
  switch (easing) {
    case "linear":
      return x;
    case "easeIn":
      return x * x * x;
    case "easeOut": {
      const inv = 1 - x;
      return 1 - inv * inv * inv;
    }
    case "easeInOut":
    default:
      return x < 0.5
        ? 4 * x * x * x
        : 1 - Math.pow(-2 * x + 2, 3) / 2;
  }
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Find the region active at clip-output time `t`, or null if none.
 * Regions are assumed non-overlapping (server validates).
 */
function findActiveRegion(regions: ZoomRegion[], t: number): ZoomRegion | null {
  for (const r of regions) {
    if (t >= r.startTime && t <= r.endTime) return r;
  }
  return null;
}

/**
 * Evaluate the zoom state at clip-output time `t`. Returns scale=1 when
 * outside any region.
 */
export function evaluateZoomAt(regions: ZoomRegion[] | undefined, t: number): ZoomState {
  if (!regions || regions.length === 0) return NO_ZOOM;
  const region = findActiveRegion(regions, t);
  if (!region) return NO_ZOOM;

  const dur = region.endTime - region.startTime;
  if (dur <= 0) return NO_ZOOM;

  const tIn = Math.max(0, region.transitionIn);
  const tOut = Math.max(0, region.transitionOut);
  // Clamp transitions if they overlap
  let inDur = tIn;
  let outDur = tOut;
  if (inDur + outDur > dur) {
    const s = dur / (inDur + outDur);
    inDur *= s;
    outDur *= s;
  }

  const localT = t - region.startTime;
  let progress: number; // 0 = no zoom, 1 = full target

  if (localT < inDur && inDur > 0) {
    progress = applyEasing(localT / inDur, region.easing);
  } else if (localT > dur - outDur && outDur > 0) {
    progress = applyEasing((dur - localT) / outDur, region.easing);
  } else {
    progress = 1;
  }

  const tracked = region.path && region.path.length > 0 ? samplePath(region.path, t) : null;
  const targetX = tracked ? tracked.x : region.targetX;
  const targetY = tracked ? tracked.y : region.targetY;
  const scale = lerp(1, tracked?.scale ?? region.scale, progress);
  const { centerX, centerY } = clampZoomCenter(targetX, targetY, scale);
  return {
    scale,
    targetXPct: targetX,
    targetYPct: targetY,
    centerXPct: centerX,
    centerYPct: centerY,
  };
}

/**
 * Returns true if any region in the list will produce a visible zoom.
 * Used to short-circuit FFmpeg filter emission and CSS transform.
 */
export function hasAnyVisibleZoom(regions: ZoomRegion[] | undefined): boolean {
  if (!regions || regions.length === 0) return false;
  return regions.some((r) => r.scale > 1.001 && r.endTime > r.startTime);
}

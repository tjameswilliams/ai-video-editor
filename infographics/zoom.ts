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
}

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

function applyEasing(t: number, easing: ZoomEasing): number {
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

  const scale = lerp(1, region.scale, progress);
  const { centerX, centerY } = clampZoomCenter(region.targetX, region.targetY, scale);
  return {
    scale,
    targetXPct: region.targetX,
    targetYPct: region.targetY,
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

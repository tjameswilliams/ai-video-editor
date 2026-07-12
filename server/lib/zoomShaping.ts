/**
 * Shared zoom-region shaping pipeline.
 *
 * Takes raw "I want a zoom roughly here" regions (from the auto-detector OR
 * from user-placed hotspots) and applies the polish that makes them feel
 * intentional:
 *
 *   1. Merge regions whose padded windows abut or overlap — "don't bounce"
 *      (no zoom-out / zoom-in stutter for events within MERGE_GAP).
 *   2. Enforce a cooldown gap between unmerged regions for breathing room.
 *   3. Drop sub-minimum regions (too brief to read as a zoom).
 *
 * Per-region params (scale, easing, transitions) come in already populated
 * by the caller — auto-detect bakes in defaults-by-event-type; hotspots
 * carry user-editable values per row.
 *
 * Best-practice constants are centralized here so both paths stay in sync
 * if we tune the values.
 */
import type { ZoomEasing } from "../../infographics/zoom";

// Tunables shared across auto-detect and hotspot regenerate
export const PRE_ROLL_DEFAULT = 0.5;
export const HOLD_AFTER_DEFAULT = 1.5;
export const TRANSITION_IN_DEFAULT = 0.3;
export const TRANSITION_OUT_DEFAULT = 0.55;
export const MIN_REGION_DURATION = 2.0;
export const MERGE_GAP = 2.5;
export const COOLDOWN_GAP = 1.0;

export interface RawZoomRegion {
  /** Padded start (event/hotspot time minus its pre-roll), clamped to ≥ 0. */
  startTime: number;
  /** Padded end (event/hotspot time plus its hold-after), clamped to clip dur. */
  endTime: number;
  /** Unpadded start — used to bound cooldown rollback (don't push past here). */
  rawStart: number;
  /** Centroid in 0-100% of the post-pad source frame. */
  centerX: number;
  centerY: number;
  /** Per-region zoom params. */
  scale: number;
  transitionIn: number;
  transitionOut: number;
  easing: ZoomEasing;
  /** Weight used for centroid averaging when two regions merge. */
  weight: number;
  /** IDs of input items contributing to this region (hotspots or events). Accumulates on merge. */
  sourceIds: string[];
}

export interface ShapedZoomRegion {
  startTime: number;
  endTime: number;
  centerX: number;
  centerY: number;
  scale: number;
  transitionIn: number;
  transitionOut: number;
  easing: ZoomEasing;
  sourceIds: string[];
}

/**
 * Apply merging, cooldown, and min-duration filtering to raw regions.
 * Input is assumed sorted by `startTime` ascending. Output preserves order.
 */
export function shapeRegionsToSuggestions(raw: RawZoomRegion[]): ShapedZoomRegion[] {
  if (raw.length === 0) return [];

  // 1. Merge nearby regions — "don't bounce"
  const merged: RawZoomRegion[] = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (!last || r.startTime - last.endTime > MERGE_GAP) {
      merged.push({ ...r, sourceIds: [...r.sourceIds] });
      continue;
    }
    const wTotal = last.weight + r.weight;
    last.endTime = Math.max(last.endTime, r.endTime);
    last.centerX = (last.centerX * last.weight + r.centerX * r.weight) / wTotal;
    last.centerY = (last.centerY * last.weight + r.centerY * r.weight) / wTotal;
    last.weight = wTotal;
    // Broader scale wins (smaller = wider visible area covers both targets)
    last.scale = Math.min(last.scale, r.scale);
    // Longer transitions win (if either side wants a slower entrance, honor it)
    last.transitionIn = Math.max(last.transitionIn, r.transitionIn);
    last.transitionOut = Math.max(last.transitionOut, r.transitionOut);
    last.sourceIds.push(...r.sourceIds);
  }

  // 2. Enforce cooldown gap between unmerged regions
  for (let i = 1; i < merged.length; i++) {
    const prev = merged[i - 1];
    const curr = merged[i];
    if (curr.startTime - prev.endTime < COOLDOWN_GAP) {
      const shift = COOLDOWN_GAP - (curr.startTime - prev.endTime);
      // Don't shift past the unpadded raw start (the actual moment we want to capture)
      curr.startTime = Math.min(curr.rawStart, curr.startTime + shift);
    }
  }

  // 3. Drop sub-minimum regions
  return merged
    .filter((r) => r.endTime - r.startTime >= MIN_REGION_DURATION)
    .map((r) => ({
      startTime: r.startTime,
      endTime: r.endTime,
      centerX: Math.max(0, Math.min(100, r.centerX)),
      centerY: Math.max(0, Math.min(100, r.centerY)),
      scale: r.scale,
      transitionIn: r.transitionIn,
      transitionOut: r.transitionOut,
      easing: r.easing,
      sourceIds: r.sourceIds,
    }));
}

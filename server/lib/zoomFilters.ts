/**
 * Build FFmpeg filter fragments for zoom regions on a clip.
 *
 * Approach: sample the shared evaluator (infographics/zoom.ts) once per
 * output frame and emit `perspective` filters whose corner expressions are
 * lookup trees keyed on the frame index. Because export literally replays the
 * preview's evaluator, the two cannot drift, and tracked zooms (a different
 * target every frame) need no special handling.
 *
 * Why perspective and not crop+scale: crop evaluates w/h once at filter
 * configuration (with t = NaN), so an animated zoom level silently collapses
 * to "no zoom". Crop is also limited to whole (even) pixel offsets, which
 * shows as stair-stepping on slow moves. perspective resamples with
 * sub-pixel corners and keeps the frame size, so the downstream chain is
 * unaffected.
 *
 * The fragment must directly follow an `fps=<frameRate>` filter so that the
 * filter's input frame index `in` equals round(t * frameRate).
 */
import type { ZoomRegion } from "../../infographics/zoom";
import { evaluateZoomAt, hasAnyVisibleZoom } from "../../infographics/zoom";

export type { ZoomRegion } from "../../infographics/zoom";

/**
 * perspective re-parses its expressions on every frame it processes, so the
 * lookup is split across several filter instances, each enabled only for its
 * own frame range. Parse cost per frame then depends on the chunk size, not
 * on how long the zoom lasts.
 */
const FRAMES_PER_CHUNK = 120;

/** Visible window for one frame, as fractions of the frame (0..1). */
interface FrameWindow {
  l: string;
  r: string;
  t: string;
  b: string;
}

const IDENTITY: FrameWindow = { l: "0", r: "1", t: "0", b: "1" };

function fmt(v: number): string {
  const s = v.toFixed(5).replace(/\.?0+$/, "");
  return s === "" || s === "-0" ? "0" : s;
}

function windowAt(regions: ZoomRegion[], time: number): FrameWindow {
  const z = evaluateZoomAt(regions, time);
  if (z.scale <= 1.0005) return IDENTITY;
  const size = 1 / z.scale;
  const left = Math.max(0, Math.min(1 - size, z.centerXPct / 100 - size / 2));
  const top = Math.max(0, Math.min(1 - size, z.centerYPct / 100 - size / 2));
  return { l: fmt(left), r: fmt(left + size), t: fmt(top), b: fmt(top + size) };
}

/**
 * Lookup expression over the frame index `in` for frames [first, first+n).
 * Consecutive frames with the same value collapse into one leaf, so a held
 * zoom costs a single constant; the tree is balanced, so evaluation is
 * O(log frames).
 */
function lookupExpr(values: string[], first: number): string {
  const runs: Array<{ start: number; value: string }> = [];
  for (let i = 0; i < values.length; i++) {
    if (runs.length === 0 || runs[runs.length - 1].value !== values[i]) {
      runs.push({ start: first + i, value: values[i] });
    }
  }
  const build = (lo: number, hi: number): string => {
    if (lo === hi) return runs[lo].value;
    const mid = (lo + hi + 1) >> 1;
    return `if(lt(in,${runs[mid].start}),${build(lo, mid - 1)},${build(mid, hi)})`;
  };
  return build(0, runs.length - 1);
}

/**
 * Build the zoom filter fragment for a clip, or null when no region produces
 * a visible zoom. Insert it right after `fps=<frameRate>` and before the
 * clip is scaled to the output size, so the zoom samples source-resolution
 * pixels.
 */
export function buildZoomFilter(
  regions: ZoomRegion[] | undefined,
  frameRate: number,
  effectiveDur: number,
): string | null {
  if (!hasAnyVisibleZoom(regions) || !(frameRate > 0)) return null;
  const visible = (regions ?? [])
    .filter((r) => r.scale > 1.001 && r.endTime > r.startTime)
    .sort((x, y) => x.startTime - y.startTime);
  if (visible.length === 0) return null;

  const lastFrame = Math.max(0, Math.ceil(effectiveDur * frameRate) - 1);
  let out = "";
  for (const region of visible) {
    const first = Math.max(0, Math.floor(region.startTime * frameRate));
    const last = Math.min(lastFrame, Math.ceil(region.endTime * frameRate));
    for (let chunkStart = first; chunkStart <= last; chunkStart += FRAMES_PER_CHUNK) {
      const chunkEnd = Math.min(last, chunkStart + FRAMES_PER_CHUNK - 1);
      const windows: FrameWindow[] = [];
      for (let n = chunkStart; n <= chunkEnd; n++) {
        windows.push(windowAt(visible, n / frameRate));
      }
      if (windows.every((w) => w === IDENTITY)) continue;
      const l = `W*(${lookupExpr(windows.map((w) => w.l), chunkStart)})`;
      const r = `W*(${lookupExpr(windows.map((w) => w.r), chunkStart)})`;
      const t = `H*(${lookupExpr(windows.map((w) => w.t), chunkStart)})`;
      const b = `H*(${lookupExpr(windows.map((w) => w.b), chunkStart)})`;
      out +=
        `,perspective=x0='${l}':y0='${t}':x1='${r}':y1='${t}'` +
        `:x2='${l}':y2='${b}':x3='${r}':y3='${b}'` +
        `:sense=source:interpolation=cubic:eval=frame` +
        `:enable='between(n,${chunkStart},${chunkEnd})'`;
    }
  }
  return out || null;
}

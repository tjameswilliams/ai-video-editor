/**
 * Build FFmpeg filter fragments for zoom-cut regions on a clip.
 *
 * Approach: emit `crop=W:H:X:Y:eval=frame,scale=outW:outH:flags=lanczos`
 * where W, H, X, Y are time-piecewise expressions covering each region's
 * three sub-phases (transition-in / hold / transition-out). Outside any
 * region, scale collapses to 1 and crop selects the full frame, so the
 * result is a no-op pass-through.
 *
 * Why crop+scale vs zoompan: zoompan accumulates per output frame and
 * fights `setpts` ramps; direct `crop` with `eval=frame` evaluates against
 * the post-`setpts` output time `t`, which is exactly what region
 * times are stored in (clip output seconds).
 */
import type { ZoomRegion, ZoomEasing } from "../../infographics/zoom";
import { hasAnyVisibleZoom } from "../../infographics/zoom";

export type { ZoomRegion } from "../../infographics/zoom";

/**
 * Generate an FFmpeg-expr fragment that evaluates the easing curve at
 * normalized progress `p` (where `p` is itself an FFmpeg sub-expression
 * yielding a value in [0,1]).
 */
function easingExpr(easing: ZoomEasing, p: string): string {
  const P = `(${p})`;
  switch (easing) {
    case "linear":
      return P;
    case "easeIn":
      return `(${P}*${P}*${P})`;
    case "easeOut":
      return `(1-pow(1-${P},3))`;
    case "easeInOut":
    default:
      return `if(lt(${P},0.5),4*${P}*${P}*${P},1-pow(-2*${P}+2,3)/2)`;
  }
}

interface NormalizedRegion {
  a: number; // startTime
  d: number; // endTime
  b: number; // a + inDur
  c: number; // d - outDur
  s: number; // scale
  tx: number;
  ty: number;
  easing: ZoomEasing;
}

function normalize(r: ZoomRegion): NormalizedRegion {
  const a = r.startTime;
  const d = r.endTime;
  const dur = Math.max(0, d - a);
  let inDur = Math.max(0, r.transitionIn || 0);
  let outDur = Math.max(0, r.transitionOut || 0);
  if (inDur + outDur > dur && dur > 0) {
    const k = dur / (inDur + outDur);
    inDur *= k;
    outDur *= k;
  }
  return {
    a,
    d,
    b: a + inDur,
    c: d - outDur,
    s: r.scale,
    tx: r.targetX,
    ty: r.targetY,
    easing: r.easing,
  };
}

/**
 * Per-region scale(t) expression, valid for t in [a, d]. Outside the
 * region the caller wraps with `if(between(t, a, d), …, 1)`.
 */
function regionScaleExpr(n: NormalizedRegion): string {
  const inDur = n.b - n.a;
  const outDur = n.d - n.c;
  const S = n.s.toFixed(6);
  const A = n.a.toFixed(6);
  const D = n.d.toFixed(6);
  const B = n.b.toFixed(6);
  const C = n.c.toFixed(6);

  const inProgress = inDur > 1e-6
    ? easingExpr(n.easing, `(t-${A})/${inDur.toFixed(6)}`)
    : "1";
  const outProgress = outDur > 1e-6
    ? easingExpr(n.easing, `(${D}-t)/${outDur.toFixed(6)}`)
    : "1";

  const inScale = `(1+(${S}-1)*${inProgress})`;
  const outScale = `(1+(${S}-1)*${outProgress})`;

  // if t < b → transition-in; else if t < c → hold; else → transition-out
  return `if(lt(t,${B}),${inScale},if(lt(t,${C}),${S},${outScale}))`;
}

function chainAcrossRegions(
  regions: NormalizedRegion[],
  perRegion: (n: NormalizedRegion) => string,
  outsideValue: string,
): string {
  let expr = outsideValue;
  // Build right-to-left so leftmost region is checked first
  for (let i = regions.length - 1; i >= 0; i--) {
    const n = regions[i];
    expr = `if(between(t,${n.a.toFixed(6)},${n.d.toFixed(6)}),${perRegion(n)},${expr})`;
  }
  return expr;
}

/**
 * Build the zoom crop+scale filter fragment to insert into a clip's
 * filter chain. Returns null if no region produces a visible zoom.
 *
 * `targetW`/`targetH` are the dimensions the surrounding `scale=...`
 * filter has just produced — the zoom rescales back to these so the
 * downstream chain (pad, fps, fade, backdrop, overlay) is unaffected.
 */
export function buildZoomCropFilter(
  regions: ZoomRegion[] | undefined,
  targetW: number,
  targetH: number,
): string | null {
  if (!hasAnyVisibleZoom(regions)) return null;
  const visible = (regions ?? [])
    .filter((r) => r.scale > 1.001 && r.endTime > r.startTime)
    .sort((x, y) => x.startTime - y.startTime)
    .map(normalize);
  if (visible.length === 0) return null;

  const scaleExpr = chainAcrossRegions(visible, regionScaleExpr, "1");
  const txExpr = chainAcrossRegions(visible, (n) => n.tx.toFixed(4), "50");
  const tyExpr = chainAcrossRegions(visible, (n) => n.ty.toFixed(4), "50");

  // Crop selects a window of size iw/scale × ih/scale centered as close
  // to (tx%, ty%) as possible while staying inside the source.
  //
  // Each of w/h/x/y is its own self-contained expression — crop's option
  // values are parsed independently at filter init and don't share state
  // (st/ld registers reset between options). That means scaleExpr is
  // duplicated across all four; for many regions this gets long but
  // FFmpeg evaluates each expression in C and handles it fine.
  //
  // No `eval=frame` — that's a scale-filter option, not a crop one. Crop
  // re-evaluates expressions per frame automatically when they reference
  // time-dependent constants (`t`, `n`, etc.).
  //
  // No `exact=1` — chroma-subsampled formats (yuv420p) need crop to round
  // to even dimensions, which the default (`exact=0`) handles.
  const w = `iw/(${scaleExpr})`;
  const h = `ih/(${scaleExpr})`;
  const x = `max(0,min(iw-iw/(${scaleExpr}),iw*(${txExpr})/100-iw/(2*(${scaleExpr}))))`;
  const y = `max(0,min(ih-ih/(${scaleExpr}),ih*(${tyExpr})/100-ih/(2*(${scaleExpr}))))`;

  // Note: no `eval=frame` — that's a scale-filter option, not a crop one.
  // Crop already re-evaluates expressions per frame when they reference
  // time-dependent constants like `t`.
  return (
    `,crop=w='${w}':h='${h}':x='${x}':y='${y}'` +
    `,scale=${targetW}:${targetH}:flags=lanczos`
  );
}

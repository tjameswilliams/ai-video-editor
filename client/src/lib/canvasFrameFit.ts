import type { Clip } from "../types";

/**
 * Canvas-box presets for fitting a clip's source into the project frame.
 *
 * Both presets are expressed through the existing canvasX/Y/Width/Height
 * percentage system (center + size as % of the output frame), which the
 * live preview and the FFmpeg export filter already honor. That means the
 * result survives to render with a single resample and no double-scale.
 *
 * - fit  (contain): the largest centered box with the clip's aspect ratio
 *   that stays fully inside the frame. A vertical phone clip on a
 *   horizontal project shrinks to full height, pillarboxed, whole screen
 *   visible, aspect preserved.
 * - cover (fill): the smallest centered box with the clip's aspect ratio
 *   that covers the whole frame, letting the overflow crop at the edges.
 */
export interface CanvasBox {
  canvasX: number;
  canvasY: number;
  canvasWidth: number;
  canvasHeight: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Aspect ratio of the clip as rendered: a 90/270 rotation swaps the source
 * dimensions before export scales it, so the effective aspect swaps too.
 * Returns null when the source dimensions are unknown.
 */
export function clipRenderAspect(
  clip: Pick<Clip, "width" | "height" | "rotation">
): number | null {
  if (!clip.width || !clip.height) return null;
  const rot = (((clip.rotation ?? 0) % 360) + 360) % 360;
  return rot === 90 || rot === 270
    ? clip.height / clip.width
    : clip.width / clip.height;
}

function box(
  clip: Pick<Clip, "width" | "height" | "rotation">,
  frameW: number,
  frameH: number,
  mode: "fit" | "cover"
): CanvasBox | null {
  const aspect = clipRenderAspect(clip);
  if (!aspect || !frameW || !frameH) return null;
  const frameAspect = frameW / frameH;
  let canvasWidth = 100;
  let canvasHeight = 100;
  const clipIsWider = aspect > frameAspect;
  const adjustHeight = mode === "fit" ? clipIsWider : !clipIsWider;
  if (aspect !== frameAspect) {
    if (adjustHeight) {
      canvasHeight = round2((frameAspect / aspect) * 100);
    } else {
      canvasWidth = round2((aspect / frameAspect) * 100);
    }
  }
  return { canvasX: 50, canvasY: 50, canvasWidth, canvasHeight };
}

/** Contain: shrink so the whole clip is visible inside the frame. */
export function fitCanvasBox(
  clip: Pick<Clip, "width" | "height" | "rotation">,
  frameW: number,
  frameH: number
): CanvasBox | null {
  return box(clip, frameW, frameH, "fit");
}

/** Cover: scale so the clip fills the frame, cropping the overflow. */
export function coverCanvasBox(
  clip: Pick<Clip, "width" | "height" | "rotation">,
  frameW: number,
  frameH: number
): CanvasBox | null {
  return box(clip, frameW, frameH, "cover");
}

/** True when the clip's current canvas transform matches the given box. */
export function matchesCanvasBox(
  clip: Pick<Clip, "canvasX" | "canvasY" | "canvasWidth" | "canvasHeight">,
  target: CanvasBox | null,
  epsilon = 0.05
): boolean {
  if (!target) return false;
  const close = (a: number, b: number) => Math.abs(a - b) <= epsilon;
  return (
    close(clip.canvasX ?? 50, target.canvasX) &&
    close(clip.canvasY ?? 50, target.canvasY) &&
    close(clip.canvasWidth ?? 100, target.canvasWidth) &&
    close(clip.canvasHeight ?? 100, target.canvasHeight)
  );
}

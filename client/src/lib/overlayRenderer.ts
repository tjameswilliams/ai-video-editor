import type { Overlay, Keyframe } from "../types";

/**
 * Client-side overlay positioning. Keeps keyframe + enter/exit animation
 * logic in a single place so the DraggableOverlay bounding box stays in
 * sync with the Remotion <Player> it wraps. Content-specific CSS (fonts,
 * backgrounds, shape borders) no longer lives here — those are rendered
 * by the infographics/ React components.
 */

function parseProps(overlay: Overlay): { properties: Record<string, unknown>; keyframes: Keyframe[] } {
  const properties = typeof overlay.properties === "string"
    ? JSON.parse(overlay.properties) : overlay.properties;
  const keyframes = typeof overlay.keyframes === "string"
    ? JSON.parse(overlay.keyframes) : overlay.keyframes;
  return { properties: properties || {}, keyframes: keyframes || [] };
}

export function getActiveOverlays(overlays: Overlay[], currentTime: number): Overlay[] {
  return overlays.filter((o) => currentTime >= o.startTime && currentTime < o.endTime);
}

function ease(t: number, easing: string = "linear"): number {
  t = Math.max(0, Math.min(1, t));
  switch (easing) {
    case "easeIn": return t * t;
    case "easeOut": return t * (2 - t);
    case "easeInOut": return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    default: return t;
  }
}

export function interpolateKeyframes(
  keyframes: Keyframe[],
  relativeTime: number,
  _baseValues: Record<string, unknown>,
): Record<string, unknown> {
  if (!keyframes || keyframes.length === 0) return {};

  const result: Record<string, unknown> = {};
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);

  const propNames = new Set<string>();
  for (const kf of sorted) {
    for (const key of Object.keys(kf.properties)) propNames.add(key);
  }

  for (const prop of propNames) {
    let before: { time: number; value: unknown; easing?: string } | null = null;
    let after: { time: number; value: unknown; easing?: string } | null = null;

    for (const kf of sorted) {
      if (kf.properties[prop] !== undefined) {
        if (kf.time <= relativeTime) {
          before = { time: kf.time, value: kf.properties[prop], easing: kf.easing };
        } else if (!after) {
          after = { time: kf.time, value: kf.properties[prop], easing: kf.easing };
        }
      }
    }

    if (before && after && typeof before.value === "number" && typeof after.value === "number") {
      const t = (relativeTime - before.time) / (after.time - before.time);
      const eased = ease(t, after.easing);
      result[prop] = before.value + (after.value - before.value) * eased;
    } else if (before) {
      result[prop] = before.value;
    } else if (after) {
      result[prop] = after.value;
    }
  }

  return result;
}

function computeAnimationOpacity(overlay: Overlay, relativeTime: number, totalDuration: number): number {
  let opacity = overlay.opacity;
  const enterDur = overlay.enterDuration || 0;
  const exitDur = overlay.exitDuration || 0;

  if (overlay.enterAnimation !== "none" && enterDur > 0 && relativeTime < enterDur) {
    opacity *= relativeTime / enterDur;
  }
  const timeFromEnd = totalDuration - relativeTime;
  if (overlay.exitAnimation !== "none" && exitDur > 0 && timeFromEnd < exitDur) {
    opacity *= timeFromEnd / exitDur;
  }
  return opacity;
}

function computeAnimationTransform(overlay: Overlay, relativeTime: number, totalDuration: number): string {
  const transforms: string[] = [];
  const enterDur = overlay.enterDuration || 0;
  const exitDur = overlay.exitDuration || 0;

  if (enterDur > 0 && relativeTime < enterDur) {
    const t = relativeTime / enterDur;
    const eased = ease(t, "easeOut");
    switch (overlay.enterAnimation) {
      case "slideLeft": transforms.push(`translateX(${(1 - eased) * -30}%)`); break;
      case "slideRight": transforms.push(`translateX(${(1 - eased) * 30}%)`); break;
      case "slideUp": transforms.push(`translateY(${(1 - eased) * 30}%)`); break;
      case "slideDown": transforms.push(`translateY(${(1 - eased) * -30}%)`); break;
      case "scaleIn": transforms.push(`scale(${eased})`); break;
    }
  }

  const timeFromEnd = totalDuration - relativeTime;
  if (exitDur > 0 && timeFromEnd < exitDur) {
    const t = timeFromEnd / exitDur;
    const eased = ease(t, "easeIn");
    switch (overlay.exitAnimation) {
      case "slideLeft": transforms.push(`translateX(${(1 - eased) * -30}%)`); break;
      case "slideRight": transforms.push(`translateX(${(1 - eased) * 30}%)`); break;
      case "slideUp": transforms.push(`translateY(${(1 - eased) * -30}%)`); break;
      case "slideDown": transforms.push(`translateY(${(1 - eased) * 30}%)`); break;
    }
  }

  if (overlay.rotation) {
    transforms.push(`rotate(${overlay.rotation}deg)`);
  }
  return transforms.join(" ");
}

/**
 * Bounding-box-only CSS: position, size, opacity, transform. The inner
 * <Player> (InfographicLayer) renders the overlay content itself.
 */
export function computeOverlayBoxStyle(
  overlay: Overlay,
  currentTime: number,
  containerWidth: number,
  containerHeight: number,
): React.CSSProperties {
  const { keyframes } = parseProps(overlay);
  const relativeTime = currentTime - overlay.startTime;
  const totalDuration = overlay.endTime - overlay.startTime;

  const interpolated = interpolateKeyframes(keyframes, relativeTime, {
    x: overlay.x, y: overlay.y, width: overlay.width, height: overlay.height,
    opacity: overlay.opacity, rotation: overlay.rotation,
  });

  const x = (interpolated.x as number) ?? overlay.x;
  const y = (interpolated.y as number) ?? overlay.y;
  const w = (interpolated.width as number) ?? overlay.width;
  const h = (interpolated.height as number) ?? overlay.height;
  const baseOpacity = (interpolated.opacity as number) ?? overlay.opacity;
  const rotation = (interpolated.rotation as number) ?? overlay.rotation;

  const pxX = (x / 100) * containerWidth;
  const pxY = (y / 100) * containerHeight;
  const pxW = (w / 100) * containerWidth;
  const pxH = (h / 100) * containerHeight;

  const anchorX = overlay.anchorX ?? 0.5;
  const anchorY = overlay.anchorY ?? 0.5;
  const left = pxX - pxW * anchorX;
  const top = pxY - pxH * anchorY;

  const overlayWithInterp = { ...overlay, opacity: baseOpacity, rotation };
  const animOpacity = computeAnimationOpacity(overlayWithInterp, relativeTime, totalDuration);
  const animTransform = computeAnimationTransform(overlayWithInterp, relativeTime, totalDuration);

  return {
    position: "absolute",
    left,
    top,
    width: pxW,
    height: pxH,
    opacity: animOpacity,
    transform: animTransform || undefined,
    pointerEvents: "none",
  };
}

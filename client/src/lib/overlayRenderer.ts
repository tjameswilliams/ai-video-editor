import type { Overlay, Keyframe } from "../types";

/** Parse JSON fields that may be strings */
function parseProps(overlay: Overlay): { properties: Record<string, unknown>; keyframes: Keyframe[] } {
  const properties = typeof overlay.properties === "string"
    ? JSON.parse(overlay.properties) : overlay.properties;
  const keyframes = typeof overlay.keyframes === "string"
    ? JSON.parse(overlay.keyframes) : overlay.keyframes;
  return { properties: properties || {}, keyframes: keyframes || [] };
}

/** Filter overlays visible at the given time */
export function getActiveOverlays(overlays: Overlay[], currentTime: number): Overlay[] {
  return overlays.filter((o) => currentTime >= o.startTime && currentTime < o.endTime);
}

/** Easing functions */
function ease(t: number, easing: string = "linear"): number {
  t = Math.max(0, Math.min(1, t));
  switch (easing) {
    case "easeIn": return t * t;
    case "easeOut": return t * (2 - t);
    case "easeInOut": return t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    default: return t;
  }
}

/** Interpolate between keyframe values at a given relative time */
export function interpolateKeyframes(
  keyframes: Keyframe[],
  relativeTime: number,
  baseValues: Record<string, unknown>
): Record<string, unknown> {
  if (!keyframes || keyframes.length === 0) return {};

  const result: Record<string, unknown> = {};
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);

  // Collect all animated property names
  const propNames = new Set<string>();
  for (const kf of sorted) {
    for (const key of Object.keys(kf.properties)) propNames.add(key);
  }

  for (const prop of propNames) {
    // Find surrounding keyframes for this property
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

/** Compute animation-adjusted opacity for enter/exit presets */
function computeAnimationOpacity(overlay: Overlay, relativeTime: number, totalDuration: number): number {
  let opacity = overlay.opacity;
  const enterDur = overlay.enterDuration || 0;
  const exitDur = overlay.exitDuration || 0;

  // Fade in
  if (overlay.enterAnimation !== "none" && enterDur > 0 && relativeTime < enterDur) {
    opacity *= relativeTime / enterDur;
  }

  // Fade out
  const timeFromEnd = totalDuration - relativeTime;
  if (overlay.exitAnimation !== "none" && exitDur > 0 && timeFromEnd < exitDur) {
    opacity *= timeFromEnd / exitDur;
  }

  return opacity;
}

/** Compute animation-adjusted transform for enter/exit presets */
function computeAnimationTransform(overlay: Overlay, relativeTime: number, totalDuration: number): string {
  const transforms: string[] = [];
  const enterDur = overlay.enterDuration || 0;
  const exitDur = overlay.exitDuration || 0;

  // Enter animation offset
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

  // Exit animation offset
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

  // Base rotation
  if (overlay.rotation) {
    transforms.push(`rotate(${overlay.rotation}deg)`);
  }

  return transforms.join(" ");
}

/** Compute CSS styles for an overlay at the current time.
 *  outputHeight is the project's target resolution height (e.g. 1080).
 *  Font sizes and padding are defined at that resolution and scaled
 *  proportionally to the preview container. */
export function computeOverlayStyle(
  overlay: Overlay,
  currentTime: number,
  containerWidth: number,
  containerHeight: number,
  outputHeight: number = 1080,
): React.CSSProperties {
  const { properties, keyframes } = parseProps(overlay);
  const relativeTime = currentTime - overlay.startTime;
  const totalDuration = overlay.endTime - overlay.startTime;

  // Apply keyframe interpolation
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

  // Convert percentage to pixels
  const pxX = (x / 100) * containerWidth;
  const pxY = (y / 100) * containerHeight;
  const pxW = (w / 100) * containerWidth;
  const pxH = (h / 100) * containerHeight;

  // Anchor offset
  const anchorX = overlay.anchorX ?? 0.5;
  const anchorY = overlay.anchorY ?? 0.5;
  const left = pxX - pxW * anchorX;
  const top = pxY - pxH * anchorY;

  const overlayWithInterp = { ...overlay, opacity: baseOpacity, rotation };
  const animOpacity = computeAnimationOpacity(overlayWithInterp, relativeTime, totalDuration);
  const animTransform = computeAnimationTransform(overlayWithInterp, relativeTime, totalDuration);

  const style: React.CSSProperties = {
    position: "absolute",
    left,
    top,
    width: pxW,
    height: pxH,
    opacity: animOpacity,
    transform: animTransform || undefined,
    pointerEvents: "none",
  };

  // Scale factor: font sizes and padding are defined at the output resolution,
  // scale them to fit the preview container.
  const scale = containerHeight / outputHeight;

  // Type-specific styling
  if (overlay.type === "text") {
    const rawFontSize = (properties.fontSize as number) || 24;
    const rawPadding = (properties.padding as number) || 0;
    const rawBorderRadius = (properties.borderRadius as number) || 0;
    const textAlign = (properties.textAlign as string) || "center";
    const verticalAlign = (properties.verticalAlign as string) || "center";
    const flexMap: Record<string, string> = { left: "flex-start", center: "center", right: "flex-end", top: "flex-start", bottom: "flex-end" };
    Object.assign(style, {
      display: "flex",
      flexDirection: "column" as const,
      alignItems: flexMap[textAlign] || "center",
      justifyContent: flexMap[verticalAlign] || "center",
      textAlign: textAlign as "left" | "center" | "right",
      fontFamily: (properties.fontFamily as string) || "sans-serif",
      fontSize: rawFontSize * scale,
      fontWeight: (properties.fontWeight as string) || "normal",
      fontStyle: (properties.fontStyle as string) || "normal",
      color: (properties.color as string) || "#ffffff",
      backgroundColor: (properties.backgroundColor as string) || "transparent",
      padding: rawPadding * scale,
      borderRadius: rawBorderRadius * scale,
      lineHeight: (properties.lineHeight as number) || 1.2,
      textShadow: (properties.shadow as string) || undefined,
      overflow: "hidden",
      whiteSpace: "pre-wrap" as const,
      wordBreak: "break-word" as const,
    });
  } else if (overlay.type === "shape") {
    const shape = (properties.shape as string) || "rect";
    const rawStrokeWidth = (properties.strokeWidth as number) || 0;
    const rawBorderRadius = (properties.borderRadius as number) || 0;
    Object.assign(style, {
      backgroundColor: (properties.fillColor as string) || "transparent",
      border: rawStrokeWidth
        ? `${rawStrokeWidth * scale}px solid ${(properties.strokeColor as string) || "#ffffff"}`
        : undefined,
      borderRadius: shape === "circle" ? "50%" : (rawBorderRadius * scale),
    });
  }

  return style;
}

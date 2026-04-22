/**
 * Build FFmpeg filter chain for overlay compositing.
 *
 * All overlays are pre-rendered to transparent PNG images by overlayCanvas.ts.
 * This module handles positioning, timing, opacity (fade in/out), and slide
 * animations using FFmpeg's overlay filter.
 *
 * Each overlay PNG is added as a looped image input (-loop 1 -framerate N -t D)
 * so that fade and timing filters work correctly with time-based expressions.
 */

interface OverlaySpec {
  type: "text" | "shape" | "image";
  component?: string;
  startTime: number;
  endTime: number;
  x: number; // percentage 0-100
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  anchorX: number;
  anchorY: number;
  properties: Record<string, unknown>;
  enterAnimation: string;
  exitAnimation: string;
  enterDuration: number;
  exitDuration: number;
  filePath?: string;
  /**
   * If true, `filePath` points to a video (WebM with alpha) that already
   * contains real timed frames. The filter chain will skip `-loop 1` on the
   * input and will NOT inject enter/exit fade filters (animations are baked
   * into the Remotion render — though Phase 1's text.basic is still static,
   * so FFmpeg fades are still applied; flip this to true once components
   * handle their own enter/exit).
   */
  preRenderedAsVideo?: boolean;
}

interface AdditionalInput {
  path: string;
  /** FFmpeg input options placed before -i (e.g., ["-loop", "1", "-t", "5"]) */
  options: string[];
}

interface OverlayFilterResult {
  filterParts: string[];
  finalLabel: string;
  additionalInputs: AdditionalInput[];
}

/**
 * Build x/y offset expressions for slide animations.
 * Returns { dx, dy } expressions to ADD to the base position.
 * Uses easeOut for enter, easeIn for exit (matching the preview).
 * The slide distance is 30% of the element dimensions (matching CSS translateX/Y(30%)).
 */
function buildSlideExprs(overlay: OverlaySpec, pxW: number, pxH: number): { dx: string; dy: string } {
  const s = overlay.startTime;
  const e = overlay.endTime;
  const enterDur = overlay.enterDuration || 0;
  const exitDur = overlay.exitDuration || 0;
  const parts: { dx: string; dy: string }[] = [];

  // Enter slide: offset that decreases from full to 0 during enterDur
  if (enterDur > 0 && overlay.enterAnimation.startsWith("slide")) {
    // easeOut(p) = p*(2-p) → offset = (1-easeOut(p)) * distance = (1-p)^2 * distance
    const p = `min((t-${s})/${enterDur}\\,1)`;
    const remain = `(1-${p})*(1-${p})`;
    const dist = 0.3;
    switch (overlay.enterAnimation) {
      case "slideLeft":  parts.push({ dx: `${remain}*${Math.round(-dist * pxW)}`, dy: "0" }); break;
      case "slideRight": parts.push({ dx: `${remain}*${Math.round(dist * pxW)}`, dy: "0" }); break;
      case "slideUp":    parts.push({ dx: "0", dy: `${remain}*${Math.round(dist * pxH)}` }); break;
      case "slideDown":  parts.push({ dx: "0", dy: `${remain}*${Math.round(-dist * pxH)}` }); break;
    }
  }

  // Exit slide: offset that increases from 0 to full during exitDur
  if (exitDur > 0 && overlay.exitAnimation.startsWith("slide")) {
    const exitStart = e - exitDur;
    const pClean = `max(0\\,min((t-${exitStart})/${exitDur}\\,1))`;
    const sq = `${pClean}*${pClean}`;
    const dist = 0.3;
    switch (overlay.exitAnimation) {
      case "slideLeft":  parts.push({ dx: `${sq}*${Math.round(-dist * pxW)}`, dy: "0" }); break;
      case "slideRight": parts.push({ dx: `${sq}*${Math.round(dist * pxW)}`, dy: "0" }); break;
      case "slideUp":    parts.push({ dx: "0", dy: `${sq}*${Math.round(dist * pxH)}` }); break;
      case "slideDown":  parts.push({ dx: "0", dy: `${sq}*${Math.round(-dist * pxH)}` }); break;
    }
  }

  if (parts.length === 0) return { dx: "0", dy: "0" };

  const dx = parts.map(p => p.dx).filter(d => d !== "0").join("+") || "0";
  const dy = parts.map(p => p.dy).filter(d => d !== "0").join("+") || "0";
  return { dx, dy };
}

export function buildOverlayFilters(
  overlays: OverlaySpec[],
  resolution: { width: number; height: number },
  currentVideoLabel: string,
  frameRate: number = 30,
): OverlayFilterResult {
  const filterParts: string[] = [];
  const additionalInputs: AdditionalInput[] = [];
  let label = currentVideoLabel;
  let idx = 0;

  for (const overlay of overlays) {
    if (!overlay.filePath) continue;

    const nextLabel = `vovl${idx}`;

    // Convert percentage to pixels
    const pxW = Math.round((overlay.width / 100) * resolution.width);
    const pxH = Math.round((overlay.height / 100) * resolution.height);
    const anchorX = overlay.anchorX ?? 0.5;
    const anchorY = overlay.anchorY ?? 0.5;
    const pxX = Math.round((overlay.x / 100) * resolution.width - pxW * anchorX);
    const pxY = Math.round((overlay.y / 100) * resolution.height - pxH * anchorY);

    const duration = overlay.endTime - overlay.startTime;
    const enterDur = overlay.enterDuration || 0;
    const exitDur = overlay.exitDuration || 0;

    // Add as an input. For PNG overlays (canvas path), loop the still image
    // so fade filters can animate over time. For WebM (Remotion path), the
    // input already has real frames covering the overlay duration.
    additionalInputs.push({
      path: overlay.filePath,
      options: overlay.preRenderedAsVideo
        ? []
        : ["-loop", "1", "-framerate", String(frameRate), "-t", String(duration + 1)],
    });
    const inputRef = additionalInputs.length;
    const imgLabel = `img${idx}`;

    // Build filter chain for this overlay's image stream:
    // 1. Scale to exact overlay dimensions (PNG is already this size, but ensures format)
    // 2. Convert to yuva420p for alpha channel support
    // 3. Apply base opacity via colorchannelmixer
    // 4. Apply fade in/out (alpha=1 means affect only alpha channel)
    // 5. Shift timestamps with setpts so the overlay stream aligns with the main
    //    video timeline. Without this, overlays after t=0 would have no frames
    //    at the time the enable expression expects them.
    let imgFilter = `[INPUT_${inputRef}:v]scale=${pxW}:${pxH},format=yuva420p`;

    // Base opacity
    if (overlay.opacity < 1) {
      imgFilter += `,colorchannelmixer=aa=${overlay.opacity.toFixed(3)}`;
    }

    // Fade in (on the overlay stream, which starts at t=0 before setpts shift)
    const hasFadeIn = overlay.enterAnimation !== "none" && enterDur > 0;
    if (hasFadeIn) {
      imgFilter += `,fade=t=in:st=0:d=${enterDur}:alpha=1`;
    }

    // Fade out
    const hasFadeOut = overlay.exitAnimation !== "none" && exitDur > 0;
    if (hasFadeOut) {
      imgFilter += `,fade=t=out:st=${Math.max(0, duration - exitDur)}:d=${exitDur}:alpha=1`;
    }

    // Shift the overlay stream's timestamps to align with the main video timeline.
    // The overlay stream runs from 0..duration; after this it runs from startTime..endTime.
    if (overlay.startTime > 0) {
      imgFilter += `,setpts=PTS+${overlay.startTime}/TB`;
    }

    imgFilter += `[${imgLabel}]`;
    filterParts.push(imgFilter);

    // Build position expressions with slide offsets
    const slide = buildSlideExprs(overlay, pxW, pxH);
    const imgX = slide.dx !== "0" ? `${pxX}+(${slide.dx})` : String(pxX);
    const imgY = slide.dy !== "0" ? `${pxY}+(${slide.dy})` : String(pxY);

    // Composite overlay onto video with timing control
    const enable = `between(t\\,${overlay.startTime}\\,${overlay.endTime})`;
    filterParts.push(
      `[${label}][${imgLabel}]overlay=x='${imgX}':y='${imgY}':enable='${enable}':format=auto:eof_action=pass:shortest=0[${nextLabel}]`
    );

    label = nextLabel;
    idx++;
  }

  return {
    filterParts,
    finalLabel: label,
    additionalInputs,
  };
}

/**
 * Per-overlay render dispatch: choose between the legacy canvas fast path
 * (server/lib/overlayCanvas.ts) and the Remotion React path
 * (server/lib/remotionRender.ts).
 *
 * Decision rules:
 *   1. If the component's manifest.renderStrategy is "remotion", go Remotion.
 *   2. If the overlay has a non-empty keyframes array, go Remotion (the canvas
 *      path doesn't understand custom keyframes).
 *   3. Otherwise, canvas. This keeps the legacy four components fast on exports
 *      that use only preset fades/slides.
 *
 * REMOTION_OVERLAYS=1 forces every overlay through Remotion - useful for
 * debugging the parity test without editing manifests.
 */

import type { OverlaySpec } from "./video";
import { preRenderOverlays } from "./overlayCanvas";
import { renderOverlayToWebM } from "./remotionRender";
import { MANIFEST } from "../../infographics/manifest";

export interface PreparedOverlays {
  specs: OverlaySpec[];
  tempFiles: string[];
}

function hasCustomKeyframes(overlay: OverlaySpec): boolean {
  const kf = (overlay as unknown as { keyframes?: unknown }).keyframes;
  if (Array.isArray(kf)) return kf.length > 0;
  if (typeof kf === "string") {
    try {
      const parsed = JSON.parse(kf);
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

function shouldUseRemotion(overlay: OverlaySpec): boolean {
  if (process.env.REMOTION_OVERLAYS === "1") return true;

  const componentId = overlay.component;
  if (!componentId) return false;

  // LLM-authored components live under `custom.<hash>` and are always
  // Remotion-only - no manifest entry, no canvas fallback.
  if (componentId.startsWith("custom.")) return true;

  const manifest = MANIFEST[componentId];
  if (!manifest) {
    // Unknown component id → canvas path will silently skip; let Remotion
    // handle it and show a visible error frame from InfographicFrame.
    return true;
  }

  if (manifest.renderStrategy === "remotion") return true;
  if (hasCustomKeyframes(overlay)) return true;
  return false;
}

export async function prepareOverlays(
  overlays: OverlaySpec[],
  resolution: { width: number; height: number },
  frameRate: number,
  // Design resolution used for sizing Remotion composition renders. When
  // omitted or equal to `resolution`, renders match the export canvas
  // exactly. When different (e.g. exporting a 1920x1080 project at
  // 1080x1920), overlays render at their design pixel size and FFmpeg
  // scales to the export overlay box - keeping text proportional.
  designResolution: { width: number; height: number } = resolution,
): Promise<PreparedOverlays> {
  const remotionIndices: number[] = [];
  const canvasIndices: number[] = [];
  for (let i = 0; i < overlays.length; i++) {
    (shouldUseRemotion(overlays[i]) ? remotionIndices : canvasIndices).push(i);
  }

  // Visibility: which overlays were classified how. "Infographics stopped
  // rendering" is usually a routing mistake one layer up from the bundle.
  const routingSummary = overlays.map((o, i) => ({
    i,
    component: o.component ?? "(none)",
    type: o.type,
    route: remotionIndices.includes(i) ? "remotion" : "canvas",
  }));
  console.log(
    `[overlay-router] prepareOverlays count=${overlays.length} remotion=${remotionIndices.length} canvas=${canvasIndices.length}`,
  );
  for (const r of routingSummary) {
    console.log(`[overlay-router]   [${r.i}] type=${r.type} component=${r.component} → ${r.route}`);
  }

  const tempFiles: string[] = [];
  const outSpecs: OverlaySpec[] = new Array(overlays.length);

  if (canvasIndices.length > 0) {
    const canvasInputs = canvasIndices.map((i) => overlays[i]);
    // Canvas overlays draw text directly at output resolution; pre-render at
    // `designResolution` so absolute font sizes stay in proportion to the
    // overlay box across different export resolutions. FFmpeg's overlay
    // filter then scales to the export dimensions.
    const { specs: rendered, tempFiles: pngTemps } = await preRenderOverlays(
      canvasInputs,
      designResolution,
    );
    tempFiles.push(...pngTemps);
    rendered.forEach((spec, j) => {
      outSpecs[canvasIndices[j]] = spec;
    });
  }

  // Collect every custom.<hash> referenced in this export so we can build
  // a single scoped Remotion bundle covering exactly those components plus
  // built-ins, instead of dragging in every custom on disk.
  const projectCustomIds = Array.from(
    new Set(
      remotionIndices
        .map((i) => overlays[i].component)
        .filter((c): c is string => typeof c === "string" && c.startsWith("custom.")),
    ),
  );

  // Dispatch all Remotion renders; true concurrency is enforced by the
  // shared remotionRenderGate (see server/lib/remotionRenderGate.ts), which
  // also coordinates with timeline thumbnail renders. Releasing all jobs at
  // once here is fine - queueing happens at the gate, and renders not yet
  // started consume nothing but a promise.
  await Promise.all(remotionIndices.map(async (i) => {
    const overlay = overlays[i];
    const overlayT0 = Date.now();
    try {
      const result = await renderOverlayToWebM(
        overlay,
        designResolution,
        frameRate,
        projectCustomIds.length > 0 ? projectCustomIds : undefined,
      );
      if (result) {
        if (result.tempFile) tempFiles.push(result.tempFile);
        outSpecs[i] = {
          ...overlay,
          filePath: result.path,
          preRenderedAsVideo: true,
        };
        console.log(
          `[overlay-router] [${i}] remotion ok in ${Date.now() - overlayT0}ms path=${result.path}`,
        );
      } else {
        console.warn(
          `[overlay-router] [${i}] remotion returned null (componentId missing) - using untransformed spec`,
        );
        outSpecs[i] = overlay;
      }
    } catch (err) {
      // The canvas renderer can only draw text/shape/image overlays. For
      // anything else (infographics, custom components, kinetic captions)
      // "falling back" used to mean silently exporting a fully transparent
      // PNG - the export succeeded and the overlay just vanished. Fail the
      // export loudly instead so the user learns the renderer is broken.
      const canvasCanRender =
        overlay.type === "text" || overlay.type === "shape" || overlay.type === "image";
      if (!canvasCanRender) {
        throw new Error(
          `Rendering failed for overlay component "${overlay.component}": ${(err as Error).message}. ` +
            `This overlay needs the Chrome-based renderer, which isn't working - run the health check in Settings, then retry the export.`,
        );
      }
      console.error(
        `[overlay-router] [${i}] remotion FAILED for component=${overlay.component} after ${Date.now() - overlayT0}ms, falling back to canvas: ${(err as Error).message}`,
      );
      const { specs: rendered, tempFiles: pngTemps } = await preRenderOverlays(
        [overlay],
        designResolution,
      );
      tempFiles.push(...pngTemps);
      outSpecs[i] = rendered[0];
    }
  }));

  return { specs: outSpecs, tempFiles };
}

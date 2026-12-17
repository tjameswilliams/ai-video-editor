/**
 * Render a single frame of a compiled `custom.<hash>` component at a tiny
 * resolution to detect runtime errors before we commit to a full render.
 *
 * Uses @remotion/renderer's renderStill - faster than renderMedia for a
 * single frame, and the error surface is identical (Chromium runtime +
 * React render path), which is what we care about.
 */

import { resolve } from "path";
import { mkdir, stat } from "fs/promises";
import { getUploadsDir, getChromeExecutablePath } from "../config";
import { getRemotionBundle } from "../remotionBundle";

export interface SmokeRenderResult {
  ok: boolean;
  /** Path to the PNG written for a successful render. Absent on failure. */
  outputPath?: string;
  /** Frame index that was rendered - useful for logs/debugging. */
  frame?: number;
  /** Size of the resulting PNG in bytes. */
  bytes?: number;
  /** Error message captured from the headless render. */
  error?: string;
}

/**
 * Render a single frame of the given component at 320×180 into
 * uploads/.remotion-cache/_smoke/<hash>.png and return whether it succeeded.
 *
 * The frame is chosen ~2s in (capped at half the component's duration) so
 * fade-ins and other opening animations have settled. Rendering frame 0
 * produces a blank poster for almost every LLM-authored component, which
 * then misleads the vision reviewer and the client's packaged-bundle
 * fallback - both consume this PNG.
 *
 * Wall-clock timeout fires after 45s so a runaway render can't stall the
 * authoring loop.
 */
export async function smokeRenderCustomComponent(
  componentId: string,
  timeoutMs = 45_000,
): Promise<SmokeRenderResult> {
  const smokeDir = resolve(getUploadsDir(), ".remotion-cache", "_smoke");
  await mkdir(smokeDir, { recursive: true });
  const outputLocation = resolve(
    smokeDir,
    `${componentId.replace(/[^a-z0-9_.-]/gi, "_")}.png`,
  );

  let chosenFrame = 0;

  const task = (async () => {
    // Scoped bundle: just this one custom component, no built-ins. Esbuild
    // crawls react + remotion + the new file rather than every custom on
    // disk - typically 1-3s instead of 30s+ at scale.
    const serveUrl = await getRemotionBundle({
      customComponentIds: [componentId],
      includeBuiltins: false,
    });
    const { renderStill, selectComposition } = await import("@remotion/renderer");

    const inputProps = { component: componentId, props: {} };

    const composition = await selectComposition({
      serveUrl,
      id: "Infographic",
      inputProps,
      browserExecutable: getChromeExecutablePath() ?? undefined,
    });

    const fps = composition.fps || 30;
    const lastFrame = Math.max(0, (composition.durationInFrames ?? 1) - 1);
    // 2s in, but never past the midpoint - short clips shouldn't render their
    // last frame where the component may already be fading out.
    chosenFrame = Math.min(Math.round(fps * 2), Math.floor(lastFrame / 2));
    if (chosenFrame < 0) chosenFrame = 0;

    await renderStill({
      serveUrl,
      composition: {
        ...composition,
        width: 320,
        height: 180,
      },
      frame: chosenFrame,
      output: outputLocation,
      inputProps,
      imageFormat: "png",
      browserExecutable: getChromeExecutablePath() ?? undefined,
    });

    return outputLocation;
  })();

  try {
    const path = await Promise.race([
      task,
      new Promise<never>((_, rej) =>
        setTimeout(
          () => rej(new Error(`smoke render timed out after ${timeoutMs}ms`)),
          timeoutMs,
        ),
      ),
    ]);
    let bytes: number | undefined;
    try {
      bytes = (await stat(path)).size;
    } catch {}
    console.log(
      `[smoke-render] ok component=${componentId} frame=${chosenFrame} bytes=${bytes ?? "?"} path=${path}`,
    );
    return { ok: true, outputPath: path, frame: chosenFrame, bytes };
  } catch (err) {
    const msg = (err as Error).message;
    console.warn(
      `[smoke-render] failed component=${componentId} frame=${chosenFrame} error=${msg}`,
    );
    return { ok: false, error: msg, frame: chosenFrame };
  }
}

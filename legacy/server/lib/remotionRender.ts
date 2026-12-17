/**
 * Render a single overlay to a transparent ProRes 4444 MOV using
 * @remotion/renderer. The resulting file is fed into the existing FFmpeg
 * overlay filter chain as an additional input (like the legacy PNG path),
 * but without -loop 1 since the Remotion video already has real timed frames
 * and baked-in enter/exit animations.
 *
 * Content-addressed cache
 * -----------------------
 * Renders are slow (~5s cold for a new overlay) but 100% deterministic given
 * (component, props, durationFrames, pixel size, schemaVersion, encoder). We
 * hash those into a sha256 and store the output at
 * uploads/.remotion-cache/<hash>.mov. On cache hit we skip renderMedia
 * entirely - returning the existing path in a few ms. The cache survives
 * between exports; it's invalidated by bumping schemaVersion on a
 * component's manifest entry or ENCODER_VERSION when output settings change.
 */

import { resolve } from "path";
import { createHash, randomBytes } from "crypto";
import { existsSync, statSync } from "fs";
import { mkdir, rename, unlink } from "fs/promises";
import { getUploadsDir, getApiOrigin, getChromeExecutablePath } from "./config";
import { getRemotionBundle } from "./remotionBundle";
import { withRemotionRender } from "./remotionRenderGate";
import { customComponentSourceHash } from "./codegen/compile";
import { touchCacheEntry } from "./remotionCachePrune";
import type { OverlaySpec } from "./video";

// Each renderMedia call spawns its own Chromium and registers a set of
// exit/SIGINT/SIGTERM/SIGHUP listeners on `process` for cleanup. Beyond ~10
// concurrent renders Node prints MaxListenersExceededWarning for each signal
// and floods the logs. The listener count is bounded by the overlay count on
// a single export (each browser removes its listeners when it closes), so
// it's safe to raise the cap. Sharing a single browser across renders would
// also silence the warning but isn't safe - Remotion's cycle-browser-tabs
// loop in one render calls Page.bringToFront while a concurrent render has
// just closed its page, producing "Session closed" errors mid-export.
if (process.getMaxListeners() < 100) {
  process.setMaxListeners(100);
}

export interface RemotionRenderResult {
  /** Path to a transparent ProRes 4444 MOV file. */
  path: string;
  /** Duration of the rendered clip in seconds (end - start). */
  durationSec: number;
  /**
   * Temp file to clean up after the export FFmpeg run completes. `null` for
   * cache hits so the caller doesn't delete the cache entry.
   */
  tempFile: string | null;
}

function cacheDir(): string {
  return resolve(getUploadsDir(), ".remotion-cache");
}

// Bump when the encoder settings below change so that stale cache entries
// (rendered with a different codec/pixel format) get re-rendered rather than
// silently reused. Also bump when the bundle path changes - pre-scope-cache
// MOVs for custom components were rendered against a /tmp bundle that
// couldn't resolve react/remotion, leaving broken or "Unknown component"
// MOVs in the cache that would otherwise be reused forever. Bump again when
// apiOrigin/<base> injection is added - pre-injection MOVs baked in 404s for
// any component that referenced /api/uploads/... and would keep showing
// broken-image placeholders if reused. Bump again when the apiOrigin source
// switched from a hardcoded port to the runtime registry - the v6 cache had
// MOVs rendered against 127.0.0.1:3084, which is the wrong port in Electron.
const ENCODER_VERSION = 7;

function hashOverlay(
  componentId: string,
  props: unknown,
  durationInFrames: number,
  pxW: number,
  pxH: number,
  schemaVersion: number,
): string {
  const h = createHash("sha256");
  h.update(componentId);
  h.update("|");
  h.update(JSON.stringify(props ?? {}));
  h.update("|");
  h.update(`${durationInFrames}x${pxW}x${pxH}`);
  h.update("|");
  h.update(`v${schemaVersion}`);
  h.update("|");
  h.update(`enc${ENCODER_VERSION}`);
  // For LLM-authored components, fold the current on-disk source hash into
  // the key. The componentId is the *directory name* (a hash of the source
  // at creation time) - when the file is later edited in place (via the
  // Edit tool, a manual rewrite, etc.) the directory name doesn't change,
  // so without this factor we'd happily reuse the pre-edit MOV forever.
  const srcHash = customComponentSourceHash(componentId);
  if (srcHash) {
    h.update("|");
    h.update(`src${srcHash}`);
  }
  return h.digest("hex");
}

export async function renderOverlayToWebM(
  overlay: OverlaySpec,
  resolution: { width: number; height: number },
  frameRate: number,
  /**
   * Optional list of every custom.<hash> component used by the project
   * being exported. When provided, the bundle is scoped to just those
   * (plus built-ins) instead of importing every custom on disk via the
   * global Composition.tsx. Multiple overlays in one export share a
   * single scoped bundle through the per-scope cache. Omit to use the
   * legacy global bundle (matches the standalone-test call sites).
   */
  projectCustomComponentIds?: string[],
): Promise<RemotionRenderResult | null> {
  const componentId = overlay.component;
  if (!componentId) return null;

  const pxW = Math.max(2, Math.round((overlay.width / 100) * resolution.width));
  const pxH = Math.max(2, Math.round((overlay.height / 100) * resolution.height));
  const durationSec = Math.max(1 / frameRate, overlay.endTime - overlay.startTime);
  const durationInFrames = Math.max(1, Math.round(durationSec * frameRate));

  const props = overlay.properties ?? {};
  const schemaVersion = (overlay as unknown as { schemaVersion?: number }).schemaVersion ?? 1;
  const hash = hashOverlay(componentId, props, durationInFrames, pxW, pxH, schemaVersion);

  await mkdir(cacheDir(), { recursive: true });
  const cachedPath = resolve(cacheDir(), `${hash}.mov`);

  // Cache hit: deterministic reuse. Require the file to be non-empty - a
  // zero-byte entry means a previous render crashed mid-write, and reusing it
  // would cause FFmpeg to fail with "EBML header parsing failed" on the next
  // export. Treat empty entries as misses so they get rewritten.
  if (existsSync(cachedPath) && statSync(cachedPath).size > 0) {
    await touchCacheEntry(cachedPath);
    return { path: cachedPath, durationSec, tempFile: null };
  }

  const serveUrl = await getRemotionBundle(
    projectCustomComponentIds
      ? { customComponentIds: projectCustomComponentIds, includeBuiltins: true }
      : undefined,
  );
  const { renderMedia, selectComposition, makeCancelSignal } = await import("@remotion/renderer");

  // The Remotion bundle is served from its own localhost:3000-3002 origin,
  // so relative URLs like /api/uploads/foo.svg in components 404 against
  // that origin instead of resolving to the API server. Pass the API origin
  // through inputProps so InfographicFrame can install a <base> tag that
  // redirects all relative URL resolution to the API server. Loopback only
  // - exports run in-process with the API server, never cross-machine. The
  // port is dynamic in Electron (net.createServer().listen(0)), so read it
  // from the registry that server startup populates rather than hardcoding.
  const apiOrigin = process.env.API_ORIGIN ?? getApiOrigin();
  if (!apiOrigin) {
    throw new Error(
      "[remotion-render] API origin not registered - server bootstrap must call setApiPort() before any export runs.",
    );
  }
  const inputProps = { component: componentId, props, apiOrigin };

  // Render to a temp path and rename on success. If renderMedia throws or is
  // cancelled, the temp file is cleaned up so the cache never contains a
  // partial or zero-byte entry.
  const tmpPath = resolve(cacheDir(), `${hash}.${process.pid}.${randomBytes(6).toString("hex")}.tmp.mov`);

  // The render is gated through withRemotionRender so the export doesn't
  // spawn 15 Chromium instances at once on a 16-core host. The wall-clock
  // timer is armed *inside* the gate so queued renders don't eat their own
  // budget while waiting in line.
  await withRemotionRender("export", async () => {
    // Cap each render so a misbehaving component can't hang the whole export.
    // Covers both delayRender() stalls (via timeoutInMilliseconds) and any
    // other indefinite hang inside Chromium (via cancelSignal wall-clock
    // timeout). overlayRouter.ts catches the resulting error and falls back
    // to the canvas renderer for that overlay, so the export still completes.
    //
    // The budget scales with frame count: a 60-frame badge finishes in
    // seconds, but a 900-frame intricate animation can legitimately need
    // several minutes of Chromium wall-clock. 300ms/frame + 30s baseline,
    // capped at 10 min.
    const RENDER_TIMEOUT_MS = Math.min(
      10 * 60_000,
      Math.max(60_000, 30_000 + durationInFrames * 300),
    );
    const { cancelSignal, cancel } = makeCancelSignal();
    const timer = setTimeout(() => {
      console.error(
        `[remotion-render] timed out after ${RENDER_TIMEOUT_MS}ms rendering component=${componentId} (size=${pxW}x${pxH}, frames=${durationInFrames}). Falling back to canvas.`,
      );
      cancel();
    }, RENDER_TIMEOUT_MS);

    try {
      const composition = await selectComposition({
        serveUrl,
        id: "Infographic",
        inputProps,
        timeoutInMilliseconds: 30_000,
        browserExecutable: getChromeExecutablePath() ?? undefined,
      });
      await renderMedia({
        serveUrl,
        browserExecutable: getChromeExecutablePath() ?? undefined,
        composition: {
          ...composition,
          width: pxW,
          height: pxH,
          fps: frameRate,
          durationInFrames,
        },
        // ProRes 4444 + yuva444p10le (MOV): the only Remotion output where
        // FFmpeg 6.x round-trips alpha cleanly. Both VP8 and VP9 WebM wrap
        // alpha as an `alpha_mode=1` side-data stream that FFmpeg's default
        // decode path drops - overlays come out fully opaque. ProRes must be
        // paired with `yuva444p10le` (the 10-bit 4:4:4 format with an alpha
        // plane); without the explicit pixel format Remotion defaults to
        // `yuv422p12le`, which has no alpha plane and also produces opaque
        // output. Files are larger but cache is content-addressed and
        // per-overlay small, so growth is bounded.
        codec: "prores",
        proResProfile: "4444",
        pixelFormat: "yuva444p10le",
        imageFormat: "png",
        // Overlays never carry audio; otherwise Remotion embeds a silent PCM
        // track in the MOV which bloats the cache and gets awkwardly mapped
        // by downstream FFmpeg.
        muted: true,
        outputLocation: tmpPath,
        inputProps,
        timeoutInMilliseconds: 30_000,
        cancelSignal,
      });
      await rename(tmpPath, cachedPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
  });

  return { path: cachedPath, durationSec, tempFile: null };
}

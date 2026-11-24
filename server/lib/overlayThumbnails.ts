/**
 * Lazy-generated filmstrip thumbnails for Remotion overlays shown on the
 * timeline. Mirrors server/lib/thumbnails.ts (which serves pre-generated
 * JPEGs for video clips) but the source is Remotion-rendered instead of
 * user-uploaded.
 *
 * Pipeline: render exactly THUMB_COUNT still JPEGs at evenly-spaced frames
 * via Remotion's renderStill, reusing a single Chromium across the stills. We
 * deliberately never render the full overlay duration - a long (e.g. 80s)
 * caption is thousands of frames, and rendering all of them just to sample 10
 * used to exhaust Chromium memory ("Page crashed!") and hang the server. The
 * thumb directory lives under uploads/.remotion-cache/<hash>.thumbs so it
 * shares the existing cache cleanup story.
 *
 * Content-hashed by (component, props, durationInFrames, schemaVersion,
 * THUMB_VERSION) - same scheme as remotionRender.ts, minus pxW/pxH (fixed)
 * and ENCODER_VERSION (thumbs don't care about the export codec). Bump
 * THUMB_VERSION if the rendering output changes.
 */
import { resolve } from "path";
import { createHash, randomBytes } from "crypto";
import { existsSync, readdirSync } from "fs";
import { mkdir, rename, rm } from "fs/promises";
import { getUploadsDir, getApiOrigin, getChromeExecutablePath } from "./config";
import { getRemotionBundle } from "./remotionBundle";
import { withRemotionRender } from "./remotionRenderGate";
import { touchCacheEntry } from "./remotionCachePrune";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";

const THUMB_COUNT = 10;
const THUMB_W = 160;
const THUMB_H = 90;
const THUMB_FPS = 30; // fixed - doesn't need to match project fps, purely for render duration
const THUMB_VERSION = 1;

function cacheDir(): string {
  return resolve(getUploadsDir(), ".remotion-cache");
}

function hashOverlayThumbs(
  componentId: string,
  props: unknown,
  durationInFrames: number,
  schemaVersion: number,
): string {
  const h = createHash("sha256");
  h.update(componentId);
  h.update("|");
  h.update(JSON.stringify(props ?? {}));
  h.update("|");
  h.update(`${durationInFrames}`);
  h.update("|");
  h.update(`sv${schemaVersion}`);
  h.update("|");
  h.update(`tv${THUMB_VERSION}`);
  return h.digest("hex");
}

// In-flight dedupe so 10 concurrent <img> loads for the same overlay spawn
// one Chromium render, not ten.
const inflight = new Map<string, Promise<void>>();

// Negative cache: when a render fails (e.g. Chromium crash), remember it for a
// cooldown so the client's retries don't turn one bad overlay into a render
// storm that starves the server. Keyed by content hash, cleared on success.
const recentFailures = new Map<string, number>();
const FAILURE_COOLDOWN_MS = 30_000;

export interface OverlayThumbsResult {
  dir: string;
  count: number;
}

export async function ensureOverlayThumbs(
  overlayId: string,
): Promise<OverlayThumbsResult | null> {
  const [overlay] = await db
    .select()
    .from(schema.overlays)
    .where(eq(schema.overlays.id, overlayId));
  if (!overlay) return null;
  if (!overlay.component) return null;

  let props: unknown = {};
  try {
    props = typeof overlay.properties === "string"
      ? JSON.parse(overlay.properties)
      : overlay.properties;
  } catch {
    props = {};
  }

  const durationSec = Math.max(1 / THUMB_FPS, overlay.endTime - overlay.startTime);
  const durationInFrames = Math.max(1, Math.round(durationSec * THUMB_FPS));
  const schemaVersion = overlay.schemaVersion ?? 1;
  const hash = hashOverlayThumbs(overlay.component, props, durationInFrames, schemaVersion);

  const thumbsDir = resolve(cacheDir(), `${hash}.thumbs`);
  if (existsSync(thumbsDir)) {
    const files = readdirSync(thumbsDir).filter((f) => f.endsWith(".jpg"));
    if (files.length >= THUMB_COUNT) {
      await touchCacheEntry(thumbsDir);
      return { dir: thumbsDir, count: files.length };
    }
  }

  // Back off if a recent render for this exact overlay failed.
  const failedAt = recentFailures.get(hash);
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_COOLDOWN_MS) {
    return null;
  }

  const existing = inflight.get(hash);
  if (existing) {
    await existing;
    return existsSync(thumbsDir) ? { dir: thumbsDir, count: THUMB_COUNT } : null;
  }

  const task = renderThumbStills(overlay.component, props, durationInFrames, thumbsDir)
    .then(() => { recentFailures.delete(hash); })
    .catch((err) => { recentFailures.set(hash, Date.now()); throw err; })
    .finally(() => inflight.delete(hash));
  inflight.set(hash, task);

  await task;
  return { dir: thumbsDir, count: THUMB_COUNT };
}

async function renderThumbStills(
  componentId: string,
  props: unknown,
  durationInFrames: number,
  thumbsDir: string,
): Promise<void> {
  await mkdir(cacheDir(), { recursive: true });
  const serveUrl = await getRemotionBundle();
  const { selectComposition, renderStill, openBrowser, makeCancelSignal } = await import(
    "@remotion/renderer"
  );

  // Pass the API origin so components with relative asset URLs resolve against
  // the API server (mirrors the export renderer); harmless when absent.
  const apiOrigin = process.env.API_ORIGIN ?? getApiOrigin();
  const inputProps = { component: componentId, props, ...(apiOrigin ? { apiOrigin } : {}) };

  const composition = await selectComposition({
    serveUrl,
    id: "Infographic",
    inputProps,
    timeoutInMilliseconds: 20_000,
    browserExecutable: getChromeExecutablePath() ?? undefined,
  });
  const comp = {
    ...composition,
    width: THUMB_W,
    height: THUMB_H,
    fps: THUMB_FPS,
    durationInFrames,
  };

  // Render into a temp dir, then atomically rename into place so a crash
  // mid-batch never publishes a partial filmstrip.
  const tmpDir = `${thumbsDir}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await mkdir(tmpDir, { recursive: true });

  // Gated against export renders so background thumb requests can't starve the
  // export of Chromium slots (see remotionRenderGate.ts). One slot covers the
  // whole still batch since they share a single browser.
  await withRemotionRender("thumbnail", async () => {
    const RENDER_TIMEOUT_MS = 45_000;
    const { cancelSignal, cancel } = makeCancelSignal();
    const timer = setTimeout(() => {
      console.error(
        `[overlay-thumbs] timed out after ${RENDER_TIMEOUT_MS}ms componentId=${componentId}`,
      );
      cancel();
    }, RENDER_TIMEOUT_MS);

    const browser = await openBrowser("chrome", {
      browserExecutable: getChromeExecutablePath() ?? undefined,
    });
    try {
      // THUMB_COUNT stills at evenly-spaced frames ("(i + 0.5)/N centered",
      // matching the client filmstrip layout) - never the full duration.
      for (let i = 0; i < THUMB_COUNT; i++) {
        const frame = Math.max(0, Math.min(
          durationInFrames - 1,
          Math.round(((i + 0.5) / THUMB_COUNT) * durationInFrames),
        ));
        await renderStill({
          serveUrl,
          composition: comp,
          frame,
          output: resolve(tmpDir, `${String(i + 1).padStart(4, "0")}.jpg`),
          imageFormat: "jpeg",
          jpegQuality: 70,
          inputProps,
          puppeteerInstance: browser,
          timeoutInMilliseconds: 20_000,
          cancelSignal,
        });
      }
    } finally {
      clearTimeout(timer);
      await browser.close({ silent: true }).catch(() => {});
    }
  });

  try {
    await rename(tmpDir, thumbsDir);
  } catch {
    // Lost a publish race (another worker already produced this hash) or the
    // dir exists - drop our temp copy and rely on the existing output.
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export function overlayThumbFilePath(hashDir: string, index: number): string {
  return resolve(hashDir, `${String(index + 1).padStart(4, "0")}.jpg`);
}

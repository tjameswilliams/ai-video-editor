/**
 * Verifies the content-addressed render cache short-circuits on a second
 * render of the same overlay. We measure wall-clock time for a cold render
 * and then a warm render; the warm one must return in well under the cold
 * time (an order of magnitude faster in practice — no Chromium spin-up,
 * no renderMedia invocation, just an fs.existsSync + return).
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { rm, mkdtemp } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { renderOverlayToWebM } from "../lib/remotionRender";
import { setApiPort } from "../lib/config";
import type { OverlaySpec } from "../lib/video";

let scratchDir: string;

beforeAll(async () => {
  scratchDir = await mkdtemp(join(tmpdir(), "remotion-cache-"));
  // renderOverlayToWebM requires an API origin (normally set by server
  // bootstrap). These are local shape renders with no remote assets, so a
  // stand-in port is sufficient to satisfy the guard.
  setApiPort(0);
});

afterAll(async () => {
  await rm(scratchDir, { recursive: true, force: true });
});

function shapeOverlay(): OverlaySpec {
  return {
    type: "shape",
    component: "shape.rect",
    startTime: 0,
    endTime: 1,
    x: 50, y: 50, width: 100, height: 100,
    rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
    properties: {
      fillColor: "#123456",
      strokeColor: "#000000",
      strokeWidth: 0,
      borderRadius: 0,
    },
    enterAnimation: "none", exitAnimation: "none",
    enterDuration: 0, exitDuration: 0,
  };
}

test(
  "second render of identical overlay hits the cache and returns fast",
  async () => {
    const overlay = shapeOverlay();
    const resolution = { width: 320, height: 180 };
    const fps = 30;

    const coldStart = Date.now();
    const cold = await renderOverlayToWebM(overlay, resolution, fps);
    const coldMs = Date.now() - coldStart;
    expect(cold).not.toBeNull();
    if (!cold) return;

    const warmStart = Date.now();
    const warm = await renderOverlayToWebM(overlay, resolution, fps);
    const warmMs = Date.now() - warmStart;
    expect(warm).not.toBeNull();
    if (!warm) return;

    // Same file (content-addressed; they should resolve to the exact same path).
    expect(warm.path).toBe(cold.path);

    // The cache is persistent, so the returned tempFile on the warm path
    // must be null (do-not-delete) — the caller can safely skip cleanup.
    expect(warm.tempFile).toBeNull();

    // Warm must be dramatically faster than cold. We use a conservative
    // cap — the cache hit is just an fs stat; even on slow CI it stays
    // under 200ms while a cold Remotion render is multi-second.
    expect(warmMs).toBeLessThan(Math.max(500, Math.floor(coldMs / 3)));
    console.log(`[remotion-cache] cold=${coldMs}ms warm=${warmMs}ms`);
  },
  180_000,
);

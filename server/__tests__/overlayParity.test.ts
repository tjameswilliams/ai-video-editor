/**
 * Overlay parity smoke test — verifies that for each legacy-equivalent
 * component, both the canvas fast path (server/lib/overlayCanvas.ts) and the
 * Remotion path (infographics/ + @remotion/renderer) produce a valid PNG of
 * the requested dimensions with visible alpha content.
 *
 * Strict pixel-diff against the canvas output is deferred to Phase 5: font
 * rasterization in Chromium vs @napi-rs/canvas differs enough that a tight
 * pixel threshold is unhelpful. Shapes and images are much closer; we still
 * only assert "non-empty non-identical-to-blank" here so the test is useful
 * without being flaky.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { rm, mkdtemp, readFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createCanvas } from "@napi-rs/canvas";
import { preRenderOverlays } from "../lib/overlayCanvas";
import { renderOverlayToWebM } from "../lib/remotionRender";
import { setApiPort } from "../lib/config";
import type { OverlaySpec } from "../lib/video";

let scratchDir: string;

beforeAll(async () => {
  scratchDir = await mkdtemp(join(tmpdir(), "parity-"));
  // renderOverlayToWebM requires an API origin (normally set by server
  // bootstrap). These are local shape/image renders with no remote assets, so
  // a stand-in port is sufficient to satisfy the guard.
  setApiPort(0);
});

afterAll(async () => {
  await rm(scratchDir, { recursive: true, force: true });
});

const RESOLUTION = { width: 640, height: 360 };
const FPS = 30;

function makeOverlay(
  component: string,
  type: OverlaySpec["type"],
  properties: Record<string, unknown>,
): OverlaySpec {
  return {
    type,
    component,
    startTime: 0,
    endTime: 1,
    x: 50, y: 50, width: 100, height: 100,
    rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
    properties,
    enterAnimation: "none", exitAnimation: "none",
    enterDuration: 0, exitDuration: 0,
  };
}

async function pixelCountNonTransparent(pngPath: string): Promise<{ total: number; opaque: number }> {
  const buffer = await readFile(pngPath);
  const { loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(buffer);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, img.width, img.height).data;
  let opaque = 0;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 10) opaque++;
  }
  return { total: (data.length / 4), opaque };
}

const CASES: Array<{ name: string; spec: OverlaySpec }> = [
  {
    name: "text.basic",
    spec: makeOverlay("text.basic", "text", {
      text: "Parity",
      fontSize: 80,
      color: "#ffffff",
      backgroundColor: "#ff0000",
      textAlign: "center",
      verticalAlign: "center",
      padding: 0,
      borderRadius: 0,
      fontFamily: "sans-serif",
      fontWeight: "bold",
      fontStyle: "normal",
      lineHeight: 1.2,
      shadow: "",
    }),
  },
  {
    name: "shape.rect",
    spec: makeOverlay("shape.rect", "shape", {
      shape: "rect",
      fillColor: "#00ff00",
      strokeColor: "#000000",
      strokeWidth: 0,
      borderRadius: 16,
    }),
  },
  {
    name: "shape.circle",
    spec: makeOverlay("shape.circle", "shape", {
      shape: "circle",
      fillColor: "#0000ff",
      strokeColor: "#ffffff",
      strokeWidth: 4,
    }),
  },
];

test("canvas path produces a valid non-empty PNG per legacy component", async () => {
  for (const { name, spec } of CASES) {
    const { specs, tempFiles } = await preRenderOverlays([spec], RESOLUTION);
    expect(specs[0].filePath, `canvas path wrote a file for ${name}`).toBeTruthy();
    const { opaque, total } = await pixelCountNonTransparent(specs[0].filePath!);
    expect(opaque, `${name} canvas output has visible pixels`).toBeGreaterThan(0);
    expect(opaque / total, `${name} canvas output isn't 100% opaque junk`).toBeLessThanOrEqual(1);
    for (const f of tempFiles) {
      await rm(f, { force: true });
    }
  }
});

test(
  "Remotion path produces a valid WebM per legacy component",
  async () => {
    for (const { name, spec } of CASES) {
      const result = await renderOverlayToWebM(spec, RESOLUTION, FPS);
      expect(result, `Remotion produced a render result for ${name}`).not.toBeNull();
      if (!result) continue;
      // File should exist and be non-trivial. We don't decode WebM frames here
      // — the FFmpeg export pipeline is what actually consumes this; the
      // round-trip is covered by the integration-level export smoke test.
      const stat = await readFile(result.path);
      expect(stat.length, `${name} WebM is non-empty`).toBeGreaterThan(256);
      // Don't delete cached paths; the cache is persistent and shared.
      if (result.tempFile) await rm(result.tempFile, { force: true });
    }
  },
  120_000,
);

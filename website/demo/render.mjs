/**
 * Render the hero demo to website/public/demo/hero.mp4 (+ poster jpg).
 * Uses the repo root's Remotion install and its cached Chrome Headless
 * Shell. Run from the repo root:  node website/demo/render.mjs
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
// Remotion and its Chrome are installed by the legacy app.
const repo = join(here, "..", "..", "legacy");
const require = createRequire(join(repo, "package.json"));

const { bundle } = require("@remotion/bundler");
const { renderMedia, renderStill, selectComposition } = require("@remotion/renderer");

const platformDir = process.platform === "darwin" ? (process.arch === "arm64" ? "mac-arm64" : "mac-x64") : "linux64";
const chrome = join(repo, "node_modules", ".remotion", "chrome-headless-shell", platformDir, `chrome-headless-shell-${platformDir}`, "chrome-headless-shell");
const browserExecutable = existsSync(chrome) ? chrome : undefined;

const outDir = join(here, "..", "public", "demo");
mkdirSync(outDir, { recursive: true });

// Pass composition ids as args to render a subset; default renders all.
const only = process.argv.slice(2);
const want = (id) => only.length === 0 || only.includes(id);

console.log("[hero-demo] bundling...");
const serveUrl = await bundle({ entryPoint: join(here, "entry.tsx") });

if (want("HeroDemo")) {
  const composition = await selectComposition({ serveUrl, id: "HeroDemo", browserExecutable });
  console.log(`[hero-demo] rendering HeroDemo (${composition.durationInFrames} frames)...`);
  await renderMedia({
    serveUrl,
    composition,
    codec: "h264",
    crf: 23,
    outputLocation: join(outDir, "hero.mp4"),
    browserExecutable,
  });
  await renderStill({
    serveUrl,
    composition,
    frame: 560, // big-caption beat: the most striking single frame
    output: join(outDir, "hero-poster.jpg"),
    imageFormat: "jpeg",
    jpegQuality: 82,
    browserExecutable,
  });
}

const FEATURES = ["conversation", "captions", "comfy", "codegen", "brand", "models"];
for (const f of FEATURES) {
  const id = `feature-${f}`;
  if (!want(id) && !want(f)) continue;
  const composition = await selectComposition({ serveUrl, id, browserExecutable });
  console.log(`[hero-demo] rendering ${id}...`);
  await renderMedia({
    serveUrl,
    composition,
    codec: "h264",
    crf: 26,
    outputLocation: join(outDir, `${id}.mp4`),
    browserExecutable,
  });
  await renderStill({
    serveUrl,
    composition,
    frame: 170,
    output: join(outDir, `${id}.jpg`),
    imageFormat: "jpeg",
    jpegQuality: 80,
    browserExecutable,
  });
}

console.log("[hero-demo] done ->", outDir);
process.exit(0);

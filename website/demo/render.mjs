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
const repo = join(here, "..", "..");
const require = createRequire(join(repo, "package.json"));

const { bundle } = require("@remotion/bundler");
const { renderMedia, renderStill, selectComposition } = require("@remotion/renderer");

const platformDir = process.platform === "darwin" ? (process.arch === "arm64" ? "mac-arm64" : "mac-x64") : "linux64";
const chrome = join(repo, "node_modules", ".remotion", "chrome-headless-shell", platformDir, `chrome-headless-shell-${platformDir}`, "chrome-headless-shell");
const browserExecutable = existsSync(chrome) ? chrome : undefined;

const outDir = join(here, "..", "public", "demo");
mkdirSync(outDir, { recursive: true });

console.log("[hero-demo] bundling...");
const serveUrl = await bundle({ entryPoint: join(here, "entry.tsx") });

const composition = await selectComposition({ serveUrl, id: "HeroDemo", browserExecutable });
console.log(`[hero-demo] rendering ${composition.durationInFrames} frames at ${composition.width}x${composition.height}...`);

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

console.log("[hero-demo] done ->", outDir);
process.exit(0);

/**
 * Integration test for scaleVideoToFit: generate known-size videos, scale them
 * into a target box, and verify the output dimensions via ffprobe. Covers the
 * two properties the ComfyUI pre-submit downscale relies on: fitting an
 * oversized source into the box with aspect preserved, and never upscaling a
 * source already inside it.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { scaleVideoToFit } from "../video";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "scale-video-to-fit-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const ffprobeStatic = (await import("ffprobe-static")) as unknown as { default: { path: string } } | { path: string };
  ffprobePath = ("default" in ffprobeStatic ? ffprobeStatic.default : ffprobeStatic).path;
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function makeVideo(name: string, width: number, height: number): string {
  const path = join(scratch, name);
  const res = spawnSync(ffmpegPath, [
    "-f", "lavfi", "-i", `testsrc=size=${width}x${height}:rate=12:duration=1`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-y", path,
  ]);
  expect(res.status).toBe(0);
  return path;
}

function probeDimensions(path: string): { width: number; height: number } {
  const probe = spawnSync(ffprobePath, [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height",
    "-of", "csv=p=0",
    path,
  ]);
  const [w, h] = probe.stdout.toString().trim().split(",").map((n) => parseInt(n, 10));
  return { width: w, height: h };
}

test("downscales an oversized landscape video into the box, aspect preserved", async () => {
  const src = makeVideo("big.mp4", 1920, 1080);
  const dest = join(scratch, "big_scaled.mp4");
  const res = await scaleVideoToFit(src, dest, 1280, 720);
  expect(res.success).toBe(true);
  expect(probeDimensions(dest)).toEqual({ width: 1280, height: 720 });
}, 30000);

test("never upscales a video already inside the box", async () => {
  const src = makeVideo("small.mp4", 640, 360);
  const dest = join(scratch, "small_scaled.mp4");
  const res = await scaleVideoToFit(src, dest, 1280, 720);
  expect(res.success).toBe(true);
  expect(probeDimensions(dest)).toEqual({ width: 640, height: 360 });
}, 30000);

test("portrait source into a portrait box keeps orientation and even dimensions", async () => {
  const src = makeVideo("portrait.mp4", 1080, 1920);
  const dest = join(scratch, "portrait_scaled.mp4");
  const res = await scaleVideoToFit(src, dest, 720, 1280);
  expect(res.success).toBe(true);
  expect(probeDimensions(dest)).toEqual({ width: 720, height: 1280 });
}, 30000);

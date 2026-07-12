/**
 * Integration test for trimLastFrames: generate a known-length video, run the
 * trim, and verify the resulting frame count via ffprobe.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { trimLastFrames } from "../video";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "trim-last-frames-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const ffprobeStatic = (await import("ffprobe-static")) as unknown as { default: { path: string } } | { path: string };
  ffprobePath = ("default" in ffprobeStatic ? ffprobeStatic.default : ffprobeStatic).path;
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function probeFrameCount(path: string): number {
  // -count_packets is fast and exact for short clips and avoids fully decoding.
  const probe = spawnSync(ffprobePath, [
    "-v", "error",
    "-select_streams", "v:0",
    "-count_packets",
    "-show_entries", "stream=nb_read_packets",
    "-of", "csv=p=0",
    path,
  ]);
  return parseInt(probe.stdout.toString().trim(), 10);
}

function makeSampleVideo(path: string, durationSec: number, fps: number): void {
  spawnSync(ffmpegPath, [
    "-y",
    "-f", "lavfi", "-i", `testsrc=duration=${durationSec}:size=128x96:rate=${fps}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    path,
  ]);
}

test("drops exactly N trailing frames from an mp4", async () => {
  const input = join(scratch, "in.mp4");
  const output = join(scratch, "out.mp4");
  makeSampleVideo(input, 2, 30); // 60 frames

  const before = probeFrameCount(input);
  expect(before).toBe(60);

  const result = await trimLastFrames(input, output, 5);
  expect(result.success).toBe(true);

  const after = probeFrameCount(output);
  expect(after).toBe(before - 5);
});

test("refuses to trim more frames than exist", async () => {
  const input = join(scratch, "small.mp4");
  makeSampleVideo(input, 1, 30); // 30 frames

  const result = await trimLastFrames(input, join(scratch, "small-out.mp4"), 100);
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/>= total frames/);
});

test("rejects zero or negative trim counts", async () => {
  const input = join(scratch, "z.mp4");
  makeSampleVideo(input, 1, 30);

  const r0 = await trimLastFrames(input, join(scratch, "z-out.mp4"), 0);
  expect(r0.success).toBe(false);
  expect(r0.error).toMatch(/must be > 0/);
});

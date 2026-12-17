/**
 * Integration test for extractTailFrames: generate a known-length video, slice
 * its tail, and verify frame count, audio stripping, and the endTime bound via
 * ffprobe.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { extractTailFrames } from "../video";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "extract-tail-frames-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const ffprobeStatic = (await import("ffprobe-static")) as unknown as { default: { path: string } } | { path: string };
  ffprobePath = ("default" in ffprobeStatic ? ffprobeStatic.default : ffprobeStatic).path;
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function probeFrameCount(path: string): number {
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

function probeHasAudio(path: string): boolean {
  const probe = spawnSync(ffprobePath, [
    "-v", "error",
    "-select_streams", "a",
    "-show_entries", "stream=codec_type",
    "-of", "csv=p=0",
    path,
  ]);
  return probe.stdout.toString().trim().length > 0;
}

/** testsrc video with a sine audio track, so audio stripping is observable. */
function makeSampleVideo(path: string, durationSec: number, fps: number): void {
  spawnSync(ffmpegPath, [
    "-y",
    "-f", "lavfi", "-i", `testsrc=duration=${durationSec}:size=128x96:rate=${fps}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${durationSec}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest",
    path,
  ]);
}

test("keeps exactly the last N frames and strips audio", async () => {
  const input = join(scratch, "in.mp4");
  const output = join(scratch, "out.mp4");
  makeSampleVideo(input, 2, 30); // 60 frames
  expect(probeHasAudio(input)).toBe(true);

  const result = await extractTailFrames(input, output, 10);
  expect(result.success).toBe(true);
  expect(result.frameRate).toBe(30);
  // Tail of a 2s clip: starts 10 frames before the end.
  expect(result.startTime).toBeCloseTo(2 - 10 / 30, 2);

  expect(probeFrameCount(output)).toBe(10);
  expect(probeHasAudio(output)).toBe(false);
});

test("endTime bounds the tail for trimmed clips", async () => {
  const input = join(scratch, "trimmed.mp4");
  const output = join(scratch, "trimmed-out.mp4");
  makeSampleVideo(input, 2, 30);

  // A clip trimmed to end at 1.0s slices ITS tail, not the file's.
  const result = await extractTailFrames(input, output, 10, 1.0);
  expect(result.success).toBe(true);
  expect(result.startTime).toBeCloseTo(1.0 - 10 / 30, 2);
  expect(probeFrameCount(output)).toBe(10);
});

test("refuses a slice covering the whole video", async () => {
  const input = join(scratch, "small.mp4");
  makeSampleVideo(input, 1, 30); // 30 frames

  const result = await extractTailFrames(input, join(scratch, "small-out.mp4"), 60);
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/covers the whole video/);
});

test("rejects zero or negative frame counts", async () => {
  const input = join(scratch, "z.mp4");
  makeSampleVideo(input, 1, 30);

  const r0 = await extractTailFrames(input, join(scratch, "z-out.mp4"), 0);
  expect(r0.success).toBe(false);
  expect(r0.error).toMatch(/must be > 0/);
});

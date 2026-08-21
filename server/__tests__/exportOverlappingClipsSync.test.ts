/**
 * Regression: two clips OVERLAPPING on the same track used to be exported
 * back-to-back (the concat builder ignored the negative gap), pushing every
 * video frame after the overlap late by the overlap amount while the audio
 * mix stayed at true timeline offsets. Result: audio ahead of video after
 * export, and an output longer than the UI timeline.
 *
 * The fix trims the later clip's hidden head (the preview plays the earlier
 * clip through the overlap), so the rendered timeline matches the UI one:
 * A at 0..4 overlapped by B at 2..6 must export as a ~6s file, not ~8s.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;
let clipA: string;
let clipB: string;

function makeClip(path: string, color: string, freq: number, duration: number) {
  spawnSync(ffmpegPath, [
    "-y",
    "-f", "lavfi", "-i", `color=c=${color}:s=320x180:d=${duration}:r=30`,
    "-f", "lavfi", "-i", `sine=frequency=${freq}:duration=${duration}`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
    path,
  ]);
}

function probeDuration(path: string): number {
  const res = spawnSync(ffprobePath, [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    path,
  ], { encoding: "utf-8" });
  return parseFloat(res.stdout.trim());
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "overlap-export-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const { default: ffprobeStatic } = await import("ffprobe-static");
  ffprobePath = (ffprobeStatic as { path: string }).path;

  clipA = join(scratch, "a.mp4");
  clipB = join(scratch, "b.mp4");
  makeClip(clipA, "red", 440, 4);
  makeClip(clipB, "blue", 880, 4);
}, 60000);

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function clipSpec(filePath: string, offset: number, dur: number) {
  return {
    filePath,
    offset,
    trimStart: 0,
    trimEnd: dur,
    duration: dur,
    speed: 1,
    fadeIn: 0,
    fadeOut: 0,
  };
}

function audioSpec(filePath: string, offset: number, dur: number) {
  return {
    filePath,
    offset,
    trimStart: 0,
    trimEnd: dur,
    duration: dur,
    volume: 1,
    speed: 1,
    preservePitch: true,
    fadeIn: 0,
    fadeOut: 0,
  };
}

test(
  "same-track overlapping clips export at UI-timeline length (video stays synced to audio)",
  async () => {
    const { composeTimeline } = await import("../lib/video");
    const outputPath = join(scratch, "overlap-out.mp4");

    const clips = [clipSpec(clipA, 0, 4), clipSpec(clipB, 2, 4)];
    const result = await composeTimeline(
      {
        resolution: { width: 320, height: 180 },
        frameRate: 30,
        duration: 6,
        videoClips: clips,
        audioClips: [audioSpec(clipA, 0, 4), audioSpec(clipB, 2, 4)],
        // Multi-track shape mirrors what exportRoute always builds
        videoTracks: [{ trackOrder: 0, clips }],
      },
      outputPath,
    );

    expect(result.success).toBe(true);
    // Buggy concat produced ~8s (4 + 4 back-to-back); the UI timeline is 6s.
    const dur = probeDuration(outputPath);
    expect(Math.abs(dur - 6)).toBeLessThan(0.35);
  },
  120000
);

test(
  "a clip fully hidden behind the previous one still exports (audio kept, no dangling filter output)",
  async () => {
    const { composeTimeline } = await import("../lib/video");
    const outputPath = join(scratch, "contained-out.mp4");

    // A covers 0..4; B sits entirely inside at 1..3 (its picture never shows)
    const clips = [clipSpec(clipA, 0, 4), { ...clipSpec(clipB, 1, 4), trimEnd: 2, duration: 2 }];
    const result = await composeTimeline(
      {
        resolution: { width: 320, height: 180 },
        frameRate: 30,
        duration: 4,
        videoClips: clips,
        audioClips: [audioSpec(clipA, 0, 4), { ...audioSpec(clipB, 1, 4), trimEnd: 2, duration: 2 }],
        videoTracks: [{ trackOrder: 0, clips }],
      },
      outputPath,
    );

    expect(result.success).toBe(true);
    const dur = probeDuration(outputPath);
    expect(Math.abs(dur - 4)).toBeLessThan(0.35);
  },
  120000
);

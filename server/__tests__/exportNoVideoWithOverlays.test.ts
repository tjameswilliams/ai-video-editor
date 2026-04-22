/**
 * Regression: when a project has overlays + audio but NO video clips,
 * composeTimeline used to silently drop the visual pipeline and produce
 * audio-only output. Now it fabricates a black base canvas so overlays
 * have something to composite onto and the final mp4 contains both
 * a video and an audio stream.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, writeFile, readFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;
let videoFile: string;
let audioFile: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "no-video-export-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const { default: ffprobeStatic } = await import("ffprobe-static");
  ffprobePath = (ffprobeStatic as { path: string }).path;

  videoFile = join(scratch, "sample.mp4");
  audioFile = join(scratch, "audio.m4a");
  spawnSync(ffmpegPath, [
    "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:a", "aac", audioFile,
  ]);
  // Produce a short silent mp4 (not used for clips here; just avoids missing file errors elsewhere)
  await writeFile(videoFile, Buffer.alloc(0));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test(
  "export with only overlays + audio produces a mp4 with BOTH a video stream and an audio stream",
  async () => {
    const { composeTimeline } = await import("../lib/video");
    const outputPath = join(scratch, "out.mp4");

    const result = await composeTimeline(
      {
        resolution: { width: 640, height: 360 },
        frameRate: 30,
        duration: 2,
        videoClips: [],
        audioClips: [
          {
            filePath: audioFile,
            offset: 0,
            trimStart: 0,
            trimEnd: 2,
            duration: 2,
            volume: 1,
            speed: 1,
            preservePitch: true,
            fadeIn: 0,
            fadeOut: 0,
          },
        ],
        overlays: [
          {
            type: "shape",
            component: "shape.rect",
            startTime: 0,
            endTime: 2,
            x: 50, y: 50, width: 100, height: 100,
            rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
            properties: { fillColor: "#00ff00", strokeColor: "#000", strokeWidth: 0, borderRadius: 0 },
            enterAnimation: "none", exitAnimation: "none", enterDuration: 0, exitDuration: 0,
          },
        ],
      } as any,
      outputPath,
    );

    expect(result.success).toBe(true);

    const stat = await readFile(outputPath);
    expect(stat.length).toBeGreaterThan(2048);

    const probe = spawnSync(ffprobePath, [
      "-v", "error",
      "-show_entries", "stream=codec_type",
      "-of", "csv=p=0",
      outputPath,
    ]);
    const streams = probe.stdout.toString().trim().split("\n").map((s) => s.trim()).filter(Boolean);
    expect(streams, `expected both video + audio, got: ${streams.join(",")}`).toContain("video");
    expect(streams).toContain("audio");
  },
  180_000,
);

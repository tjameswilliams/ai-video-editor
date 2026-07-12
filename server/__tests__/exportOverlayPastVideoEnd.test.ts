/**
 * Regression: when a motion graphic / overlay extends past the end of the
 * underlying video (no filler video to extend the timeline), composeTimeline
 * used to truncate the output at the video's last frame because ffmpeg's
 * `overlay` filter follows the duration of the main input. Now the video is
 * composited onto a black base canvas of max(video, overlay) duration, so
 * the overlay plays in full.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

let scratch: string;
let ffmpegPath: string;
let ffprobePath: string;
let videoFile: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "overlay-past-video-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;
  const ffprobeStatic = (await import("ffprobe-static")) as unknown as { default: { path: string } } | { path: string };
  ffprobePath = ("default" in ffprobeStatic ? ffprobeStatic.default : ffprobeStatic).path;

  videoFile = join(scratch, "sample.mp4");
  // Generate a real 2s 30fps test video.
  spawnSync(ffmpegPath, [
    "-y",
    "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=30",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    videoFile,
  ]);
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function probeDurationSec(path: string): number {
  const probe = spawnSync(ffprobePath, [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "format=duration",
    "-of", "csv=p=0",
    path,
  ]);
  return parseFloat(probe.stdout.toString().trim());
}

test(
  "single-track: overlay extending past the video's end is rendered in full",
  async () => {
    const { composeTimeline } = await import("../lib/video");
    const outputPath = join(scratch, "single-track.mp4");

    // 2s video, overlay from 1s to 5s — overlay extends 3s past video end.
    const result = await composeTimeline(
      {
        resolution: { width: 320, height: 240 },
        frameRate: 30,
        duration: 5,
        videoClips: [
          {
            filePath: videoFile,
            offset: 0,
            trimStart: 0,
            trimEnd: 2,
            duration: 2,
            volume: 1,
            speed: 1,
            preservePitch: true,
          },
        ],
        audioClips: [],
        overlays: [
          {
            type: "shape",
            component: "shape.rect",
            startTime: 1,
            endTime: 5,
            x: 50, y: 50, width: 50, height: 50,
            rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
            properties: { fillColor: "#ff00ff", strokeColor: "#000", strokeWidth: 0, borderRadius: 0 },
            enterAnimation: "none", exitAnimation: "none", enterDuration: 0, exitDuration: 0,
          },
        ],
      } as any,
      outputPath,
    );

    expect(result.success).toBe(true);
    const dur = probeDurationSec(outputPath);
    // Output should run to overlay endTime (5s), not video end (2s).
    expect(dur, `expected ~5s output, got ${dur}s`).toBeGreaterThan(4.5);
  },
  180_000,
);

test(
  "multi-track: overlay extending past the longest video track is rendered in full",
  async () => {
    const { composeTimeline } = await import("../lib/video");
    const outputPath = join(scratch, "multi-track.mp4");

    const result = await composeTimeline(
      {
        resolution: { width: 320, height: 240 },
        frameRate: 30,
        duration: 5,
        videoClips: [],
        videoTracks: [
          {
            trackOrder: 0,
            clips: [
              {
                filePath: videoFile,
                offset: 0,
                trimStart: 0,
                trimEnd: 2,
                duration: 2,
                volume: 1,
                speed: 1,
                preservePitch: true,
              },
            ],
          },
        ],
        audioClips: [],
        overlays: [
          {
            type: "shape",
            component: "shape.rect",
            trackOrder: -1,
            startTime: 1,
            endTime: 5,
            x: 50, y: 50, width: 50, height: 50,
            rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
            properties: { fillColor: "#ff00ff", strokeColor: "#000", strokeWidth: 0, borderRadius: 0 },
            enterAnimation: "none", exitAnimation: "none", enterDuration: 0, exitDuration: 0,
          },
        ],
      } as any,
      outputPath,
    );

    expect(result.success).toBe(true);
    const dur = probeDurationSec(outputPath);
    expect(dur, `expected ~5s output, got ${dur}s`).toBeGreaterThan(4.5);
  },
  180_000,
);

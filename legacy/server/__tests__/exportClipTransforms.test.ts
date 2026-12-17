/**
 * Per-clip transform export coverage: flipH/flipV/rotation fix upside-down or
 * mirrored phone imports, and reverse plays the picture backwards while the
 * clip's audio keeps playing forward (the audio chain is built separately and
 * never reversed).
 *
 * Fixtures are tiny lavfi-generated clips with spatially or temporally
 * distinct halves, so each transform can be asserted by sampling pixels or
 * loudness in the exported file.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

let scratch: string;
let ffmpegPath: string;
let twoPhaseClip: string; // red then blue over time; silent then loud audio
let vstackClip: string;   // red top half, blue bottom half
let hstackClip: string;   // red left half, blue right half

function run(args: string[]) {
  const res = spawnSync(ffmpegPath, ["-y", ...args]);
  if (res.status !== 0) {
    throw new Error(`ffmpeg fixture failed: ${res.stderr?.toString().slice(-500)}`);
  }
}

/** Sample one pixel of one decoded frame as [r, g, b]. Crops a 2x2 block
 * (yuv420p chroma subsampling rejects odd crop sizes) and reads its first
 * pixel. */
function framePixel(path: string, t: number, x: number, y: number): [number, number, number] {
  const res = spawnSync(ffmpegPath, [
    "-ss", String(t), "-i", path,
    "-frames:v", "1",
    "-vf", `crop=2:2:${x}:${y}`,
    "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
  ]);
  const buf = res.stdout as Buffer;
  return [buf[0], buf[1], buf[2]];
}

/** Mean loudness (dB) of an audio span; silence lands near -90, a sine near -5. */
function meanVolume(path: string, from: number, dur: number): number {
  const res = spawnSync(ffmpegPath, [
    "-ss", String(from), "-t", String(dur), "-i", path,
    "-af", "volumedetect", "-f", "null", "-",
  ], { encoding: "utf-8" });
  const m = res.stderr.match(/mean_volume:\s*(-?[\d.]+) dB/);
  return m ? parseFloat(m[1]) : -Infinity;
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "clip-transform-export-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;

  twoPhaseClip = join(scratch, "two-phase.mp4");
  run([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:d=1:r=30",
    "-f", "lavfi", "-i", "color=c=blue:s=320x180:d=1:r=30",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-filter_complex",
    "[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]volume=volume=0:enable='lt(t,1)'[a]",
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
    twoPhaseClip,
  ]);

  vstackClip = join(scratch, "vstack.mp4");
  run([
    "-f", "lavfi", "-i", "color=c=red:s=320x90:d=1:r=30",
    "-f", "lavfi", "-i", "color=c=blue:s=320x90:d=1:r=30",
    "-filter_complex", "[0:v][1:v]vstack[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    vstackClip,
  ]);

  hstackClip = join(scratch, "hstack.mp4");
  run([
    "-f", "lavfi", "-i", "color=c=red:s=160x180:d=1:r=30",
    "-f", "lavfi", "-i", "color=c=blue:s=160x180:d=1:r=30",
    "-filter_complex", "[0:v][1:v]hstack[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    hstackClip,
  ]);
}, 60000);

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function clipSpec(filePath: string, dur: number, extra: Record<string, unknown> = {}) {
  return {
    filePath,
    offset: 0,
    trimStart: 0,
    trimEnd: dur,
    duration: dur,
    speed: 1,
    fadeIn: 0,
    fadeOut: 0,
    ...extra,
  };
}

async function exportOne(
  clip: ReturnType<typeof clipSpec>,
  outName: string,
  audio: boolean = false,
) {
  const { composeTimeline } = await import("../lib/video");
  const outputPath = join(scratch, outName);
  const result = await composeTimeline(
    {
      resolution: { width: 320, height: 180 },
      frameRate: 30,
      duration: clip.trimEnd as number,
      videoClips: [clip],
      audioClips: audio
        ? [{
            filePath: clip.filePath as string,
            offset: 0,
            trimStart: 0,
            trimEnd: clip.trimEnd as number,
            duration: clip.duration as number,
            volume: 1,
            speed: 1,
            preservePitch: true,
            fadeIn: 0,
            fadeOut: 0,
          }]
        : [],
      videoTracks: [{ trackOrder: 0, clips: [clip] }],
    },
    outputPath,
  );
  expect(result.success).toBe(true);
  return outputPath;
}

const isRed = ([r, , b]: [number, number, number]) => r > 180 && b < 90;
const isBlue = ([r, , b]: [number, number, number]) => b > 180 && r < 90;

test("reverse plays the picture backwards while the audio stays forward", async () => {
  const out = await exportOne(clipSpec(twoPhaseClip, 2, { reverse: true }), "reverse-out.mp4", true);

  // Source is red then blue; reversed output must start blue and end red.
  expect(isBlue(framePixel(out, 0.2, 160, 90))).toBe(true);
  expect(isRed(framePixel(out, 1.8, 160, 90))).toBe(true);

  // Source audio is silent for the first second, loud for the second. Kept
  // forward, the export stays quiet up front; a reversed mix would be loud.
  expect(meanVolume(out, 0.05, 0.8)).toBeLessThan(-50);
  expect(meanVolume(out, 1.1, 0.8)).toBeGreaterThan(-35);
}, 120000);

test("flipV turns the top half into the bottom half", async () => {
  const out = await exportOne(clipSpec(vstackClip, 1, { flipV: true }), "flipv-out.mp4");
  // Source: red on top, blue on bottom. Flipped: blue on top.
  expect(isBlue(framePixel(out, 0.5, 160, 20))).toBe(true);
  expect(isRed(framePixel(out, 0.5, 160, 160))).toBe(true);
}, 120000);

test("flipH mirrors left and right", async () => {
  const out = await exportOne(clipSpec(hstackClip, 1, { flipH: true }), "fliph-out.mp4");
  // Source: red on the left, blue on the right. Mirrored: blue on the left.
  expect(isBlue(framePixel(out, 0.5, 20, 90))).toBe(true);
  expect(isRed(framePixel(out, 0.5, 300, 90))).toBe(true);
}, 120000);

test("rotation 90 turns the left half into the top half, letterboxed", async () => {
  const out = await exportOne(clipSpec(hstackClip, 1, { rotation: 90 }), "rot90-out.mp4");
  // 90 degrees clockwise sends the left (red) half to the top. The sideways
  // content is contained into 320x180, so it occupies roughly x 110..210.
  expect(isRed(framePixel(out, 0.5, 160, 20))).toBe(true);
  expect(isBlue(framePixel(out, 0.5, 160, 160))).toBe(true);
  // Outside the rotated content the frame is padded black.
  const [r, g, b] = framePixel(out, 0.5, 20, 90);
  expect(r + g + b).toBeLessThan(90);
}, 120000);

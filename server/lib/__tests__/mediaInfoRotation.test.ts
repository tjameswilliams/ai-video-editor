/**
 * Orientation handling for phone footage.
 *
 * iPhone clips are stored sideways with a container rotation (a Display
 * Matrix) telling players how to show them. Two things must hold:
 *
 * 1. getMediaInfo reports DISPLAY dimensions (portrait for a rotated
 *    landscape frame) and the rotation itself, so clip/asset rows and the
 *    fit/cover presets describe what the viewer actually sees.
 * 2. ensureExportFriendlyVideo bakes the rotation into the pixels when it
 *    re-encodes an unfriendly (HEVC) source, and leaves no rotation metadata
 *    behind. Chromium and ffmpeg apply HEVC rotation differently, which is
 *    how a clip could preview upside down and then export the other way
 *    after the user compensated with a 180 degree rotation.
 */
import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { ensureExportFriendlyVideo, getMediaInfo } from "../video";
import { getFfmpegPath } from "../config";

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "media-info-rotation-"));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function run(args: string[]): void {
  const res = spawnSync(getFfmpegPath(), args);
  expect(res.status).toBe(0);
}

/** A 64x32 coded frame (landscape) whose container says "display rotated". */
function makeRotated(name: string, codec: "libx264" | "libx265", rotation: number): string {
  const flat = join(scratch, `flat_${name}`);
  run([
    "-f", "lavfi", "-i", "testsrc=size=64x32:rate=12:duration=1",
    "-c:v", codec, "-pix_fmt", "yuv420p", "-tag:v", codec === "libx265" ? "hvc1" : "avc1",
    "-y", flat,
  ]);
  const path = join(scratch, name);
  // Setting the rotation as an INPUT option with -c copy rewrites only the
  // container metadata, the way a phone records: sideways pixels plus a hint.
  run(["-display_rotation", String(rotation), "-i", flat, "-c", "copy", "-y", path]);
  return path;
}

test("getMediaInfo swaps width/height for a 90 degree container rotation", async () => {
  const info = await getMediaInfo(makeRotated("rot90.mp4", "libx264", 90));
  expect(info.rotation).toBe(90);
  expect({ width: info.width, height: info.height }).toEqual({ width: 32, height: 64 });
}, 30000);

test("getMediaInfo keeps width/height for a 180 degree container rotation", async () => {
  const info = await getMediaInfo(makeRotated("rot180.mp4", "libx264", 180));
  expect(info.rotation).toBe(180);
  expect({ width: info.width, height: info.height }).toEqual({ width: 64, height: 32 });
}, 30000);

test("getMediaInfo reports no rotation for plain files", async () => {
  const flat = join(scratch, "plain.mp4");
  run(["-f", "lavfi", "-i", "testsrc=size=64x32:rate=12:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", flat]);
  const info = await getMediaInfo(flat);
  expect(info.rotation).toBe(0);
  expect({ width: info.width, height: info.height }).toEqual({ width: 64, height: 32 });
}, 30000);

test("ensureExportFriendlyVideo leaves rotated H.264 alone", async () => {
  const path = makeRotated("h264_rot90.mp4", "libx264", 90);
  expect(await ensureExportFriendlyVideo(path)).toBe(false);
  const info = await getMediaInfo(path);
  expect(info.videoCodec).toBe("h264");
  expect(info.rotation).toBe(90);
}, 30000);

test("ensureExportFriendlyVideo bakes a rotated HEVC source into upright H.264 pixels", async () => {
  const path = makeRotated("hevc_rot90.mov", "libx265", 90);
  const before = await getMediaInfo(path);
  expect(before.videoCodec).toBe("hevc");
  expect(before.rotation).toBe(90);

  expect(await ensureExportFriendlyVideo(path)).toBe(true);

  const after = await getMediaInfo(path);
  expect(after.videoCodec).toBe("h264");
  // The coded frame is now the display frame: portrait pixels, no hint left.
  expect(after.rotation).toBe(0);
  expect({ width: after.width, height: after.height }).toEqual({ width: 32, height: 64 });
}, 60000);

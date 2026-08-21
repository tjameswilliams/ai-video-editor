/**
 * Downsample feature: oversized clip source files are re-encoded in place to
 * fit the target resolution (orientation-aware, aspect preserved, never
 * upscaled), and every clip row sharing the file plus any matching asset row
 * gets refreshed metadata. Runs against a throwaway data dir so the real DB
 * and uploads are untouched.
 */

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { spawnSync } from "child_process";

let scratch: string;
let ffmpegPath: string;

// Loaded dynamically AFTER configure() points the data dir at the scratch
// area, so the db singleton and getFilePath resolve inside it.
let db: any;
let schema: any;
let downsampleClips: typeof import("../lib/downsample").downsampleClips;
let exceedsTarget: typeof import("../lib/downsample").exceedsTarget;
let getFilePath: typeof import("../lib/video").getFilePath;

function makeVideo(absPath: string, w: number, h: number) {
  const res = spawnSync(ffmpegPath, [
    "-y", "-f", "lavfi", "-i", `color=c=red:s=${w}x${h}:d=1:r=30`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", absPath,
  ]);
  if (res.status !== 0) throw new Error(`fixture failed: ${res.stderr?.toString().slice(-400)}`);
}

function probeDims(absPath: string): { width: number; height: number } {
  const res = spawnSync(ffmpegPath, ["-i", absPath], { encoding: "utf-8" });
  const m = res.stderr.match(/(\d{2,5})x(\d{2,5})[,\s]/);
  if (!m) throw new Error(`could not probe ${absPath}`);
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

const now = new Date().toISOString();
const clipRow = (id: string, trackId: string, filePath: string, w: number, h: number) => ({
  id, trackId, type: "video", filePath, fileName: filePath,
  duration: 1, trimStart: 0, trimEnd: 1, offset: 0, order: 0,
  width: w, height: h, createdAt: now, updatedAt: now,
});

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "downsample-"));
  const { default: ffmpegStatic } = await import("ffmpeg-static");
  ffmpegPath = ffmpegStatic as unknown as string;

  const { configure } = await import("../lib/config");
  configure({ dataDir: scratch, ffmpegPath });

  const client = await import("../db/client");
  db = client.db;
  schema = client.schema;
  ({ downsampleClips, exceedsTarget } = await import("../lib/downsample"));
  ({ getFilePath } = await import("../lib/video"));

  await db.insert(schema.projects).values({
    id: "p1", name: "test", createdAt: now, updatedAt: now,
  });
  await db.insert(schema.tracks).values({
    id: "t1", projectId: "p1", name: "Video 1", type: "video", createdAt: now, updatedAt: now,
  });
}, 60000);

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test("exceedsTarget is orientation-aware", () => {
  const target = { width: 1920, height: 1080 };
  expect(exceedsTarget({ width: 3840, height: 2160 }, target)).toBe(true);
  expect(exceedsTarget({ width: 2560, height: 1080 }, target)).toBe(true);
  expect(exceedsTarget({ width: 1920, height: 1080 }, target)).toBe(false);
  // Portrait phone clip compares against the swapped box.
  expect(exceedsTarget({ width: 1080, height: 1920 }, target)).toBe(false);
  expect(exceedsTarget({ width: 2160, height: 3840 }, target)).toBe(true);
});

test("re-encodes oversized files in place and refreshes clip + asset rows", async () => {
  // File A: oversized (640x360 vs a 320x180 target), shared by two clip rows
  // (a split). File B: already small enough, must be untouched.
  makeVideo(getFilePath("big.mp4"), 640, 360);
  makeVideo(getFilePath("small.mp4"), 320, 180);
  await db.insert(schema.clips).values([
    clipRow("c1", "t1", "big.mp4", 640, 360),
    clipRow("c2", "t1", "big.mp4", 640, 360),
    clipRow("c3", "t1", "small.mp4", 320, 180),
  ]);
  await db.insert(schema.assets).values({
    id: "a1", projectId: "p1", type: "video", filePath: "big.mp4", fileName: "big.mp4",
    generationTool: "generate_video", width: 640, height: 360, createdAt: now, updatedAt: now,
  });

  const rows = await db.select().from(schema.clips);
  const out = await downsampleClips(rows, { width: 320, height: 180 });
  expect(out.success).toBe(true);
  expect(out.result).toEqual({ files: 1, clips: 2, skipped: 1 });

  // The file itself shrank in place.
  expect(probeDims(getFilePath("big.mp4"))).toEqual({ width: 320, height: 180 });
  expect(probeDims(getFilePath("small.mp4"))).toEqual({ width: 320, height: 180 });

  const after = await db.select().from(schema.clips);
  const byId = Object.fromEntries(after.map((c: any) => [c.id, c]));
  expect([byId.c1.width, byId.c1.height]).toEqual([320, 180]);
  expect([byId.c2.width, byId.c2.height]).toEqual([320, 180]);
  // Both sharers were cache-bust bumped; the small clip was left alone.
  expect(byId.c1.updatedAt).not.toBe(now);
  expect(byId.c2.updatedAt).not.toBe(now);
  expect(byId.c3.updatedAt).toBe(now);

  const [asset] = await db.select().from(schema.assets);
  expect([asset.width, asset.height]).toEqual([320, 180]);
  expect(asset.fileSize).toBeGreaterThan(0);
}, 120000);

test("portrait sources keep their orientation (target box swaps)", async () => {
  makeVideo(getFilePath("portrait.mp4"), 360, 640);
  await db.insert(schema.clips).values([clipRow("c4", "t1", "portrait.mp4", 360, 640)]);
  const rows = await db.select().from(schema.clips).then(
    (all: any[]) => all.filter((c) => c.id === "c4"),
  );
  const out = await downsampleClips(rows, { width: 320, height: 180 });
  expect(out.success).toBe(true);
  expect(out.result?.files).toBe(1);
  expect(probeDims(getFilePath("portrait.mp4"))).toEqual({ width: 180, height: 320 });
}, 120000);

test("no-op when everything already fits", async () => {
  const rows = await db.select().from(schema.clips).then(
    (all: any[]) => all.filter((c: any) => c.id === "c3"),
  );
  const out = await downsampleClips(rows, { width: 320, height: 180 });
  expect(out.success).toBe(true);
  expect(out.result).toEqual({ files: 0, clips: 0, skipped: 1 });
});

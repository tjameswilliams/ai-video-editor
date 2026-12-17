/**
 * pruneRemotionCache: evicts least-recently-used entries down to the cap,
 * never touches entries inside the grace window, and sweeps stale temp files.
 */
import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, utimes, readdir } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pruneRemotionCache, touchCacheEntry } from "../remotionCachePrune";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 13);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "remotion-cache-prune-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function entry(name: string, bytes: number, ageHours: number): Promise<void> {
  const path = join(dir, name);
  if (name.endsWith(".thumbs")) {
    await mkdir(path);
    await writeFile(join(path, "0.jpg"), Buffer.alloc(bytes));
  } else {
    await writeFile(path, Buffer.alloc(bytes));
  }
  const at = new Date(NOW - ageHours * HOUR);
  await utimes(path, at, at);
}

const prune = (maxBytes: number) => pruneRemotionCache({ dir, maxBytes, graceMs: 24 * HOUR, now: NOW });

test("evicts oldest entries first until under the cap", async () => {
  await entry("a.mov", 400, 300);
  await entry("b.thumbs", 400, 200);
  await entry("c.mov", 400, 100);

  const result = await prune(500);

  expect((await readdir(dir)).sort()).toEqual(["c.mov"]);
  expect(result).toEqual({ totalBytes: 400, freedBytes: 800, removed: 2 });
});

test("keeps entries used inside the grace window even when over the cap", async () => {
  await entry("old.mov", 400, 48);
  await entry("fresh.mov", 400, 1);

  await prune(100);

  expect(await readdir(dir)).toEqual(["fresh.mov"]);
});

test("a touched entry counts as recently used", async () => {
  await entry("hit.mov", 400, 300);
  await entry("cold.mov", 400, 200);
  await touchCacheEntry(join(dir, "hit.mov"));

  await pruneRemotionCache({ dir, maxBytes: 500, graceMs: 24 * HOUR });

  expect(await readdir(dir)).toEqual(["hit.mov"]);
});

test("sweeps stale temp files and leaves everything else when under the cap", async () => {
  await entry("a.mov", 100, 300);
  await entry("a.123.abcdef.tmp.mov", 100, 300);
  await entry("b.thumbs.123.abcdef.tmp", 100, 300);
  await entry("c.999.abcdef.tmp.mov", 100, 1);

  await prune(10_000);

  expect((await readdir(dir)).sort()).toEqual(["a.mov", "c.999.abcdef.tmp.mov"]);
});

test("a cap of 0 disables size eviction", async () => {
  await entry("a.mov", 400, 300);

  await prune(0);

  expect(await readdir(dir)).toEqual(["a.mov"]);
});

test("missing cache dir is a no-op", async () => {
  const result = await pruneRemotionCache({ dir: join(dir, "nope"), maxBytes: 1 });
  expect(result).toEqual({ totalBytes: 0, freedBytes: 0, removed: 0 });
});

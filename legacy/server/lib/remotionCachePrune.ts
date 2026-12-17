/**
 * Size cap for uploads/.remotion-cache.
 *
 * The overlay render cache is content-addressed and only ever grows: every
 * edit to an overlay's props, size or duration writes a new ProRes 4444 MOV
 * and nothing removes the old one. Left alone it reaches hundreds of GB.
 *
 * pruneRemotionCache deletes least-recently-used entries until the cache is
 * back under the cap. "Used" is the entry's mtime: writers set it on create
 * and cache hits refresh it through touchCacheEntry. Entries used within
 * GRACE_MS are never evicted, so an export that is still feeding cached MOVs
 * to FFmpeg can't have them pulled out from under it. Everything here is
 * regenerable, so a wrong eviction only costs a re-render.
 */

import { resolve } from "path";
import { readdir, lstat, rm, utimes } from "fs/promises";
import { getUploadsDir } from "./config";

const DEFAULT_MAX_GB = 20;
const GRACE_MS = 24 * 60 * 60 * 1000;

export interface PruneResult {
  totalBytes: number;
  freedBytes: number;
  removed: number;
}

function defaultCacheDir(): string {
  return resolve(getUploadsDir(), ".remotion-cache");
}

/** Cap in bytes. AVE_REMOTION_CACHE_MAX_GB overrides the default; 0 disables pruning. */
export function remotionCacheMaxBytes(): number {
  const raw = process.env.AVE_REMOTION_CACHE_MAX_GB;
  const gb = raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : DEFAULT_MAX_GB;
  return Math.max(0, gb) * 1024 ** 3;
}

/** Mark a cache entry as just used so LRU pruning keeps it. Best effort. */
export async function touchCacheEntry(path: string): Promise<void> {
  const now = new Date();
  await utimes(path, now, now).catch(() => {});
}

async function entrySize(path: string): Promise<{ bytes: number; mtimeMs: number }> {
  const st = await lstat(path);
  if (!st.isDirectory()) return { bytes: st.size, mtimeMs: st.mtimeMs };
  let bytes = 0;
  for (const name of await readdir(path)) {
    bytes += (await entrySize(resolve(path, name)).catch(() => ({ bytes: 0 }))).bytes;
  }
  return { bytes, mtimeMs: st.mtimeMs };
}

export async function pruneRemotionCache(opts: {
  dir?: string;
  maxBytes?: number;
  graceMs?: number;
  now?: number;
} = {}): Promise<PruneResult> {
  const dir = opts.dir ?? defaultCacheDir();
  const maxBytes = opts.maxBytes ?? remotionCacheMaxBytes();
  const graceMs = opts.graceMs ?? GRACE_MS;
  const now = opts.now ?? Date.now();

  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { totalBytes: 0, freedBytes: 0, removed: 0 };
  }

  const entries: { path: string; bytes: number; mtimeMs: number; tmp: boolean }[] = [];
  for (const name of names) {
    const path = resolve(dir, name);
    try {
      // Leftovers from a render that crashed before its rename.
      const tmp = /\.tmp(\.mov)?$/.test(name);
      entries.push({ path, tmp, ...(await entrySize(path)) });
    } catch {
      // Removed by a concurrent render or prune - nothing to account for.
    }
  }

  let totalBytes = entries.reduce((sum, e) => sum + e.bytes, 0);
  let freedBytes = 0;
  let removed = 0;
  const evict = async (e: (typeof entries)[number]) => {
    try {
      await rm(e.path, { recursive: true, force: true });
      totalBytes -= e.bytes;
      freedBytes += e.bytes;
      removed++;
    } catch {
      // Leave it for the next pass.
    }
  };

  const evictable = entries.filter((e) => now - e.mtimeMs > graceMs);
  for (const e of evictable.filter((e) => e.tmp)) await evict(e);

  // A cap of 0 means "no cap", not "delete everything".
  if (maxBytes > 0) {
    const lru = evictable.filter((e) => !e.tmp).sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of lru) {
      if (totalBytes <= maxBytes) break;
      await evict(e);
    }
  }

  return { totalBytes, freedBytes, removed };
}

let running: Promise<void> | null = null;

/** Fire-and-forget prune; calls made while one is running share that run. */
export function scheduleRemotionCachePrune(): void {
  if (running) return;
  running = pruneRemotionCache()
    .then((r) => {
      if (r.removed > 0) {
        console.log(
          `[remotion-cache] pruned ${r.removed} entries, freed ${(r.freedBytes / 1024 ** 3).toFixed(1)} GB, ${(r.totalBytes / 1024 ** 3).toFixed(1)} GB remain`,
        );
      }
    })
    .catch((err) => console.error("[remotion-cache] prune failed:", err))
    .finally(() => {
      running = null;
    });
}

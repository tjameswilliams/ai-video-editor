/**
 * Shared gate that coordinates concurrent Chromium-based renders across the
 * export pipeline (server/lib/overlayRouter.ts) and the timeline filmstrip
 * pipeline (server/lib/overlayThumbnails.ts).
 *
 * Why this exists: each `renderMedia()` call spawns its own Chromium. On a
 * 16-core host the export used to launch `cpus-1` = 15 browsers in parallel,
 * and the timeline would race it with thumbnail renders, so Chromium could
 * not even get a process slot ("Timed out after 20000ms while setting up the
 * headless browser"). Renders that *did* start ran at roughly 1/10th normal
 * speed, so 900-frame overlays blew through the per-render wall-clock budget
 * and fell back to static PNGs - the user-visible "infographics didn't
 * render" symptom.
 *
 * Behavior:
 *   - A single semaphore bounds the total number of live Chromium renders.
 *     Export overlays and timeline thumbnails share it.
 *   - Export renders have priority: while an export is active, thumbnail
 *     renders wait in the same queue but export renders always take the next
 *     free slot first, so live export progress isn't blocked by background
 *     thumb jobs.
 *   - The cap can be overridden via REMOTION_RENDER_CONCURRENCY. Default is
 *     `min(4, cpus-1)` - empirically 4 Chromiums on a 16-core host keeps each
 *     render near dedicated-CPU throughput; more just thrashes.
 */
import os from "os";

type Priority = "export" | "thumbnail";

function computeDefaultCap(): number {
  const envRaw = process.env.REMOTION_RENDER_CONCURRENCY;
  if (envRaw) {
    const n = Number(envRaw);
    if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  }
  const cpus = os.cpus().length || 2;
  return Math.max(1, Math.min(4, cpus - 1));
}

const CAP = computeDefaultCap();
console.log(`[remotion-gate] concurrency cap=${CAP} (cpus=${os.cpus().length})`);

let active = 0;
// Two FIFO queues so export work preempts thumbnail work at slot-release time.
const exportWaiters: Array<() => void> = [];
const thumbWaiters: Array<() => void> = [];

function nextWaiter(): (() => void) | undefined {
  return exportWaiters.shift() ?? thumbWaiters.shift();
}

function release(): void {
  active = Math.max(0, active - 1);
  const next = nextWaiter();
  if (next) {
    active += 1;
    next();
  }
}

export async function withRemotionRender<T>(
  priority: Priority,
  fn: () => Promise<T>,
): Promise<T> {
  if (active < CAP) {
    active += 1;
  } else {
    await new Promise<void>((resolve) => {
      (priority === "export" ? exportWaiters : thumbWaiters).push(resolve);
    });
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

export function getRemotionGateStats(): {
  cap: number;
  active: number;
  exportWaiting: number;
  thumbWaiting: number;
} {
  return {
    cap: CAP,
    active,
    exportWaiting: exportWaiters.length,
    thumbWaiting: thumbWaiters.length,
  };
}

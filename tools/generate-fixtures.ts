/**
 * Writes reference values computed by the original TypeScript app, so the Rust
 * port is checked against real behavior.
 *
 * Run from a copy of ai-video-editor: bun run generate-fixtures.ts <output.json>
 */
import { writeFileSync } from "fs";
const root = process.cwd();
const zoom = await import(`${root}/infographics/zoom.ts`);
const win = await import(`${root}/infographics/effectWindows.ts`);
const video = await import(`${root}/server/lib/video.ts`);

// Small seeded generator (mulberry32), so reruns give identical fixtures.
let s = 20261215;
const rnd = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const r = (a: number, b: number) => Math.round((a + rnd() * (b - a)) * 1000) / 1000;
const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)];
const EASINGS = ["linear", "easeIn", "easeOut", "easeInOut"];

const speed = Array.from({ length: 400 }, () => {
  const raw = r(0.2, 30), sp = pick([1, 0.25, 0.5, 2, 4, r(0.1, 20)]);
  const ri = pick([0, r(0, 3), r(0, 20)]), ro = pick([0, r(0, 3), r(0, 20)]);
  const eff = video.computeEffectiveDuration(raw, sp, ri, ro);
  const samples = [0, 0.1, 0.33, 0.5, 0.77, 0.95, 1].map((k) => {
    const source = raw * k, output = eff * k;
    return { source, toOutput: zoom.sourceToOutputTime(source, raw, sp, ri, ro), output, toSource: zoom.outputToSourceTime(output, raw, sp, ri, ro) };
  });
  return { raw, speed: sp, rampIn: ri, rampOut: ro, effective: eff, samples };
});

const zooms = Array.from({ length: 200 }, () => {
  const trimStart = r(0, 5), trimEnd = trimStart + r(2, 12);
  const timing = { trimStart, trimEnd, speed: pick([1, 0.5, 2, 3]), speedRampIn: pick([0, 0.5, 1]), speedRampOut: pick([0, 0.5, 1]), reverse: rnd() < 0.3, flipH: rnd() < 0.3, flipV: rnd() < 0.3, rotation: pick([0, 90, 180, 270]) };
  const dur = video.computeEffectiveDuration(trimEnd - trimStart, timing.speed, timing.speedRampIn, timing.speedRampOut);
  const startTime = r(0, dur * 0.4), endTime = startTime + r(0.2, dur * 0.6);
  const tracked = rnd() < 0.6;
  let cx = r(20, 80), cy = r(20, 80);
  const points = tracked ? Array.from({ length: 60 }, (_, i) => { cx += r(-2, 2); cy += r(-2, 2); return [trimStart - 0.5 + (i / 59) * (trimEnd - trimStart + 1), cx, cy, r(5, 25), r(5, 25)]; }) : null;
  const row = { startTime, endTime, transitionIn: r(0, 2), transitionOut: r(0, 2), targetX: r(0, 100), targetY: r(0, 100), scale: r(1, 4), easing: pick(EASINGS), trackPath: points ? JSON.stringify({ v: 1, points }) : null, trackFill: tracked && rnd() < 0.5 ? r(20, 70) : null, trackSmoothing: tracked ? pick([null, 0, 0.1, 0.4]) : null };
  const regions = zoom.zoomRowsToRegions([row], timing);
  const samples = Array.from({ length: 12 }, (_, i) => { const t = (dur * i) / 11; const z = zoom.evaluateZoomAt(regions, t); return { t, scale: z.scale, x: z.centerXPct, y: z.centerYPct }; });
  return { timing, row: { ...row, trackPath: undefined, points }, samples };
});

const windows = Array.from({ length: 150 }, () => {
  const ws = Array.from({ length: Math.floor(rnd() * 4) }, () => { const a = r(0, 8); return { effect: pick(["glitch", "vhs"]), startTime: a, endTime: a + r(0, 4), transitionIn: pick([null, 0, r(0, 3)]), transitionOut: pick([null, 0, r(0, 3)]), easing: pick(EASINGS) }; });
  return { windows: ws, samples: Array.from({ length: 13 }, (_, i) => ({ t: i, strength: win.evaluateEffectEnvelope(ws, "glitch", i) })) };
});

// Clips placed back to back, some joined by transitions, then: where does the
// old exporter put an item authored at time t, and how long is the result?
const transitions = Array.from({ length: 150 }, () => {
  const n = 2 + Math.floor(rnd() * 6);
  const durations = Array.from({ length: n }, () => r(3, 8));
  const offsets: number[] = []; let pos = 0; for (const d of durations) { offsets.push(pos); pos += d; }
  const trans = durations.slice(1).flatMap((_, i) => rnd() < 0.6 ? [{ clipAIndex: i, clipBIndex: i + 1, type: "crossfade", duration: r(0.2, 1.2) }] : []);
  const opts = { videoTransitions: trans, videoClipOffsets: offsets, videoEffectiveDurs: durations };
  const items = Array.from({ length: 8 }, () => { const at = r(0, pos); return { at, rendered: video.computeRenderedTimelineOffset(at, opts) }; });
  return { durations, transitions: trans.map((t) => ({ after: t.clipAIndex, duration: t.duration })), clipStarts: offsets.map((o) => video.computeRenderedTimelineOffset(o, opts)), items, total: pos - trans.reduce((a, t) => a + t.duration, 0) };
});

writeFileSync(process.argv[2], JSON.stringify({ speed, zooms, windows, transitions }));
console.log("fixtures", speed.length, zooms.length, windows.length, transitions.length);
process.exit(0);

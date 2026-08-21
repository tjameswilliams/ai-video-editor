export interface ResolutionPreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const RESOLUTION_PRESETS: ResolutionPreset[] = [
  { id: "1920x1080", label: "1920×1080 · FHD landscape", width: 1920, height: 1080 },
  { id: "3840x2160", label: "3840×2160 · 4K UHD", width: 3840, height: 2160 },
  { id: "1280x720", label: "1280×720 · HD", width: 1280, height: 720 },
  { id: "1080x1920", label: "1080×1920 · vertical / shorts", width: 1080, height: 1920 },
  { id: "1080x1080", label: "1080×1080 · square", width: 1080, height: 1080 },
  { id: "1080x1350", label: "1080×1350 · IG portrait 4:5", width: 1080, height: 1350 },
];

export const FPS_PRESETS = [24, 25, 30, 50, 60] as const;

export const DEFAULT_RESOLUTION = "1920x1080";
export const DEFAULT_FRAME_RATE = 30;

const RES_RE = /^(\d+)x(\d+)$/;

export function parseResolution(value: string | null | undefined): { width: number; height: number } {
  const m = (value ?? "").match(RES_RE);
  if (!m) return { width: 1920, height: 1080 };
  return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

export function isValidResolution(value: string): boolean {
  const m = value.match(RES_RE);
  if (!m) return false;
  const w = parseInt(m[1], 10);
  const h = parseInt(m[2], 10);
  return w >= 16 && h >= 16 && w <= 7680 && h <= 4320;
}

/**
 * The box a video should fit within for a given target, orientation-aware:
 * a portrait source fits the target's dimensions swapped, so a 1080x1920
 * phone clip aimed at 1920x1080 compares against 1080x1920 rather than being
 * treated as oversized. Mirrors downscaleBoxFor in server/lib.
 */
export function fitBoxFor(
  video: { width: number; height: number },
  target: { width: number; height: number },
): { width: number; height: number } {
  const lo = Math.min(target.width, target.height);
  const hi = Math.max(target.width, target.height);
  return video.width >= video.height ? { width: hi, height: lo } : { width: lo, height: hi };
}

/** True when the video doesn't fit its orientation-aware target box. */
export function exceedsResolution(
  video: { width: number; height: number },
  target: { width: number; height: number },
): boolean {
  const box = fitBoxFor(video, target);
  return video.width > box.width || video.height > box.height;
}

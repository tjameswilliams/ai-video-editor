/**
 * Shared time math used by both preview (@remotion/player) and export
 * (@remotion/renderer). Keeping this in one place prevents drift between
 * the two sides.
 */

export interface OverlayTiming {
  startTime: number;
  endTime: number;
  enterDuration?: number;
  exitDuration?: number;
}

export function overlayDurationFrames(overlay: OverlayTiming, fps: number): number {
  const secs = Math.max(0, overlay.endTime - overlay.startTime);
  return Math.max(1, Math.round(secs * fps));
}

export function secondsToFrames(seconds: number, fps: number): number {
  return Math.max(0, Math.round(seconds * fps));
}

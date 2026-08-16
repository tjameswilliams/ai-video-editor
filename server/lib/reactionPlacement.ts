/**
 * Pure planner that turns a captured reaction session (see client
 * lib/reactionSession.ts) into concrete clip specs for two timeline tracks:
 *
 *   Reaction track (foreground): the webcam take, sliced into
 *     - commentary clips (full-frame) for the gaps between sources, and
 *     - PiP clips (corner) for the spans where a source was on screen.
 *       These are flagged `locked` so segment-aware silence removal (Phase 3)
 *       never cuts inside them and desyncs the source.
 *
 *   Source track (behind): one clip per *play span* of each source, trimmed to
 *     what was actually played and placed at its record-relative offset, so it
 *     lines up under the reaction PiP. A pause splits a source into multiple
 *     play spans; the frozen gap between them is left empty (blank behind the
 *     PiP) - a freeze-frame fill is a later refinement.
 *
 * Keeping this pure (no DB / fs) makes the offset/trim math unit-testable; the
 * route resolves media info and inserts the rows.
 */

import type { ReactionSession, ReactionLayout } from "./reactionTypes";

/** Media facts needed to materialize a clip row, resolved from the DB by the route. */
export interface MediaInfo {
  filePath: string;
  fileName: string;
  duration: number;
  width?: number | null;
  height?: number | null;
  frameRate?: number | null;
  codec?: string | null;
  thumbnailsPath?: string | null;
  // Audio metadata - REQUIRED for the export to include the clip's sound: the
  // export gates audio on `clip.sampleRate` being set (see exportRoute.ts).
  sampleRate?: number | null;
  channels?: number | null;
  audioCodec?: string | null;
}

export interface ClipSpec {
  kind: "commentary" | "pip" | "source";
  filePath: string;
  fileName: string;
  duration: number;        // full source-file duration
  trimStart: number;
  trimEnd: number;
  offset: number;          // timeline position (seconds)
  order: number;
  width?: number | null;
  height?: number | null;
  frameRate?: number | null;
  codec?: string | null;
  thumbnailsPath?: string | null;
  sampleRate?: number | null;
  channels?: number | null;
  audioCodec?: string | null;
  canvasX?: number;
  canvasY?: number;
  canvasWidth?: number;
  canvasHeight?: number;
  locked?: number;         // 1 = protected span (source-playing reaction clip)
}

/** Default corner PiP for the webcam over a source (editable afterward). */
export const DEFAULT_PIP = { canvasX: 80, canvasY: 82, canvasWidth: 30, canvasHeight: 30 };

const EPS = 0.04; // ignore sub-frame slivers

/**
 * Canvas transform that scales a source to COVER the output frame (centered,
 * overflow cropped) rather than letterbox it - so a landscape clip fills a
 * vertical frame. Mirrors "Crop to fill" in TrackContextMenu, which both the
 * preview and the ffmpeg export honor. Returns null (→ full-frame default) when
 * dimensions are unknown or already match the frame.
 */
export function coverCanvas(
  srcW?: number | null, srcH?: number | null,
  frame?: { width: number; height: number },
): { canvasX: number; canvasY: number; canvasWidth: number; canvasHeight: number } | null {
  if (!srcW || !srcH || !frame?.width || !frame?.height) return null;
  const frameAspect = frame.width / frame.height;
  const videoAspect = srcW / srcH;
  let canvasWidth = 100, canvasHeight = 100;
  if (videoAspect > frameAspect) {
    canvasWidth = (videoAspect / frameAspect) * 100;  // wider → fill height, crop sides
  } else if (videoAspect < frameAspect) {
    canvasHeight = (frameAspect / videoAspect) * 100;  // taller → fill width, crop top/bottom
  } else {
    return null; // aspect already matches
  }
  return {
    canvasX: 50, canvasY: 50,
    canvasWidth: Math.round(canvasWidth * 100) / 100,
    canvasHeight: Math.round(canvasHeight * 100) / 100,
  };
}

export type { ReactionLayout };

type Canvas = { canvasX: number; canvasY: number; canvasWidth: number; canvasHeight: number };

/**
 * Canvas transforms for the source clip and the webcam under a given layout,
 * during a source span:
 *  - overlay-fill: source cover-crops to fill the frame; you sit in a corner PiP.
 *  - split-screen-top: the whole source (uncropped) spans the top at the height
 *    its aspect needs; you fill the remaining bottom region. Best for screencaps
 *    where cropping the screen is unacceptable.
 * `source` is null → the source keeps the full-frame default (letterboxed fit).
 */
export function layoutTransforms(
  layout: ReactionLayout,
  frame?: { width: number; height: number },
  srcW?: number | null,
  srcH?: number | null,
): { source: Canvas | null; you: Canvas } {
  if (layout === "split-screen-top") {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    // Source across the top, full width, at the height its aspect needs so
    // nothing is cropped. Clamp so neither region collapses on odd aspects.
    let srcHpct = 45;
    if (srcW && srcH && frame?.width && frame?.height) {
      const naturalPct = ((frame.width * (srcH / srcW)) / frame.height) * 100;
      srcHpct = Math.max(20, Math.min(65, naturalPct));
    }
    const youH = 100 - srcHpct;
    return {
      source: { canvasX: 50, canvasY: r2(srcHpct / 2), canvasWidth: 100, canvasHeight: r2(srcHpct) },
      you: { canvasX: 50, canvasY: r2(srcHpct + youH / 2), canvasWidth: 100, canvasHeight: r2(youH) },
    };
  }
  // overlay-fill (default): fill + corner PiP.
  return { source: coverCanvas(srcW, srcH, frame), you: { ...DEFAULT_PIP } };
}

export interface ReactionPlan {
  reactionClips: ClipSpec[];
  sourceClips: ClipSpec[];
}

/**
 * @param session   captured segments (record-relative times)
 * @param take      the webcam recording's media info
 * @param sources   sourceClipId → media info for each reacted-to clip
 * @param anchor    timeline offset to place the whole session at
 */
export function planReactionClips(
  session: ReactionSession,
  take: MediaInfo,
  sources: Map<string, MediaInfo>,
  anchor = 0,
  layout: ReactionLayout = "overlay-fill",
  frame?: { width: number; height: number },
): ReactionPlan {
  const duration = session.recordedDuration;
  const segments = [...session.segments]
    .filter((s) => s.recEnd - s.recStart > EPS)
    .sort((a, b) => a.recStart - b.recStart);

  const reactionClips: ClipSpec[] = [];
  const sourceClips: ClipSpec[] = [];
  let order = 0;

  const commentary = (recStart: number, recEnd: number) => {
    if (recEnd - recStart <= EPS) return;
    reactionClips.push({
      kind: "commentary",
      filePath: take.filePath,
      fileName: take.fileName,
      duration: take.duration,
      trimStart: recStart,
      trimEnd: recEnd,
      offset: anchor + recStart,
      order: order++,
      width: take.width, height: take.height, frameRate: take.frameRate,
      codec: take.codec, thumbnailsPath: take.thumbnailsPath,
      sampleRate: take.sampleRate, channels: take.channels, audioCodec: take.audioCodec,
      // full-frame (defaults) - leave canvas unset
    });
  };

  let cursor = 0;
  for (const seg of segments) {
    // Commentary gap before this source.
    commentary(cursor, seg.recStart);

    const src = sources.get(seg.sourceClipId);
    // Canvas for this segment's source + webcam, per the chosen layout.
    const { source: srcCanvas, you: youCanvas } = layoutTransforms(layout, frame, src?.width, src?.height);

    // Reaction "you" clip covering the whole source span (incl. any holds).
    // Corner PiP in overlay-fill, bottom region in split.
    reactionClips.push({
      kind: "pip",
      filePath: take.filePath,
      fileName: take.fileName,
      duration: take.duration,
      trimStart: seg.recStart,
      trimEnd: seg.recEnd,
      offset: anchor + seg.recStart,
      order: order++,
      width: take.width, height: take.height, frameRate: take.frameRate,
      codec: take.codec, thumbnailsPath: take.thumbnailsPath,
      sampleRate: take.sampleRate, channels: take.channels, audioCodec: take.audioCodec,
      canvasX: youCanvas.canvasX, canvasY: youCanvas.canvasY,
      canvasWidth: youCanvas.canvasWidth, canvasHeight: youCanvas.canvasHeight,
      locked: 1,
    });

    // Source play spans: split the segment by its holds so the source lines up
    // under the reaction and never advances during a frozen pause.
    if (src) {
      const holds = [...seg.holds].sort((a, b) => a.recStart - b.recStart);
      let recCur = seg.recStart;      // record time of the current play span's start
      let srcCur = seg.sourceTrimStart; // source-file time at recCur
      const emitSpan = (recFrom: number, recTo: number, srcFrom: number) => {
        const dur = recTo - recFrom;
        if (dur <= EPS) return;
        sourceClips.push({
          kind: "source",
          filePath: src.filePath,
          fileName: src.fileName,
          duration: src.duration,
          trimStart: srcFrom,
          trimEnd: srcFrom + dur,
          offset: anchor + recFrom,
          order: sourceClips.length,
          width: src.width, height: src.height, frameRate: src.frameRate,
          codec: src.codec, thumbnailsPath: src.thumbnailsPath,
          sampleRate: src.sampleRate, channels: src.channels, audioCodec: src.audioCodec,
          ...(srcCanvas ?? {}), // layout canvas (fill-crop, split top region, or full-frame)
        });
      };
      for (const h of holds) {
        emitSpan(recCur, h.recStart, srcCur);
        srcCur += Math.max(0, h.recStart - recCur); // source advanced up to the pause
        recCur = h.recEnd;                            // resume after the frozen gap
      }
      emitSpan(recCur, seg.recEnd, srcCur);
    }

    cursor = seg.recEnd;
  }
  // Trailing commentary after the last source.
  commentary(cursor, duration);

  return { reactionClips, sourceClips };
}

import type { ReactionSession, ReactionSegment, ReactionHold } from "../types";

/**
 * Raw transport events logged during a reaction take, folded into segments on
 * stop. `t` is record-relative seconds; `sourceTime` is the source file's
 * playhead at that moment.
 */
export type RecEvent = {
  t: number;
  kind: "play" | "pause" | "resume" | "end";
  sourceClipId: string;
  sourceFilePath: string;
  sourceTime: number;
};

/**
 * Fold the raw event log into source segments. Each play→end pair is a segment;
 * pause→resume pairs within it become PiP "holds" (frozen source). A segment
 * left open when recording stops is closed at `duration`. Events before the
 * first `play` (and any `pause`/`resume`/`end` with no open segment) are ignored
 * — those record-time stretches are commentary (webcam only, no source).
 */
export function foldSession(events: RecEvent[], duration: number): ReactionSession {
  const segments: ReactionSegment[] = [];
  let seg: ReactionSegment | null = null;
  let holdStart: number | null = null;

  const closeHold = (t: number) => {
    if (seg && holdStart != null) {
      seg.holds.push({ recStart: holdStart, recEnd: t } as ReactionHold);
      holdStart = null;
    }
  };

  for (const e of events) {
    if (e.kind === "play") {
      if (seg) { closeHold(e.t); seg.recEnd = e.t; segments.push(seg); } // safety: close a dangling segment
      seg = {
        sourceClipId: e.sourceClipId,
        sourceFilePath: e.sourceFilePath,
        sourceTrimStart: e.sourceTime,
        sourceTrimEnd: e.sourceTime,
        recStart: e.t,
        recEnd: e.t,
        holds: [],
      };
      holdStart = null;
    } else if (!seg) {
      continue;
    } else if (e.kind === "pause") {
      holdStart = e.t;
      seg.sourceTrimEnd = e.sourceTime;
    } else if (e.kind === "resume") {
      closeHold(e.t);
    } else if (e.kind === "end") {
      closeHold(e.t);
      seg.recEnd = e.t;
      seg.sourceTrimEnd = e.sourceTime;
      segments.push(seg);
      seg = null;
    }
  }

  if (seg) {
    closeHold(duration);
    seg.recEnd = duration;
    segments.push(seg);
  }
  return { recordedDuration: duration, segments };
}

/**
 * Build FFmpeg filter pipeline with xfade transitions between clips.
 * Replaces simple concat when transitions exist.
 */

export interface TransitionSpec {
  clipAIndex: number; // index into the clips array
  clipBIndex: number;
  type: string;
  duration: number;
}

const XFADE_TYPE_MAP: Record<string, string> = {
  crossfade: "fade",
  fadeBlack: "fadeblack",
  wipeLeft: "wipeleft",
  wipeRight: "wiperight",
  wipeUp: "wipeup",
  wipeDown: "wipedown",
  slideLeft: "slideleft",
  slideRight: "slideright",
  slideUp: "slideup",
  slideDown: "slidedown",
  zoomIn: "circlecrop",
  push: "squeezeh",
};

/**
 * Build a pairwise xfade pipeline.
 *
 * clips: array of { label, effectiveDuration } where label is the filter label (e.g. "v0")
 * transitions: transitions between consecutive clips, indexed by clipA position
 *
 * Returns filter parts to append, the final output label, and the adjusted total duration.
 * Each xfade shortens the total duration by transition.duration seconds.
 */
export function buildTransitionPipeline(
  clips: Array<{ label: string; effectiveDuration: number }>,
  transitions: TransitionSpec[],
): { filterParts: string[]; finalLabel: string; totalDuration: number } {
  if (clips.length === 0) {
    return { filterParts: [], finalLabel: "", totalDuration: 0 };
  }

  if (clips.length === 1 || transitions.length === 0) {
    // No transitions - use regular concat
    if (clips.length === 1) {
      return {
        filterParts: [`[${clips[0].label}]copy[vout]`],
        finalLabel: "vout",
        totalDuration: clips[0].effectiveDuration,
      };
    }
    const concatInputs = clips.map((c) => `[${c.label}]`).join("");
    return {
      filterParts: [`${concatInputs}concat=n=${clips.length}:v=1:a=0[vout]`],
      finalLabel: "vout",
      totalDuration: clips.reduce((sum, c) => sum + c.effectiveDuration, 0),
    };
  }

  // Build transition lookup: clipAIndex → transition
  const transMap = new Map<number, TransitionSpec>();
  for (const t of transitions) {
    transMap.set(t.clipAIndex, t);
  }

  const filterParts: string[] = [];
  let currentLabel = clips[0].label;
  let accumulatedDuration = clips[0].effectiveDuration;

  for (let i = 1; i < clips.length; i++) {
    const trans = transMap.get(i - 1);

    if (trans) {
      const xfadeType = XFADE_TYPE_MAP[trans.type] || "fade";
      const dur = Math.min(trans.duration, accumulatedDuration * 0.9, clips[i].effectiveDuration * 0.9);
      const offset = accumulatedDuration - dur;
      const outLabel = `vxf${i}`;

      // Normalize both inputs' timebases so xfade doesn't error on mismatch
      // (e.g. after a concat+settb=AVTB the timebase is 1/1000000, but fps=30 clips have 1/30)
      const tbA = `vtbA${i}`;
      const tbB = `vtbB${i}`;
      filterParts.push(`[${currentLabel}]settb=AVTB[${tbA}]`);
      filterParts.push(`[${clips[i].label}]settb=AVTB[${tbB}]`);

      filterParts.push(
        `[${tbA}][${tbB}]xfade=transition=${xfadeType}:duration=${dur.toFixed(3)}:offset=${offset.toFixed(3)}[${outLabel}]`
      );

      currentLabel = outLabel;
      accumulatedDuration = offset + clips[i].effectiveDuration;
    } else {
      // No transition between these clips - concat them
      // settb normalises the timebase so a subsequent xfade doesn't error
      // with "timebase do not match"
      const rawLabel = `vcatraw${i}`;
      const outLabel = `vcat${i}`;
      filterParts.push(
        `[${currentLabel}][${clips[i].label}]concat=n=2:v=1:a=0[${rawLabel}];[${rawLabel}]settb=AVTB[${outLabel}]`
      );
      currentLabel = outLabel;
      accumulatedDuration += clips[i].effectiveDuration;
    }
  }

  return {
    filterParts,
    finalLabel: currentLabel,
    totalDuration: accumulatedDuration,
  };
}

/**
 * Build audio crossfade pipeline matching video transitions.
 */
export function buildAudioTransitionPipeline(
  clips: Array<{ label: string; effectiveDuration: number }>,
  transitions: TransitionSpec[],
): { filterParts: string[]; finalLabel: string } {
  if (clips.length === 0) {
    return { filterParts: [], finalLabel: "" };
  }

  if (clips.length === 1 || transitions.length === 0) {
    if (clips.length === 1) {
      return { filterParts: [`[${clips[0].label}]acopy[aout]`], finalLabel: "aout" };
    }
    const concatInputs = clips.map((c) => `[${c.label}]`).join("");
    return {
      filterParts: [`${concatInputs}concat=n=${clips.length}:v=0:a=1[aout]`],
      finalLabel: "aout",
    };
  }

  const transMap = new Map<number, TransitionSpec>();
  for (const t of transitions) {
    transMap.set(t.clipAIndex, t);
  }

  const filterParts: string[] = [];
  let currentLabel = clips[0].label;
  let accumulatedDuration = clips[0].effectiveDuration;

  for (let i = 1; i < clips.length; i++) {
    const trans = transMap.get(i - 1);
    const outLabel = `axf${i}`;

    if (trans) {
      const dur = Math.min(trans.duration, accumulatedDuration * 0.9, clips[i].effectiveDuration * 0.9);
      filterParts.push(
        `[${currentLabel}][${clips[i].label}]acrossfade=d=${dur.toFixed(3)}:c1=tri:c2=tri[${outLabel}]`
      );
      accumulatedDuration = accumulatedDuration - dur + clips[i].effectiveDuration;
    } else {
      filterParts.push(
        `[${currentLabel}][${clips[i].label}]concat=n=2:v=0:a=1[${outLabel}]`
      );
      accumulatedDuration += clips[i].effectiveDuration;
    }

    currentLabel = outLabel;
  }

  return { filterParts, finalLabel: currentLabel };
}

import { resolve } from "path";
import { existsSync, mkdirSync } from "fs";
import { spawnProcess } from "./compat";
import { getUploadsDir, getFfmpegPath, getFfprobePath } from "./config";

export { getUploadsDir };

let _uploadsDirEnsured = false;

export function getFilePath(fileName: string): string {
  const uploadsDir = getUploadsDir();
  if (!_uploadsDirEnsured) {
    if (!existsSync(uploadsDir)) {
      mkdirSync(uploadsDir, { recursive: true });
    }
    _uploadsDirEnsured = true;
  }
  return resolve(uploadsDir, fileName);
}

export interface MediaInfo {
  duration: number;
  // Video
  width?: number;
  height?: number;
  frameRate?: number;
  videoCodec?: string;
  hasVideo: boolean;
  // Audio
  sampleRate?: number;
  channels?: number;
  audioCodec?: string;
  hasAudio: boolean;
  format: string;
}

export async function getMediaInfo(filePath: string): Promise<MediaInfo> {
  const proc = spawnProcess(getFfprobePath(), [
    "-v", "quiet", "-print_format", "json", "-show_format", "-show_streams", filePath,
  ]);
  const output = (await proc.collectStdout()).toString("utf-8");
  await proc.exited;

  const info = JSON.parse(output);
  const videoStream = info.streams?.find((s: Record<string, string>) => s.codec_type === "video");
  const audioStream = info.streams?.find((s: Record<string, string>) => s.codec_type === "audio");

  let frameRate: number | undefined;
  if (videoStream?.r_frame_rate) {
    const [num, den] = videoStream.r_frame_rate.split("/").map(Number);
    frameRate = den ? num / den : num;
  }

  return {
    duration: parseFloat(info.format?.duration || "0"),
    width: videoStream ? parseInt(videoStream.width) : undefined,
    height: videoStream ? parseInt(videoStream.height) : undefined,
    frameRate,
    videoCodec: videoStream?.codec_name,
    hasVideo: !!videoStream,
    sampleRate: audioStream ? parseInt(audioStream.sample_rate) : undefined,
    channels: audioStream ? parseInt(audioStream.channels) : undefined,
    audioCodec: audioStream?.codec_name,
    hasAudio: !!audioStream,
    format: info.format?.format_name || "unknown",
  };
}

export async function generateWaveformData(filePath: string, numPeaks: number = 800): Promise<number[]> {
  const proc = spawnProcess(getFfmpegPath(), [
    "-i", filePath,
    "-ac", "1",
    "-ar", "8000",
    "-f", "f32le",
    "-v", "quiet",
    "pipe:1",
  ]);

  const buf = await proc.collectStdout();
  await proc.exited;

  const samples = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  if (samples.length === 0) return Array(numPeaks).fill(0);

  const samplesPerPeak = Math.max(1, Math.floor(samples.length / numPeaks));
  const peaks: number[] = [];

  for (let i = 0; i < numPeaks; i++) {
    const start = i * samplesPerPeak;
    const end = Math.min(start + samplesPerPeak, samples.length);
    let max = 0;
    for (let j = start; j < end; j++) {
      const abs = Math.abs(samples[j]);
      if (abs > max) max = abs;
    }
    peaks.push(Math.round(max * 1000) / 1000);
  }

  return peaks;
}

function spawnFFmpeg(args: string[], opts?: { addYFlag?: boolean; progressPipe?: boolean }) {
  const ffmpegArgs: string[] = [];
  if (opts?.addYFlag !== false) ffmpegArgs.push("-y");
  if (opts?.progressPipe) ffmpegArgs.push("-progress", "pipe:2");
  ffmpegArgs.push(...args);
  return spawnProcess(getFfmpegPath(), ffmpegArgs);
}

export async function runFFmpeg(args: string[]): Promise<{ success: boolean; error?: string }> {
  const proc = spawnFFmpeg(args);
  const stderr = (await proc.collectStderr()).toString("utf-8");
  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    return { success: false, error: stderr };
  }
  return { success: true };
}

export async function runFFmpegWithProgress(
  args: string[],
  onProgress: (timeSeconds: number) => void
): Promise<{ success: boolean; error?: string }> {
  const proc = spawnFFmpeg(args, { progressPipe: true });

  const stderrChunks: Buffer[] = [];
  proc.stderr.on("data", (chunk: Buffer) => {
    stderrChunks.push(Buffer.from(chunk));
    const text = chunk.toString("utf-8");
    const match = text.match(/out_time_ms=(\d+)/);
    if (match) {
      onProgress(parseInt(match[1]) / 1_000_000);
    }
  });

  // Drain stdout
  proc.stdout.on("data", () => {});

  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    return { success: false, error: Buffer.concat(stderrChunks).toString("utf-8") };
  }
  return { success: true };
}

export async function extractAudio(
  videoPath: string,
  outputPath: string,
  streamIndex?: number
): Promise<{ success: boolean; error?: string }> {
  const args = ["-i", videoPath, "-vn"];
  if (streamIndex !== undefined) {
    args.push("-map", `0:a:${streamIndex}`);
  }
  args.push("-acodec", "pcm_s16le", outputPath);
  return runFFmpeg(args);
}

export async function trimVideo(
  inputPath: string,
  outputPath: string,
  start: number,
  end: number
): Promise<{ success: boolean; error?: string }> {
  return runFFmpeg([
    "-ss", start.toString(),
    "-t", (end - start).toString(),
    "-i", inputPath,
    "-c", "copy",
    outputPath,
  ]);
}

export async function splitVideo(
  inputPath: string,
  outPath1: string,
  outPath2: string,
  splitTime: number
): Promise<{ success: boolean; error?: string }> {
  const r1 = await runFFmpeg([
    "-i", inputPath, "-t", splitTime.toString(), "-c", "copy", outPath1,
  ]);
  if (!r1.success) return r1;

  return runFFmpeg([
    "-i", inputPath, "-ss", splitTime.toString(), "-c", "copy", outPath2,
  ]);
}

export interface OverlaySpec {
  type: "text" | "shape" | "image";
  /**
   * Infographic component id (e.g. "text.basic", "callout.circle"). May be
   * unset on rows created before the overlay migration; downstream code
   * treats a missing component as "use the legacy canvas path".
   */
  component?: string;
  startTime: number;
  endTime: number;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  anchorX: number;
  anchorY: number;
  properties: Record<string, unknown>;
  enterAnimation: string;
  exitAnimation: string;
  enterDuration: number;
  exitDuration: number;
  filePath?: string;
  /** Set by overlayRouter when this overlay was rendered via Remotion to a WebM. */
  preRenderedAsVideo?: boolean;
  trackOrder?: number; // z-order position of the graphics track this overlay belongs to
  overlayOrder?: number; // z-order within the track (lower = background, higher = foreground)
}

/**
 * Compute the effective (output) duration of a clip with optional speed ramps.
 *
 * With ramps, the speed varies linearly during ramp-in (1→speed) and ramp-out (speed→1).
 * The output duration for each section is the integral of 1/s(t) over that section's source time.
 *
 * For a linear ramp from s1 to s2 over source duration d:
 *   output_duration = d * ln(s2/s1) / (s2 - s1)   when s1 ≠ s2
 *   output_duration = d / s1                        when s1 = s2
 */
export function computeEffectiveDuration(
  rawDur: number,
  speed: number,
  rampIn: number,
  rampOut: number
): number {
  if (speed === 1) return rawDur;

  // Clamp ramps so they don't exceed source duration
  const totalRamp = rampIn + rampOut;
  let ri = rampIn;
  let ro = rampOut;
  if (totalRamp > rawDur) {
    const scale = rawDur / totalRamp;
    ri *= scale;
    ro *= scale;
  }

  const middleDur = rawDur - ri - ro;

  const rampDuration = (d: number, s1: number, s2: number) => {
    if (d <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return d * Math.log(s2 / s1) / (s2 - s1);
  };

  const rampInOut = rampDuration(ri, 1, speed);   // 1 → speed
  const middle = middleDur / speed;
  const rampOutOut = rampDuration(ro, speed, 1);   // speed → 1

  return rampInOut + middle + rampOutOut;
}

/**
 * Build an FFmpeg setpts expression for variable-speed playback with ramps.
 *
 * The expression computes output_time = f(source_time) where:
 * - Ramp-in [0, ri]: speed linearly goes from 1 to `speed`
 * - Middle [ri, rawDur - ro]: constant `speed`
 * - Ramp-out [rawDur - ro, rawDur]: speed linearly goes from `speed` to 1
 *
 * For a linear ramp from s1→s2 over source duration d, the output time is:
 *   T(t) = d/(s2-s1) * ln(1 + (s2-s1)*t / (s1*d))
 *
 * In FFmpeg expression language, T (which is PTS/TB after setpts=PTS-STARTPTS)
 * gives us source time in seconds.
 */
function buildSpeedRampExpr(rawDur: number, speed: number, rampIn: number, rampOut: number): string {
  // Clamp ramps
  let ri = rampIn;
  let ro = rampOut;
  const totalRamp = ri + ro;
  if (totalRamp > rawDur) {
    const scale = rawDur / totalRamp;
    ri *= scale;
    ro *= scale;
  }

  const roStart = rawDur - ro; // source time where ramp-out begins

  // Pre-compute the output time at the end of ramp-in and start of ramp-out
  const rampOutTime = (d: number, s1: number, s2: number) => {
    if (d <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return d * Math.log(s2 / s1) / (s2 - s1);
  };

  const T_ri = rampOutTime(ri, 1, speed);      // output time at end of ramp-in
  const T_mid = (roStart - ri) / speed;          // output duration of middle section
  const T_roStart = T_ri + T_mid;                // output time at start of ramp-out

  // FFmpeg expression: T is source time in seconds (after PTS-STARTPTS, T = PTS*TB)
  // We use 'T' which is the wallclock time of the input frame in seconds.

  // Ramp-in expression: ri/(speed-1) * ln(1 + (speed-1)*T/ri)
  // Simplified: for T in [0, ri]
  const riExpr = ri > 0
    ? `${ri.toFixed(6)}/(${speed.toFixed(6)}-1)*log(1+(${speed.toFixed(6)}-1)*T/${ri.toFixed(6)})`
    : "T";

  // Middle expression: T_ri + (T - ri) / speed
  const midExpr = `${T_ri.toFixed(6)}+(T-${ri.toFixed(6)})/${speed.toFixed(6)}`;

  // Ramp-out expression: T_roStart + ro/(1-speed) * ln(1 + (1-speed)*(T-roStart) / (speed*ro))
  const roExpr = ro > 0
    ? `${T_roStart.toFixed(6)}+${ro.toFixed(6)}/(1-${speed.toFixed(6)})*log(1+(1-${speed.toFixed(6)})*(T-${roStart.toFixed(6)})/(${speed.toFixed(6)}*${ro.toFixed(6)}))`
    : midExpr;

  // Piecewise: if(T < ri, rampIn, if(T < roStart, middle, rampOut))
  // Wrap in TB conversion: result / TB to get PTS units
  let expr: string;
  if (ri > 0 && ro > 0) {
    expr = `if(lt(T,${ri.toFixed(6)}),${riExpr},if(lt(T,${roStart.toFixed(6)}),${midExpr},${roExpr}))/TB`;
  } else if (ri > 0) {
    expr = `if(lt(T,${ri.toFixed(6)}),${riExpr},${midExpr})/TB`;
  } else if (ro > 0) {
    expr = `if(lt(T,${roStart.toFixed(6)}),${midExpr},${roExpr})/TB`;
  } else {
    expr = `PTS/${speed}`;
  }

  return expr;
}

export interface VideoClipSpec {
  filePath: string;
  offset: number;
  trimStart: number;
  trimEnd: number;
  duration: number;
  speed?: number;
  speedRampIn?: number;
  speedRampOut?: number;
  fadeIn?: number;
  fadeOut?: number;
  chromaKeyEnabled?: boolean;
  chromaKeyColor?: string;
  chromaKeySimilarity?: number;
  chromaKeyBlend?: number;
  // Canvas position & size (percentage-based, 0-100)
  canvasX?: number;     // center X, default 50
  canvasY?: number;     // center Y, default 50
  canvasWidth?: number;  // width %, default 100
  canvasHeight?: number; // height %, default 100
  // Per-track backdrop look resolved with any clip-level override applied.
  // See infographics/backdrop.ts for how presets map to FFmpeg filters.
  backdropEffect?: string;   // "none" | "mute" | "mono" | "dim" | "blur" | "tint"
  backdropIntensity?: number; // 0..1
  backdropColor?: string;     // hex; only used for "tint"
}

export interface VideoTrackSpec {
  trackOrder: number;
  clips: VideoClipSpec[];
  transitions?: Array<{ clipAIndex: number; clipBIndex: number; type: string; duration: number }>;
}

export interface TimelineComposition {
  resolution: { width: number; height: number };
  /**
   * Authored ("design") resolution the overlays were built against, used to
   * size Remotion infographic renders so text stays proportional to the
   * overlay box when the export resolution differs from the project's
   * original. FFmpeg then scales the Remotion output to fit the export
   * overlay dimensions. Falls back to `resolution` when unset.
   */
  designResolution?: { width: number; height: number };
  frameRate: number;
  duration: number;
  videoClips: VideoClipSpec[];
  audioClips: Array<{
    filePath: string;
    offset: number;
    trimStart: number;
    trimEnd: number;
    duration: number;
    volume: number;
    speed?: number;
    preservePitch?: boolean;
    speedRampIn?: number;
    speedRampOut?: number;
    fadeIn?: number;
    fadeOut?: number;
  }>;
  overlays?: OverlaySpec[];
  transitions?: Array<{
    clipAIndex: number;
    clipBIndex: number;
    type: string;
    duration: number;
  }>;
  videoTracks?: VideoTrackSpec[];
  crf?: number;
  format?: string;
}

/**
 * Build atempo filter chain for a given speed, handling the 0.5-2.0 range limitation.
 */
function buildAtempoChain(speed: number): string {
  if (Math.abs(speed - 1) < 0.001) return "";
  let chain = "";
  let remaining = speed;
  while (remaining > 2.0) { chain += `,atempo=2.0`; remaining /= 2.0; }
  while (remaining < 0.5) { chain += `,atempo=0.5`; remaining /= 0.5; }
  chain += `,atempo=${remaining.toFixed(4)}`;
  return chain;
}

/**
 * Build audio filter segments for speed ramp.
 * Splits the audio into discrete segments (ramp-in steps, middle, ramp-out steps)
 * and applies different atempo to each. Uses 6 steps per ramp for smooth transition.
 * Returns array of filter labels for the segments.
 */
function buildAudioSpeedRampFilters(
  filterParts: string[],
  inputIdx: number,
  clipIdx: number,
  trimStart: number,
  trimEnd: number,
  speed: number,
  rampIn: number,
  rampOut: number,
  preservePitch: boolean
): string[] {
  const rawDur = trimEnd - trimStart;
  let ri = rampIn;
  let ro = rampOut;
  if (ri + ro > rawDur) {
    const scale = rawDur / (ri + ro);
    ri *= scale;
    ro *= scale;
  }

  const STEPS = 6; // Number of discrete steps per ramp
  const segLabels: string[] = [];
  let segIdx = 0;

  const addSegment = (start: number, end: number, segSpeed: number) => {
    if (end - start < 0.001) return;
    const lbl = `as${clipIdx}_${segIdx++}`;
    let f = `[${inputIdx}:a]atrim=start=${(trimStart + start).toFixed(6)}:end=${(trimStart + end).toFixed(6)},asetpts=PTS-STARTPTS`;
    if (preservePitch) {
      f += buildAtempoChain(segSpeed);
    } else {
      if (Math.abs(segSpeed - 1) > 0.001) {
        f += `,asetrate=44100*${segSpeed.toFixed(4)},aresample=44100`;
      }
    }
    f += `[${lbl}]`;
    filterParts.push(f);
    segLabels.push(lbl);
  };

  // Ramp-in segments: speed goes from 1.0 → target speed
  if (ri > 0) {
    const stepDur = ri / STEPS;
    for (let s = 0; s < STEPS; s++) {
      const t = (s + 0.5) / STEPS; // midpoint of step
      const segSpeed = 1 + (speed - 1) * t;
      addSegment(s * stepDur, (s + 1) * stepDur, segSpeed);
    }
  }

  // Middle section: constant speed
  const midStart = ri;
  const midEnd = rawDur - ro;
  if (midEnd > midStart + 0.001) {
    addSegment(midStart, midEnd, speed);
  }

  // Ramp-out segments: speed goes from target speed → 1.0
  if (ro > 0) {
    const stepDur = ro / STEPS;
    for (let s = 0; s < STEPS; s++) {
      const t = (s + 0.5) / STEPS; // midpoint of step
      const segSpeed = speed + (1 - speed) * t;
      addSegment(midEnd + s * stepDur, midEnd + (s + 1) * stepDur, segSpeed);
    }
  }

  return segLabels;
}

/**
 * Build the FFmpeg video filter chain for a single clip.
 * Returns the effective duration after speed/ramp processing.
 */
/**
 * Build the FFmpeg video filter chain for a single clip.
 * Pushes filter strings into filterParts array. For custom canvas positioning,
 * uses overlay on a transparent canvas (supports negative x/y for partial offscreen).
 */
function buildClipFilter(
  clip: VideoClipSpec,
  inputIdx: number,
  label: string,
  resolution: { width: number; height: number },
  frameRate: number,
  forceAlpha: boolean = false,
  filterParts?: string[],
): { filter: string; effectiveDur: number } {
  const speed = clip.speed || 1;
  const ri = clip.speedRampIn || 0;
  const ro = clip.speedRampOut || 0;
  const rawDur = clip.trimEnd - clip.trimStart;
  const effectiveDur = computeEffectiveDuration(rawDur, speed, ri, ro);

  let vFilter = `[${inputIdx}:v]trim=start=${clip.trimStart}:end=${clip.trimEnd},setpts=PTS-STARTPTS`;

  // Speed adjustment (with optional ramps)
  if (speed !== 1) {
    if (ri > 0 || ro > 0) {
      vFilter += `,setpts=${buildSpeedRampExpr(rawDur, speed, ri, ro)}`;
    } else {
      vFilter += `,setpts=PTS/${speed}`;
    }
  }

  // Chroma key: use yuva420p to preserve alpha, otherwise yuv420p
  const hasChromaKey = clip.chromaKeyEnabled;
  // Custom canvas positioning: non-default means clip doesn't fill the whole frame
  const canvasX = clip.canvasX ?? 50;
  const canvasY = clip.canvasY ?? 50;
  const canvasW = clip.canvasWidth ?? 100;
  const canvasH = clip.canvasHeight ?? 100;
  const hasCustomCanvas = canvasW !== 100 || canvasH !== 100 || canvasX !== 50 || canvasY !== 50;
  // Clips with custom positioning, chroma key, or in a track that needs alpha need yuva420p
  const needsAlpha = hasChromaKey || hasCustomCanvas || forceAlpha;

  if (needsAlpha) {
    vFilter += `,format=yuva420p`;
  } else {
    vFilter += `,format=yuv420p`;
  }

  if (hasChromaKey) {
    const ckColor = (clip.chromaKeyColor || "#00ff00").replace("#", "0x");
    const ckSim = clip.chromaKeySimilarity ?? 0.3;
    const ckBlend = clip.chromaKeyBlend ?? 0.05;
    vFilter += `,chromakey=color=${ckColor}:similarity=${ckSim}:blend=${ckBlend}`;
  }

  if (hasCustomCanvas && filterParts) {
    // Custom canvas positioning: scale to target size, then use overlay filter
    // to position on a transparent canvas. overlay supports negative x/y for
    // partial offscreen placement, matching CSS overflow:hidden in the preview.
    // Force even dimensions and use max(target,iw/ih) in pad to handle rounding.
    const targetW = Math.round(resolution.width * canvasW / 100) & ~1;
    const targetH = Math.round(resolution.height * canvasH / 100) & ~1;
    vFilter += `,scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
    vFilter += `,pad=max(${targetW}\\,iw):max(${targetH}\\,ih):(ow-iw)/2:(oh-ih)/2:color=black@0`;
    vFilter += `,fps=${frameRate}`;

    // Apply fades before overlay
    if (clip.fadeIn && clip.fadeIn > 0) {
      vFilter += `,fade=t=in:st=0:d=${clip.fadeIn}:alpha=1`;
    }
    if (clip.fadeOut && clip.fadeOut > 0) {
      vFilter += `,fade=t=out:st=${Math.max(0, effectiveDur - clip.fadeOut)}:d=${clip.fadeOut}:alpha=1`;
    }

    // Backdrop look applies to the clip's pixels before it's composited
    // onto the transparent canvas.
    vFilter += resolveBackdropFilterFragment(clip);

    const clipLabel = `${label}_clip`;
    vFilter += `[${clipLabel}]`;
    filterParts.push(vFilter);

    // Create transparent canvas at output resolution (exact clip duration)
    const canvasBgLabel = `${label}_bg`;
    filterParts.push(
      `color=black@0:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${effectiveDur.toFixed(4)},format=yuva420p[${canvasBgLabel}]`
    );

    // Overlay clip onto canvas — negative x/y clips the video at frame edges.
    // shortest=1 ensures output matches the clip duration exactly.
    const posX = Math.round(resolution.width * canvasX / 100 - targetW / 2);
    const posY = Math.round(resolution.height * canvasY / 100 - targetH / 2);
    filterParts.push(
      `[${canvasBgLabel}][${clipLabel}]overlay=${posX}:${posY}:format=auto:eof_action=pass:shortest=1[${label}]`
    );

    return { filter: "", effectiveDur };
  }

  // Default path: scale to full output resolution
  vFilter += `,scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;

  if (needsAlpha) {
    vFilter += `,pad=max(${resolution.width}\\,iw):max(${resolution.height}\\,ih):(ow-iw)/2:(oh-ih)/2:color=black@0`;
  } else {
    vFilter += `,pad=max(${resolution.width}\\,iw):max(${resolution.height}\\,ih):(ow-iw)/2:(oh-ih)/2`;
  }

  vFilter += `,fps=${frameRate}`;

  // Video fade in/out (use alpha fade for clips with transparency)
  if (clip.fadeIn && clip.fadeIn > 0) {
    vFilter += needsAlpha
      ? `,fade=t=in:st=0:d=${clip.fadeIn}:alpha=1`
      : `,fade=t=in:st=0:d=${clip.fadeIn}`;
  }
  if (clip.fadeOut && clip.fadeOut > 0) {
    vFilter += needsAlpha
      ? `,fade=t=out:st=${Math.max(0, effectiveDur - clip.fadeOut)}:d=${clip.fadeOut}:alpha=1`
      : `,fade=t=out:st=${Math.max(0, effectiveDur - clip.fadeOut)}:d=${clip.fadeOut}`;
  }

  // Backdrop look (applied LAST so it affects the composited pixels).
  vFilter += resolveBackdropFilterFragment(clip);

  vFilter += `[${label}]`;
  return { filter: vFilter, effectiveDur };
}

/**
 * Resolve the per-clip backdrop into an FFmpeg filter fragment. Imports the
 * shared helper from infographics/ so preview + export stay in sync.
 */
function resolveBackdropFilterFragment(clip: VideoClipSpec): string {
  const effect = (clip.backdropEffect ?? "none") as string;
  const intensity = clip.backdropIntensity ?? 0;
  if (effect === "none" || intensity <= 0) return "";
  // Lazy-require to keep the hot path clean; helper is pure so memo-safe.
  const { backdropToFfmpegFilter } = require("../../infographics/backdrop") as typeof import("../../infographics/backdrop");
  return backdropToFfmpegFilter({
    effect: effect as import("../../infographics/backdrop").BackdropEffect,
    intensity,
    color: clip.backdropColor ?? "#000000",
  });
}

/**
 * Build filters for a single track's clips: per-clip processing, then concat with gap padding.
 * Returns the concatenated track label and effective durations per clip.
 */
async function buildTrackFilters(
  clips: VideoClipSpec[],
  transitions: Array<{ clipAIndex: number; clipBIndex: number; type: string; duration: number }>,
  filterParts: string[],
  startInputIdx: number,
  trackPrefix: string,
  outputLabel: string,
  resolution: { width: number; height: number },
  frameRate: number,
  hasAlpha: boolean,
): Promise<{ inputCount: number; effectiveDurs: number[] }> {
  const videoOutputs: string[] = [];
  const effectiveDurs: number[] = [];

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const label = `${trackPrefix}v${i}`;
    const { filter, effectiveDur } = buildClipFilter(clip, startInputIdx + i, label, resolution, frameRate, hasAlpha, filterParts);
    effectiveDurs.push(effectiveDur);
    if (filter) filterParts.push(filter);
    videoOutputs.push(`[${label}]`);
  }

  // Use transition pipeline if transitions exist
  if (transitions.length > 0 && videoOutputs.length > 1) {
    const { buildTransitionPipeline } = await import("./transitionFilters");
    const clipInfos = clips.map((c, i) => ({
      label: `${trackPrefix}v${i}`,
      effectiveDuration: effectiveDurs[i],
    }));
    const pipeline = buildTransitionPipeline(clipInfos, transitions);
    filterParts.push(...pipeline.filterParts);
    if (pipeline.finalLabel !== outputLabel) {
      filterParts.push(`[${pipeline.finalLabel}]copy[${outputLabel}]`);
    }
  } else if (videoOutputs.length > 1) {
    // Concat with gap padding
    const concatParts: string[] = [];
    let concatPos = 0;
    let gapIdx = 0;
    const fmt = hasAlpha ? "yuva420p" : "yuv420p";
    const gapColor = hasAlpha ? "black@0" : "black";
    for (let i = 0; i < clips.length; i++) {
      const gap = clips[i].offset - concatPos;
      if (gap > 0.01) {
        const gapLabel = `${trackPrefix}gap${gapIdx++}`;
        filterParts.push(
          `color=c=${gapColor}:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${gap.toFixed(4)},format=${fmt}[${gapLabel}]`
        );
        concatParts.push(`[${gapLabel}]`);
        concatPos += gap;
      }
      concatParts.push(videoOutputs[i]);
      concatPos += effectiveDurs[i];
    }
    filterParts.push(`${concatParts.join("")}concat=n=${concatParts.length}:v=1:a=0[${outputLabel}]`);
  } else if (videoOutputs.length === 1) {
    filterParts.push(`${videoOutputs[0]}copy[${outputLabel}]`);
  }

  return { inputCount: clips.length, effectiveDurs };
}

export async function composeTimeline(
  composition: TimelineComposition,
  outputPath: string,
  onProgress?: (timeSeconds: number) => void
): Promise<{ success: boolean; error?: string }> {
  const { resolution, frameRate, videoClips, audioClips } = composition;
  // Design resolution the overlays were authored at. When it differs from
  // `resolution` (e.g. 1920x1080 project exported as 1080x1920), infographic
  // overlays are rendered at their design pixel size so text stays
  // proportional to the overlay box; FFmpeg then scales to the export
  // overlay dimensions.
  const designResolution = composition.designResolution ?? resolution;
  const args: string[] = [];

  // Determine if we're using multi-track mode
  const videoTracks = composition.videoTracks;
  const isMultiTrack = videoTracks && videoTracks.length > 0;

  // Collect all video clips for input ordering
  const allVideoClips: VideoClipSpec[] = [];
  if (isMultiTrack) {
    // Sort tracks: highest order first (background), lowest order last (foreground)
    const sortedTracks = [...videoTracks].sort((a, b) => b.trackOrder - a.trackOrder);
    for (const track of sortedTracks) {
      allVideoClips.push(...track.clips);
    }
  } else {
    allVideoClips.push(...videoClips);
  }

  // Add video inputs first; audio inputs are added later after overlay inputs
  // so that inputIdx stays correct for all dynamically-added inputs.
  for (const clip of allVideoClips) {
    args.push("-i", clip.filePath);
  }

  if (allVideoClips.length === 0 && audioClips.length === 0) {
    return { success: false, error: "No clips to compose" };
  }

  // For single video clip with no audio, overlays, or transitions — simple fast path
  const hasOverlays = (composition.overlays || []).length > 0;
  const hasTransitions = (composition.transitions || []).length > 0;
  if (!isMultiTrack && videoClips.length === 1 && audioClips.length === 0 && !hasOverlays && !hasTransitions && !videoClips[0].chromaKeyEnabled) {
    const vc = videoClips[0];
    const simpleArgs = [
      "-i", vc.filePath,
      "-ss", vc.trimStart.toString(),
      "-t", (vc.trimEnd - vc.trimStart).toString(),
      "-vf", `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=max(${resolution.width}\\,iw):max(${resolution.height}\\,ih):(ow-iw)/2:(oh-ih)/2`,
      "-r", frameRate.toString(),
      "-c:v", "libx264", "-preset", "medium", "-crf", String(composition.crf ?? 23),
      // Force 4:2:0 chroma subsampling on the final encode. Without this, the
      // output inherits whatever pixel format won out in the filter graph —
      // which with yuva444p Remotion overlays in play ends up as yuv444p.
      // Social platforms (X, Instagram, YouTube web uploads) reject anything
      // other than yuv420p for H.264, often with misleading errors like
      // "aspect ratio too small".
      "-pix_fmt", "yuv420p",
      outputPath,
    ];
    if (onProgress) {
      return runFFmpegWithProgress(simpleArgs, onProgress);
    }
    return runFFmpeg(simpleArgs);
  }

  // Build filter complex
  const filterParts: string[] = [];
  let inputIdx = 0;
  let videoFinalLabel = "";
  const videoEffectiveDurs: number[] = [];
  let overlayTempFilesForCleanup: string[] = [];

  if (isMultiTrack) {
    // Multi-track compositing with z-order aware overlay interleaving.
    // Build a unified layer list: video tracks + graphics overlay groups, sorted by track order.
    // Highest order (bottom of timeline) = background, lowest order (top) = foreground.

    type Layer = { type: "video"; trackOrder: number; track: VideoTrackSpec }
      | { type: "graphics"; trackOrder: number; overlays: OverlaySpec[] };

    const layers: Layer[] = [];
    for (const track of videoTracks) {
      layers.push({ type: "video", trackOrder: track.trackOrder, track });
    }
    // Group overlays by their trackOrder
    const overlaySpecs = composition.overlays || [];
    const overlaysByTrack = new Map<number, OverlaySpec[]>();
    for (const o of overlaySpecs) {
      const order = o.trackOrder ?? -1; // -1 = legacy overlay without track order, render on top
      if (!overlaysByTrack.has(order)) overlaysByTrack.set(order, []);
      overlaysByTrack.get(order)!.push(o);
    }
    for (const [order, ovs] of overlaysByTrack) {
      // Sort overlays within track by overlayOrder (lower = background, higher = foreground)
      ovs.sort((a, b) => (a.overlayOrder ?? 0) - (b.overlayOrder ?? 0));
      layers.push({ type: "graphics", trackOrder: order, overlays: ovs });
    }

    // Sort: highest trackOrder first (background), lowest last (foreground)
    layers.sort((a, b) => b.trackOrder - a.trackOrder);

    // Phase 1: Build video track streams
    const videoTrackLabels = new Map<number, string>(); // trackOrder → label
    let vtIdx = 0;
    for (const layer of layers) {
      if (layer.type !== "video") continue;
      const trackPrefix = `t${vtIdx}_`;
      const trackLabel = `vtrack${vtIdx}`;
      const hasAnyAlpha = layer.track.clips.some(c => c.chromaKeyEnabled || (c.canvasWidth ?? 100) !== 100 || (c.canvasHeight ?? 100) !== 100 || (c.canvasX ?? 50) !== 50 || (c.canvasY ?? 50) !== 50);
      const trackTransitions = layer.track.transitions || [];

      const result = await buildTrackFilters(
        layer.track.clips, trackTransitions, filterParts, inputIdx,
        trackPrefix, trackLabel, resolution, frameRate, hasAnyAlpha,
      );
      inputIdx += result.inputCount;
      if (vtIdx === 0) videoEffectiveDurs.push(...result.effectiveDurs);
      videoTrackLabels.set(layer.trackOrder, trackLabel);
      vtIdx++;
    }

    // Phase 2: Composite all layers in z-order (background → foreground)
    // Compute total duration across all video tracks for the base canvas
    let maxDuration = 10;
    for (const layer of layers) {
      if (layer.type === "video") {
        for (const c of layer.track.clips) {
          const end = (c.offset || 0) + computeEffectiveDuration(
            c.trimEnd - c.trimStart, c.speed || 1, c.speedRampIn || 0, c.speedRampOut || 0
          );
          if (end > maxDuration) maxDuration = end;
        }
      }
      if (layer.type === "graphics") {
        for (const o of layer.overlays) {
          if (o.endTime > maxDuration) maxDuration = o.endTime;
        }
      }
    }

    let currentLabel = "";
    let compositeIdx = 0;
    let overlayTempFilesMultiTrack: string[] = [];

    // Helper: ensure we have a base canvas to composite onto
    function ensureBaseCanvas() {
      if (currentLabel !== "") return;
      const baseLabel = "vbase";
      filterParts.push(
        `color=c=black:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${maxDuration.toFixed(4)},format=yuv420p[${baseLabel}]`
      );
      currentLabel = baseLabel;
    }

    for (let l = 0; l < layers.length; l++) {
      const layer = layers[l];

      if (layer.type === "video") {
        const trackLabel = videoTrackLabels.get(layer.trackOrder)!;
        if (currentLabel === "") {
          // First (background) layer — use directly as base
          currentLabel = trackLabel;
        } else {
          // Overlay this video track on top
          const outLabel = `vcomp${compositeIdx++}`;
          filterParts.push(
            `[${currentLabel}][${trackLabel}]overlay=0:0:format=auto:eof_action=pass:shortest=0[${outLabel}]`
          );
          currentLabel = outLabel;
        }
      } else if (layer.type === "graphics" && layer.overlays.length > 0) {
        // Ensure we have a base to composite graphics onto
        ensureBaseCanvas();

        // Render graphics overlays at this z-level (router dispatches between
        // legacy canvas and Remotion per overlay; see server/lib/overlayRouter.ts).
        const { prepareOverlays } = await import("./overlayRouter");
        const { specs: renderedSpecs, tempFiles } = await prepareOverlays(layer.overlays, resolution, frameRate, designResolution);
        overlayTempFilesMultiTrack.push(...tempFiles);

        const { buildOverlayFilters } = await import("./overlayFilters");
        const overlayResult = buildOverlayFilters(renderedSpecs, resolution, currentLabel, frameRate);

        for (let i = 0; i < overlayResult.additionalInputs.length; i++) {
          const input = overlayResult.additionalInputs[i];
          args.push(...input.options, "-i", input.path);
        }
        // Replace placeholders in reverse order so INPUT_10 is replaced before INPUT_1
        for (let i = overlayResult.additionalInputs.length - 1; i >= 0; i--) {
          for (let j = 0; j < overlayResult.filterParts.length; j++) {
            overlayResult.filterParts[j] = overlayResult.filterParts[j].replaceAll(
              `INPUT_${i + 1}`, String(inputIdx + i)
            );
          }
        }
        inputIdx += overlayResult.additionalInputs.length;

        filterParts.push(...overlayResult.filterParts);
        currentLabel = overlayResult.finalLabel;
      }
    }

    // Rename final label to vout
    if (currentLabel && currentLabel !== "vout") {
      filterParts.push(`[${currentLabel}]copy[vout]`);
    }
    videoFinalLabel = "vout";

    // Track overlay temp files for cleanup (stored in outer scope variable)
    overlayTempFilesForCleanup = overlayTempFilesMultiTrack;
  } else {
    // Single-track path (backward compatible)
    const videoOutputs: string[] = [];

    for (let i = 0; i < videoClips.length; i++) {
      const clip = videoClips[i];
      const label = `v${i}`;
      const { filter, effectiveDur } = buildClipFilter(clip, inputIdx, label, resolution, frameRate, false, filterParts);
      videoEffectiveDurs.push(effectiveDur);
      if (filter) filterParts.push(filter);
      videoOutputs.push(`[${label}]`);
      inputIdx++;
    }

    // Use transition pipeline if transitions exist, otherwise simple concat
    const videoTransitions = composition.transitions || [];
    if (videoTransitions.length > 0 && videoOutputs.length > 1) {
      const { buildTransitionPipeline } = await import("./transitionFilters");
      const clipInfos = videoClips.map((c, i) => ({
        label: `v${i}`,
        effectiveDuration: computeEffectiveDuration(
          c.trimEnd - c.trimStart, c.speed || 1, c.speedRampIn || 0, c.speedRampOut || 0
        ),
      }));
      const pipeline = buildTransitionPipeline(clipInfos, videoTransitions);
      filterParts.push(...pipeline.filterParts);
      if (pipeline.finalLabel !== "vout") {
        filterParts.push(`[${pipeline.finalLabel}]copy[vout]`);
      }
    } else if (videoOutputs.length > 1) {
      const concatParts: string[] = [];
      let concatPos = 0;
      let gapIdx = 0;
      for (let i = 0; i < videoClips.length; i++) {
        const gap = videoClips[i].offset - concatPos;
        if (gap > 0.01) {
          const gapLabel = `vgap${gapIdx++}`;
          filterParts.push(
            `color=c=black:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${gap.toFixed(4)},format=yuv420p[${gapLabel}]`
          );
          concatParts.push(`[${gapLabel}]`);
          concatPos += gap;
        }
        concatParts.push(videoOutputs[i]);
        concatPos += videoEffectiveDurs[i];
      }
      filterParts.push(`${concatParts.join("")}concat=n=${concatParts.length}:v=1:a=0[vout]`);
    } else if (videoOutputs.length === 1) {
      filterParts.push(`${videoOutputs[0]}copy[vout]`);
    }

    videoFinalLabel = videoOutputs.length > 0 ? "vout" : "";
  }

  // Compute transition-adjusted audio offsets: each xfade shortens the video
  // output by its duration, so audio adelay must be reduced to stay in sync.
  const videoTransitions = composition.transitions || [];
  function adjustedAudioOffset(timelineOffset: number): number {
    if (!videoTransitions.length || videoClips.length <= 1) return timelineOffset;
    const transMap = new Map<number, typeof videoTransitions[0]>();
    for (const t of videoTransitions) transMap.set(t.clipAIndex, t);

    let cumulativeOverlap = 0;
    let accDur = videoEffectiveDurs[0];
    for (let i = 1; i < videoClips.length; i++) {
      const trans = transMap.get(i - 1);
      if (trans) {
        const dur = Math.min(trans.duration, accDur * 0.9, videoEffectiveDurs[i] * 0.9);
        if (videoClips[i].offset <= timelineOffset + 0.01) {
          cumulativeOverlap += dur;
        }
        accDur = (accDur - dur) + videoEffectiveDurs[i];
      } else {
        accDur += videoEffectiveDurs[i];
      }
    }
    return Math.max(0, timelineOffset - cumulativeOverlap);
  }

  // Add audio inputs now (after all video + overlay inputs have been added)
  for (const clip of audioClips) {
    args.push("-i", clip.filePath);
  }

  const audioOutputs: string[] = [];
  for (let i = 0; i < audioClips.length; i++) {
    const clip = audioClips[i];
    const label = `a${i}`;
    const aSpeed = clip.speed || 1;
    const aRi = clip.speedRampIn || 0;
    const aRo = clip.speedRampOut || 0;
    const aRawDur = clip.trimEnd - clip.trimStart;
    const effectiveAudioDur = computeEffectiveDuration(aRawDur, aSpeed, aRi, aRo);
    const hasRamp = aSpeed !== 1 && (aRi > 0 || aRo > 0);
    const audioOffset = adjustedAudioOffset(clip.offset);

    // Build the processed audio label (before positioning)
    const procLabel = `aproc${i}`;

    if (hasRamp) {
      const segLabels = buildAudioSpeedRampFilters(
        filterParts, inputIdx, i, clip.trimStart, clip.trimEnd, aSpeed, aRi, aRo, clip.preservePitch !== false
      );
      const concatLabel = `ac${i}`;
      if (segLabels.length > 1) {
        filterParts.push(`${segLabels.map(l => `[${l}]`).join("")}concat=n=${segLabels.length}:v=0:a=1[${concatLabel}]`);
      } else {
        filterParts.push(`[${segLabels[0]}]acopy[${concatLabel}]`);
      }
      let postFilter = `[${concatLabel}]asetpts=PTS-STARTPTS`;
      if (clip.fadeIn && clip.fadeIn > 0) {
        postFilter += `,afade=t=in:st=0:d=${clip.fadeIn}`;
      }
      if (clip.fadeOut && clip.fadeOut > 0) {
        postFilter += `,afade=t=out:st=${Math.max(0, effectiveAudioDur - clip.fadeOut)}:d=${clip.fadeOut}`;
      }
      postFilter += `,volume=${clip.volume}`;
      postFilter += `[${procLabel}]`;
      filterParts.push(postFilter);
    } else {
      let aFilter = `[${inputIdx}:a]atrim=start=${clip.trimStart}:end=${clip.trimEnd},asetpts=PTS-STARTPTS`;
      if (aSpeed !== 1) {
        if (clip.preservePitch !== false) {
          let remaining = aSpeed;
          while (remaining > 2.0) { aFilter += `,atempo=2.0`; remaining /= 2.0; }
          while (remaining < 0.5) { aFilter += `,atempo=0.5`; remaining /= 0.5; }
          aFilter += `,atempo=${remaining.toFixed(4)}`;
        } else {
          aFilter += `,asetrate=44100*${aSpeed},aresample=44100`;
        }
      }
      if (clip.fadeIn && clip.fadeIn > 0) {
        aFilter += `,afade=t=in:st=0:d=${clip.fadeIn}`;
      }
      if (clip.fadeOut && clip.fadeOut > 0) {
        aFilter += `,afade=t=out:st=${Math.max(0, effectiveAudioDur - clip.fadeOut)}:d=${clip.fadeOut}`;
      }
      aFilter += `,volume=${clip.volume}`;
      aFilter += `[${procLabel}]`;
      filterParts.push(aFilter);
    }

    // Position audio using silence concat instead of adelay for reliable timing
    if (audioOffset > 0.001) {
      const silLabel = `asil${i}`;
      filterParts.push(
        `[${procLabel}]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[${procLabel}f]`
      );
      filterParts.push(
        `anullsrc=r=48000:cl=stereo,atrim=0:${audioOffset.toFixed(6)},asetpts=PTS-STARTPTS[${silLabel}]`
      );
      filterParts.push(
        `[${silLabel}][${procLabel}f]concat=n=2:v=0:a=1[${label}]`
      );
    } else {
      filterParts.push(`[${procLabel}]acopy[${label}]`);
    }
    audioOutputs.push(`[${label}]`);
    inputIdx++;
  }

  if (audioOutputs.length > 1) {
    filterParts.push(`${audioOutputs.join("")}amix=inputs=${audioOutputs.length}:duration=longest:normalize=0[aout]`);
  } else if (audioOutputs.length === 1) {
    filterParts.push(`${audioOutputs[0]}acopy[aout]`);
  }

  // Apply overlay filters after video compositing (only for single-track mode;
  // in multi-track mode, overlays are already interleaved by z-order above).
  const overlaySpecs = [...(composition.overlays || [])].sort((a, b) => (a.overlayOrder ?? 0) - (b.overlayOrder ?? 0));
  let overlayTempFiles: string[] = [];

  // If there are overlays but NO video clips, fabricate a color base canvas
  // so the overlays have something to composite onto. Without this the export
  // produces audio-only output (filterComplex contains only [N:a] filters).
  // Duration = longest of any overlay's endTime or any audio clip's end.
  if (!isMultiTrack && overlaySpecs.length > 0 && !videoFinalLabel) {
    let baseDuration = 0;
    for (const o of overlaySpecs) {
      if (o.endTime > baseDuration) baseDuration = o.endTime;
    }
    for (const a of audioClips) {
      const rawDur = a.trimEnd - a.trimStart;
      const effDur = computeEffectiveDuration(rawDur, a.speed || 1, a.speedRampIn || 0, a.speedRampOut || 0);
      const end = (a.offset || 0) + effDur;
      if (end > baseDuration) baseDuration = end;
    }
    if (baseDuration <= 0) baseDuration = 10;
    const baseLabel = "vbase";
    filterParts.push(
      `color=c=black:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${baseDuration.toFixed(4)},format=yuv420p[${baseLabel}]`
    );
    videoFinalLabel = baseLabel;
  }

  if (!isMultiTrack && overlaySpecs.length > 0 && videoFinalLabel) {
    const { prepareOverlays } = await import("./overlayRouter");
    const { specs: renderedSpecs, tempFiles } = await prepareOverlays(overlaySpecs, resolution, frameRate, designResolution);
    overlayTempFiles = tempFiles;

    const { buildOverlayFilters } = await import("./overlayFilters");
    const overlayResult = buildOverlayFilters(renderedSpecs, resolution, videoFinalLabel, frameRate);

    for (let i = 0; i < overlayResult.additionalInputs.length; i++) {
      const input = overlayResult.additionalInputs[i];
      args.push(...input.options, "-i", input.path);
    }
    // Replace placeholders in reverse order so INPUT_10 is replaced before INPUT_1
    for (let i = overlayResult.additionalInputs.length - 1; i >= 0; i--) {
      for (let j = 0; j < overlayResult.filterParts.length; j++) {
        overlayResult.filterParts[j] = overlayResult.filterParts[j].replaceAll(
          `INPUT_${i + 1}`, String(inputIdx + i)
        );
      }
    }

    filterParts.push(...overlayResult.filterParts);
    videoFinalLabel = overlayResult.finalLabel;
  }

  const filterComplex = filterParts.join(";");
  console.log("[export-debug] === COMPOSITION TIMING ===");
  if (isMultiTrack) {
    const sortedTracks = [...videoTracks].sort((a, b) => b.trackOrder - a.trackOrder);
    for (let t = 0; t < sortedTracks.length; t++) {
      console.log(`[export-debug] Track order=${sortedTracks[t].trackOrder} (${t === 0 ? "background" : "foreground"}):`);
      for (let i = 0; i < sortedTracks[t].clips.length; i++) {
        const vc = sortedTracks[t].clips[i];
        console.log(`[export-debug]   clip[${i}]: offset=${vc.offset} trimStart=${vc.trimStart} trimEnd=${vc.trimEnd} chromaKey=${!!vc.chromaKeyEnabled}`);
      }
    }
  } else {
    for (let i = 0; i < videoClips.length; i++) {
      const vc = videoClips[i];
      const dur = videoEffectiveDurs[i];
      console.log(`[export-debug] videoClip[${i}]: offset=${vc.offset} trimStart=${vc.trimStart} trimEnd=${vc.trimEnd} effectiveDur=${dur} speed=${vc.speed || 1}`);
    }
  }
  for (let i = 0; i < audioClips.length; i++) {
    const ac = audioClips[i];
    const aSpeed = ac.speed || 1;
    const aRawDur = ac.trimEnd - ac.trimStart;
    const aDur = computeEffectiveDuration(aRawDur, aSpeed, ac.speedRampIn || 0, ac.speedRampOut || 0);
    const adjOffset = adjustedAudioOffset(ac.offset);
    console.log(`[export-debug] audioClip[${i}]: offset=${ac.offset} adjusted=${adjOffset.toFixed(3)} trimStart=${ac.trimStart} trimEnd=${ac.trimEnd} effectiveDur=${aDur} speed=${aSpeed} silenceGap=${adjOffset.toFixed(3)}s`);
  }
  console.log("[export-debug] filterComplex:", filterComplex);
  args.push("-filter_complex", filterComplex);

  if (videoFinalLabel) args.push("-map", `[${videoFinalLabel}]`);
  if (audioOutputs.length > 0) args.push("-map", "[aout]");

  args.push("-c:v", "libx264", "-preset", "medium", "-crf", String(composition.crf ?? 23));
  // Force 4:2:0 chroma subsampling on the final encode. Without this, the
  // output inherits whatever pixel format won out in the filter graph — which
  // with yuva444p Remotion overlays in play ends up as yuv444p. Social
  // platforms (X, Instagram, YouTube web uploads) reject anything other than
  // yuv420p for H.264, often with misleading errors like "aspect ratio too
  // small".
  args.push("-pix_fmt", "yuv420p");
  if (audioOutputs.length > 0) {
    args.push("-c:a", "aac", "-b:a", "192k");
  }
  args.push(outputPath);

  let result: { success: boolean; error?: string };
  if (onProgress) {
    result = await runFFmpegWithProgress(args, onProgress);
  } else {
    result = await runFFmpeg(args);
  }

  // Clean up temporary overlay PNG files
  const allTempFiles = [...overlayTempFiles, ...overlayTempFilesForCleanup];
  if (allTempFiles.length > 0) {
    const { cleanupOverlayFiles } = await import("./overlayCanvas");
    cleanupOverlayFiles(allTempFiles).catch(() => {});
  }

  return result;
}

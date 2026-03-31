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

export interface TimelineComposition {
  resolution: { width: number; height: number };
  frameRate: number;
  duration: number;
  videoClips: Array<{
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
  }>;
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

export async function composeTimeline(
  composition: TimelineComposition,
  outputPath: string,
  onProgress?: (timeSeconds: number) => void
): Promise<{ success: boolean; error?: string }> {
  const { resolution, frameRate, videoClips, audioClips } = composition;
  const args: string[] = [];

  // Add inputs
  for (const clip of videoClips) {
    args.push("-i", clip.filePath);
  }
  for (const clip of audioClips) {
    args.push("-i", clip.filePath);
  }

  if (videoClips.length === 0 && audioClips.length === 0) {
    return { success: false, error: "No clips to compose" };
  }

  // For single video clip with no audio, overlays, or transitions — simple fast path
  const hasOverlays = (composition.overlays || []).length > 0;
  const hasTransitions = (composition.transitions || []).length > 0;
  if (videoClips.length === 1 && audioClips.length === 0 && !hasOverlays && !hasTransitions) {
    const vc = videoClips[0];
    const simpleArgs = [
      "-i", vc.filePath,
      "-ss", vc.trimStart.toString(),
      "-t", (vc.trimEnd - vc.trimStart).toString(),
      "-vf", `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease,pad=${resolution.width}:${resolution.height}:(ow-iw)/2:(oh-ih)/2`,
      "-r", frameRate.toString(),
      "-c:v", "libx264", "-preset", "medium", "-crf", "23",
      outputPath,
    ];
    if (onProgress) {
      return runFFmpegWithProgress(simpleArgs, onProgress);
    }
    return runFFmpeg(simpleArgs);
  }

  // Build filter complex for multi-clip composition
  const filterParts: string[] = [];
  const videoOutputs: string[] = [];
  const videoEffectiveDurs: number[] = [];
  let inputIdx = 0;

  for (let i = 0; i < videoClips.length; i++) {
    const clip = videoClips[i];
    const label = `v${i}`;
    const speed = clip.speed || 1;
    const ri = clip.speedRampIn || 0;
    const ro = clip.speedRampOut || 0;
    const rawDur = clip.trimEnd - clip.trimStart;
    const effectiveDur = computeEffectiveDuration(rawDur, speed, ri, ro);
    videoEffectiveDurs.push(effectiveDur);

    let vFilter = `[${inputIdx}:v]trim=start=${clip.trimStart}:end=${clip.trimEnd},setpts=PTS-STARTPTS`;

    // Speed adjustment (with optional ramps)
    if (speed !== 1) {
      if (ri > 0 || ro > 0) {
        vFilter += `,setpts=${buildSpeedRampExpr(rawDur, speed, ri, ro)}`;
      } else {
        vFilter += `,setpts=PTS/${speed}`;
      }
    }
    vFilter += `,format=yuv420p`;
    vFilter += `,scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease`;
    vFilter += `,pad=${resolution.width}:${resolution.height}:(ow-iw)/2:(oh-ih)/2`;
    vFilter += `,fps=${frameRate}`;
    // Video fade in/out
    if (clip.fadeIn && clip.fadeIn > 0) {
      vFilter += `,fade=t=in:st=0:d=${clip.fadeIn}`;
    }
    if (clip.fadeOut && clip.fadeOut > 0) {
      vFilter += `,fade=t=out:st=${Math.max(0, effectiveDur - clip.fadeOut)}:d=${clip.fadeOut}`;
    }
    vFilter += `[${label}]`;
    filterParts.push(vFilter);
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
    // Rename final label to vout for downstream compatibility
    if (pipeline.finalLabel !== "vout") {
      filterParts.push(`[${pipeline.finalLabel}]copy[vout]`);
    }
  } else if (videoOutputs.length > 1) {
    // Insert black padding between clips to match timeline offsets (audio uses
    // adelay for absolute positioning; video must match or A/V drifts over time)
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

  // Compute transition-adjusted audio offsets: each xfade shortens the video
  // output by its duration, so audio adelay must be reduced to stay in sync.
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

    if (hasRamp) {
      // Split audio into segments for ramp-in, middle, ramp-out
      // Each segment gets its own atempo chain, then concat
      const segLabels = buildAudioSpeedRampFilters(
        filterParts, inputIdx, i, clip.trimStart, clip.trimEnd, aSpeed, aRi, aRo, clip.preservePitch !== false
      );
      // Concat segments
      const concatLabel = `ac${i}`;
      if (segLabels.length > 1) {
        filterParts.push(`${segLabels.map(l => `[${l}]`).join("")}concat=n=${segLabels.length}:v=0:a=1[${concatLabel}]`);
      } else {
        filterParts.push(`[${segLabels[0]}]acopy[${concatLabel}]`);
      }
      // Apply fades, delay, volume on the concatenated result
      let postFilter = `[${concatLabel}]asetpts=PTS-STARTPTS`;
      if (clip.fadeIn && clip.fadeIn > 0) {
        postFilter += `,afade=t=in:st=0:d=${clip.fadeIn}`;
      }
      if (clip.fadeOut && clip.fadeOut > 0) {
        postFilter += `,afade=t=out:st=${Math.max(0, effectiveAudioDur - clip.fadeOut)}:d=${clip.fadeOut}`;
      }
      postFilter += `,adelay=${Math.round(audioOffset * 1000)}|${Math.round(audioOffset * 1000)}`;
      postFilter += `,volume=${clip.volume}`;
      postFilter += `[${label}]`;
      filterParts.push(postFilter);
    } else {
      let aFilter = `[${inputIdx}:a]atrim=start=${clip.trimStart}:end=${clip.trimEnd},asetpts=PTS-STARTPTS`;
      // Speed adjustment with pitch preservation
      if (aSpeed !== 1) {
        if (clip.preservePitch !== false) {
          // atempo only supports 0.5-2.0, chain for extremes
          let remaining = aSpeed;
          while (remaining > 2.0) { aFilter += `,atempo=2.0`; remaining /= 2.0; }
          while (remaining < 0.5) { aFilter += `,atempo=0.5`; remaining /= 0.5; }
          aFilter += `,atempo=${remaining.toFixed(4)}`;
        } else {
          // Change pitch with speed using asetrate + aresample
          aFilter += `,asetrate=44100*${aSpeed},aresample=44100`;
        }
      }
      // Audio fade in/out
      if (clip.fadeIn && clip.fadeIn > 0) {
        aFilter += `,afade=t=in:st=0:d=${clip.fadeIn}`;
      }
      if (clip.fadeOut && clip.fadeOut > 0) {
        aFilter += `,afade=t=out:st=${Math.max(0, effectiveAudioDur - clip.fadeOut)}:d=${clip.fadeOut}`;
      }
      aFilter += `,adelay=${Math.round(audioOffset * 1000)}|${Math.round(audioOffset * 1000)}`;
      aFilter += `,volume=${clip.volume}`;
      aFilter += `[${label}]`;
      filterParts.push(aFilter);
    }
    audioOutputs.push(`[${label}]`);
    inputIdx++;
  }

  if (audioOutputs.length > 1) {
    filterParts.push(`${audioOutputs.join("")}amix=inputs=${audioOutputs.length}:duration=longest[aout]`);
  } else if (audioOutputs.length === 1) {
    filterParts.push(`${audioOutputs[0]}acopy[aout]`);
  }

  // Apply overlay filters after video concat
  let videoFinalLabel = videoOutputs.length > 0 ? "vout" : "";
  const overlaySpecs = composition.overlays || [];
  let overlayTempFiles: string[] = [];
  if (overlaySpecs.length > 0 && videoFinalLabel) {
    // Pre-render all overlays to transparent PNGs via canvas
    const { preRenderOverlays } = await import("./overlayCanvas");
    const { specs: renderedSpecs, tempFiles } = await preRenderOverlays(overlaySpecs, resolution);
    overlayTempFiles = tempFiles;

    const { buildOverlayFilters } = await import("./overlayFilters");
    const overlayResult = buildOverlayFilters(renderedSpecs, resolution, videoFinalLabel, frameRate);

    // Append overlay image inputs (with per-input options) and fix input references
    for (let i = 0; i < overlayResult.additionalInputs.length; i++) {
      const input = overlayResult.additionalInputs[i];
      args.push(...input.options, "-i", input.path);
      // Fix input indices in filter parts (INPUT_N → actual index)
      for (let j = 0; j < overlayResult.filterParts.length; j++) {
        overlayResult.filterParts[j] = overlayResult.filterParts[j].replace(
          `INPUT_${i + 1}`, String(inputIdx + i)
        );
      }
    }

    filterParts.push(...overlayResult.filterParts);
    videoFinalLabel = overlayResult.finalLabel;
  }

  const filterComplex = filterParts.join(";");
  console.log("[export-debug] === COMPOSITION TIMING ===");
  for (let i = 0; i < videoClips.length; i++) {
    const vc = videoClips[i];
    const dur = videoEffectiveDurs[i];
    console.log(`[export-debug] videoClip[${i}]: offset=${vc.offset} trimStart=${vc.trimStart} trimEnd=${vc.trimEnd} effectiveDur=${dur} speed=${vc.speed || 1}`);
  }
  for (let i = 0; i < audioClips.length; i++) {
    const ac = audioClips[i];
    const aSpeed = ac.speed || 1;
    const aRawDur = ac.trimEnd - ac.trimStart;
    const aDur = computeEffectiveDuration(aRawDur, aSpeed, ac.speedRampIn || 0, ac.speedRampOut || 0);
    const adjOffset = adjustedAudioOffset(ac.offset);
    console.log(`[export-debug] audioClip[${i}]: offset=${ac.offset} adjusted=${adjOffset.toFixed(3)} trimStart=${ac.trimStart} trimEnd=${ac.trimEnd} effectiveDur=${aDur} speed=${aSpeed} adelay=${Math.round(adjOffset * 1000)}ms`);
  }
  console.log("[export-debug] filterComplex:", filterComplex);
  args.push("-filter_complex", filterComplex);

  if (videoFinalLabel) args.push("-map", `[${videoFinalLabel}]`);
  if (audioOutputs.length > 0) args.push("-map", "[aout]");

  args.push("-c:v", "libx264", "-preset", "medium", "-crf", "23");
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
  if (overlayTempFiles.length > 0) {
    const { cleanupOverlayFiles } = await import("./overlayCanvas");
    cleanupOverlayFiles(overlayTempFiles).catch(() => {});
  }

  return result;
}

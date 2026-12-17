import { resolve, dirname, join } from "path";
import { existsSync, mkdirSync, statSync } from "fs";
import { rename, unlink, writeFile } from "fs/promises";
import { newId } from "./nanoid";
import { spawnProcess } from "./compat";
import { debugExport } from "./debugLog";
import { getUploadsDir, getFfmpegPath, getFfprobePath } from "./config";
import { buildZoomFilter, type ZoomRegion } from "./zoomFilters";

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

/**
 * Resolve an image overlay's on-disk path from its stored `properties`.
 *
 * Image overlays reference their file inconsistently: most store a bare
 * filename in `properties.filePath`, but some (e.g. an image added via the
 * asset/book-cover flow) store `properties.src` as an `/api/uploads/<file>`
 * URL instead. Reading only `filePath` left `src`-based overlays with an empty
 * name, so `getFilePath("")` collapsed to the uploads directory itself and the
 * canvas renderer crashed with "Is a directory (os error 21)" on export.
 *
 * Normalize both shapes to an absolute uploads path. Returns undefined when no
 * usable local reference exists (empty, or a remote/data URL) so callers skip
 * the overlay rather than trying to read a directory.
 */
export function resolveOverlayImagePath(props: Record<string, unknown>): string | undefined {
  const ref =
    (typeof props.filePath === "string" && props.filePath) ||
    (typeof props.src === "string" && props.src) ||
    "";
  // Strip the API prefix (and any leading slashes) to recover the bare filename.
  const name = ref.replace(/^\/api\/uploads\//, "").replace(/^\/+/, "");
  // Bail on empty names and remote/data URLs - those aren't files in uploads.
  if (!name || /^[a-z]+:\/\//i.test(name) || name.startsWith("data:")) return undefined;
  return getFilePath(name);
}

export interface MediaInfo {
  duration: number;
  // Video. width/height are DISPLAY dimensions: when the container carries a
  // 90/270 degree rotation (phone footage), the coded frame is sideways and
  // the two are swapped here, matching what the preview shows and what
  // ffmpeg's autorotate feeds the export filter graph.
  width?: number;
  height?: number;
  /** Container display rotation in degrees (0 when absent), normalized to 0/90/180/270. */
  rotation?: number;
  frameRate?: number;
  videoCodec?: string;
  pixFmt?: string;
  hasVideo: boolean;
  // Audio
  sampleRate?: number;
  channels?: number;
  audioCodec?: string;
  hasAudio: boolean;
  format: string;
}

/**
 * Read the container's display rotation for a video stream, as ffprobe reports
 * it: the Display Matrix side data (`rotation`, signed, counter-clockwise
 * positive) on modern builds, or the legacy `rotate` tag (clockwise degrees)
 * on older ones. Only the orientation class matters to callers, so the result
 * is folded to 0/90/180/270 regardless of sign convention.
 */
function readDisplayRotation(stream: any): number {
  let deg: number | null = null;
  const sideData = Array.isArray(stream?.side_data_list) ? stream.side_data_list : [];
  for (const sd of sideData) {
    const r = Number(sd?.rotation);
    if (Number.isFinite(r)) { deg = r; break; }
  }
  if (deg === null && stream?.tags?.rotate !== undefined) {
    const r = Number(stream.tags.rotate);
    if (Number.isFinite(r)) deg = r;
  }
  if (deg === null) return 0;
  const folded = ((Math.round(deg) % 360) + 360) % 360;
  // Snap to the nearest quarter turn; anything else is not a real orientation.
  return (Math.round(folded / 90) * 90) % 360;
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

  const rotation = videoStream ? readDisplayRotation(videoStream) : 0;
  let width = videoStream ? parseInt(videoStream.width) : undefined;
  let height = videoStream ? parseInt(videoStream.height) : undefined;
  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }

  return {
    duration: parseFloat(info.format?.duration || "0"),
    width,
    height,
    rotation: videoStream ? rotation : undefined,
    frameRate,
    videoCodec: videoStream?.codec_name,
    pixFmt: videoStream?.pix_fmt,
    hasVideo: !!videoStream,
    sampleRate: audioStream ? parseInt(audioStream.sample_rate) : undefined,
    channels: audioStream ? parseInt(audioStream.channels) : undefined,
    audioCodec: audioStream?.codec_name,
    hasAudio: !!audioStream,
    format: info.format?.format_name || "unknown",
  };
}

/**
 * Losslessly remux a media file in place to repair a missing/zero container
 * duration. Browser MediaRecorder output (WebM, and some fragmented MP4) ships
 * without a duration written in the container header, so ffprobe reports 0 -
 * which breaks trimming, thumbnails and timeline placement. Remuxing with
 * `-c copy` rewrites the container with a correct duration and regenerated
 * timestamps, without re-encoding (no quality loss). On any failure the
 * original file is left untouched and `false` is returned.
 */
export async function remuxToFixDuration(filePath: string): Promise<boolean> {
  const dot = filePath.lastIndexOf(".");
  const fixedPath = dot >= 0
    ? `${filePath.slice(0, dot)}.fixed${filePath.slice(dot)}`
    : `${filePath}.fixed`;

  const proc = spawnProcess(getFfmpegPath(), [
    "-y", "-fflags", "+genpts", "-i", filePath, "-c", "copy", fixedPath,
  ]);
  await proc.collectStderr(); // drain pipes so the process can exit
  const code = await proc.exited;

  if (code === 0 && existsSync(fixedPath) && statSync(fixedPath).size > 0) {
    await rename(fixedPath, filePath);
    return true;
  }
  try { if (existsSync(fixedPath)) await unlink(fixedPath); } catch {}
  return false;
}

/**
 * Probe a freshly-uploaded file, repairing a missing duration first if needed.
 * Use this for any user-supplied/recorded media so MediaRecorder captures get a
 * usable duration. Falls back to the raw probe result if the remux can't help.
 */
export async function getMediaInfoForUpload(filePath: string): Promise<MediaInfo> {
  let info = await getMediaInfo(filePath);
  const badDuration = !info.duration || !isFinite(info.duration) || info.duration <= 0;
  if (badDuration && (info.hasVideo || info.hasAudio)) {
    const fixed = await remuxToFixDuration(filePath);
    if (fixed) info = await getMediaInfo(filePath);
  }
  return info;
}

/**
 * Normalize a MediaRecorder capture into a clean, seekable H.264 MP4 at
 * `destPath`. Browser recordings (VP8/VP9 WebM, or fragmented MP4) have sparse
 * keyframes and streaming containers that make frame-accurate seeking and
 * multi-input compositing unreliable - which matters a lot for a reaction take
 * that gets sliced into many clips and overlaid. Re-encoding once on ingest
 * fixes both the preview (seek) and the export (per-clip trim + PiP overlay).
 * Returns false if ffmpeg fails (caller should fall back to the original file).
 */
export async function transcodeToH264Mp4(srcPath: string, destPath: string): Promise<boolean> {
  const res = await runFFmpeg([
    "-i", srcPath,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
    // Dense-ish keyframes so trims/seeks land accurately without bloating size.
    "-g", "60",
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart",
    "-y", destPath,
  ]);
  return res.success;
}

/**
 * Downscale a video to fit within maxWidth x maxHeight, preserving aspect ratio
 * and never upscaling (a source already inside the box passes through the
 * encoder at its own size). Used to shrink oversized edit/reference sources
 * before uploading them to ComfyUI, where native-resolution ingest dominates
 * the render time.
 */
export async function scaleVideoToFit(
  srcPath: string,
  destPath: string,
  maxWidth: number,
  maxHeight: number,
): Promise<{ success: boolean; error?: string }> {
  return runFFmpeg([
    "-i", srcPath,
    "-vf", `scale='min(${Math.round(maxWidth)},iw)':'min(${Math.round(maxHeight)},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-g", "60",
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart",
    "-y", destPath,
  ]);
}

/** Codecs the browser preview (Chromium) and our export both handle cleanly. */
function isExportFriendly(info: MediaInfo): boolean {
  const codec = (info.videoCodec || "").toLowerCase();
  const codecOk = codec === "h264" || codec === "avc1";
  // High-bit-depth (10/12-bit) formats break Chromium decode ("Unsupported
  // pixel format") and complicate the filter graph; require 8-bit yuv420p-ish.
  const pf = (info.pixFmt || "").toLowerCase();
  const pixOk = pf === "" || (!/(10|12)(le|be)?$/.test(pf) && !/p010|p012|yuv44|yuv42[20]p1/.test(pf));
  return codecOk && pixOk;
}

/**
 * Make a video file safe for both the preview and the export by re-encoding it
 * to H.264 8-bit in place when its codec/pixel-format isn't universally
 * decodable (e.g. YouTube's VP9/AV1, often 10-bit - which Chromium renders black
 * with "Unsupported pixel format"; iPhone HEVC, whose rotation metadata
 * Chromium applies differently from ffmpeg, so the preview and the export
 * disagree about which way is up). The re-encode bakes any container rotation
 * into the pixels (ffmpeg autorotates on decode), so the output has no
 * orientation metadata left to misread. No-op and cheap for already-friendly
 * files, so it self-caches. Replaces the file atomically (temp + rename).
 * Returns true if it transcoded.
 *
 * Because the file changes in place, any clip/asset rows pointing at it hold
 * stale width/height/codec afterwards: callers with rows to refresh should go
 * through normalizeClipSource (sourceNormalize.ts) rather than calling this
 * directly. Run it on freshly uploaded files BEFORE probing them for metadata.
 */
export async function ensureExportFriendlyVideo(absPath: string): Promise<boolean> {
  if (!existsSync(absPath)) return false;
  let info: MediaInfo;
  try { info = await getMediaInfo(absPath); } catch { return false; }
  if (!info.hasVideo || isExportFriendly(info)) return false;

  const dir = dirname(absPath);
  const tmp = join(dir, `.norm_${newId()}.mp4`);
  const res = await runFFmpeg([
    "-i", absPath,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-g", "60",
    // Keep audio as-is when already AAC, else re-encode; -c:a aac is safe either way.
    "-c:a", "aac", "-b:a", "192k",
    "-movflags", "+faststart",
    "-y", tmp,
  ]);
  if (!res.success || !existsSync(tmp)) {
    await unlink(tmp).catch(() => {});
    return false;
  }
  await rename(tmp, absPath).catch(async (e) => {
    await unlink(tmp).catch(() => {});
    throw e;
  });
  return true;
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

export interface SilenceInterval {
  /** start of the silent region, in source-file seconds */
  start: number;
  /** end of the silent region, in source-file seconds */
  end: number;
  /** end - start */
  duration: number;
}

/**
 * Detect silent regions in a media file's audio using ffmpeg's `silencedetect`
 * filter. Returns intervals in SOURCE-FILE seconds (not clip-relative).
 *
 * This reads the actual waveform, so the boundaries are aligned to the audio -
 * unlike transcript segment timestamps, which routinely drift 100-300ms and
 * cause cuts that clip into speech.
 *
 * @param noiseDb       threshold below which audio counts as silence (dBFS, negative). Default -30.
 * @param minDurationSec minimum length of a silent region to report (seconds). Default 0.5.
 */
export async function detectSilences(
  filePath: string,
  opts?: { noiseDb?: number; minDurationSec?: number },
): Promise<SilenceInterval[]> {
  const noiseDb = opts?.noiseDb ?? -30;
  const minDur = opts?.minDurationSec ?? 0.5;

  const proc = spawnProcess(getFfmpegPath(), [
    "-i", filePath,
    "-af", `silencedetect=noise=${noiseDb}dB:d=${minDur}`,
    "-f", "null",
    "-",
  ]);
  // silencedetect writes its results to stderr.
  const stderr = (await proc.collectStderr()).toString("utf-8");
  await proc.exited;
  return parseSilenceDetectOutput(stderr);
}

/** Parse the `silence_start` / `silence_end` lines ffmpeg's silencedetect emits on stderr. */
export function parseSilenceDetectOutput(stderr: string): SilenceInterval[] {
  const intervals: SilenceInterval[] = [];
  let pendingStart: number | null = null;
  for (const line of stderr.split("\n")) {
    const startM = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (startM) {
      pendingStart = Math.max(0, parseFloat(startM[1]));
      continue;
    }
    const endM = line.match(/silence_end:\s*(-?[\d.]+)/);
    if (endM) {
      const end = parseFloat(endM[1]);
      const durM = line.match(/silence_duration:\s*([\d.]+)/);
      const start = pendingStart ?? (durM ? end - parseFloat(durM[1]) : end);
      intervals.push({
        start: Math.max(0, start),
        end,
        duration: durM ? parseFloat(durM[1]) : Math.max(0, end - start),
      });
      pendingStart = null;
    }
  }
  return intervals;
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

/**
 * Drop the last N video frames and write the result to outputPath. Used to
 * strip the trailing garbage frames that many video-language models emit at
 * the tail of every generation. Re-encodes (with a near-lossless preset) so
 * the cut is frame-accurate rather than keyframe-aligned.
 */
export async function trimLastFrames(
  inputPath: string,
  outputPath: string,
  framesToCut: number,
): Promise<{ success: boolean; error?: string }> {
  if (framesToCut <= 0) {
    return { success: false, error: "framesToCut must be > 0" };
  }
  const info = await getMediaInfo(inputPath);
  if (!info.hasVideo || !info.frameRate) {
    return { success: false, error: "Input has no video stream or frame rate" };
  }
  const totalFrames = Math.round(info.duration * info.frameRate);
  const targetFrames = totalFrames - framesToCut;
  if (targetFrames <= 0) {
    return { success: false, error: `framesToCut (${framesToCut}) >= total frames (${totalFrames})` };
  }
  const ext = (inputPath.split(".").pop() || "mp4").toLowerCase();
  const videoCodec = ext === "webm" ? "libvpx-vp9" : "libx264";
  const args: string[] = [
    "-i", inputPath,
    "-frames:v", targetFrames.toString(),
    "-c:v", videoCodec,
  ];
  if (videoCodec === "libx264") {
    args.push("-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p");
  } else {
    args.push("-b:v", "0", "-crf", "30");
  }
  if (info.hasAudio) args.push("-c:a", "copy");
  args.push(outputPath);
  return runFFmpeg(args);
}

/**
 * Extract the LAST N video frames into their own short clip. The continuity
 * counterpart to trimLastFrames: where that strips a generation's garbage tail,
 * this preserves a shot's real tail so the NEXT generation can condition on its
 * motion (a reference-to-video <Video N> reference). Re-encodes for a
 * frame-accurate cut and DROPS AUDIO - the slice is a motion/camera reference,
 * and carrying the previous shot's audio tail would hand the model a second,
 * conflicting audio reference it was never told about.
 *
 * `endTime` bounds the slice for trimmed timeline clips (the tail of a split
 * clip ends at its trimEnd, not at the source file's end); defaults to the full
 * file duration.
 */
export async function extractTailFrames(
  inputPath: string,
  outputPath: string,
  frameCount: number,
  endTime?: number,
): Promise<{ success: boolean; error?: string; startTime?: number; duration?: number; frameRate?: number }> {
  if (frameCount <= 0) {
    return { success: false, error: "frameCount must be > 0" };
  }
  const info = await getMediaInfo(inputPath);
  if (!info.hasVideo || !info.frameRate) {
    return { success: false, error: "Input has no video stream or frame rate" };
  }
  const end = Math.min(endTime ?? info.duration, info.duration);
  const tailSeconds = frameCount / info.frameRate;
  if (tailSeconds >= end) {
    return {
      success: false,
      error: `frameCount (${frameCount}) covers the whole video (${Math.round(end * info.frameRate)} frames to ${end.toFixed(2)}s) - use the source directly instead of slicing`,
    };
  }
  const startTime = end - tailSeconds;
  const ext = (outputPath.split(".").pop() || "mp4").toLowerCase();
  const videoCodec = ext === "webm" ? "libvpx-vp9" : "libx264";
  // -ss AFTER -i decodes from the start of the file: slower than an input seek
  // but frame-accurate regardless of keyframe placement, and tails are short
  // so the extra decode is bounded by the source length, not the output's.
  const args: string[] = [
    "-i", inputPath,
    "-ss", startTime.toFixed(6),
    "-frames:v", frameCount.toString(),
    "-an",
    "-c:v", videoCodec,
  ];
  if (videoCodec === "libx264") {
    args.push("-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p");
  } else {
    args.push("-b:v", "0", "-crf", "30");
  }
  args.push(outputPath);
  const result = await runFFmpeg(args);
  if (!result.success) return result;
  return { success: true, startTime, duration: tailSeconds, frameRate: info.frameRate };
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

/**
 * Map a position on the UI/authoring timeline to its position in the RENDERED
 * output, accounting for xfade-induced timeline compression.
 *
 * Each xfade between two video clips overlaps them by `duration` seconds, so the
 * concatenated video is that much shorter than the sum of clip durations. Any
 * element authored against the original (unjoined) timeline - audio clips,
 * graphic overlays, and the black base-canvas length - must be pulled forward by
 * the cumulative overlap to stay in sync. Otherwise long timelines drift by the
 * sum of every transition (e.g. 23 xfades averaging 1s each = elements ~23s late
 * by the finale), and the base canvas overshoots the real video by that amount,
 * leaving a black tail where audio plays but no clip frames remain.
 *
 * This is the single source of truth for the UI→rendered time mapping; every
 * caller that places something on the output timeline must route through it so
 * the representations cannot diverge.
 *
 * Caller is responsible for passing offsets/transitions/durations that are all
 * indexed against the SAME reference track (in multi-track mode that means the
 * background track, since `videoEffectiveDurs` is populated from it). Mixing a
 * flat cross-track offsets list with a single-track durations array produces
 * NaN; the function defends against that by falling back to `timelineOffset`.
 */
export function computeRenderedTimelineOffset(
  timelineOffset: number,
  opts: {
    videoTransitions: Array<{ clipAIndex: number; clipBIndex: number; type: string; duration: number }>;
    videoClipOffsets: number[];
    videoEffectiveDurs: number[];
  }
): number {
  if (!opts.videoTransitions.length || opts.videoClipOffsets.length <= 1) return timelineOffset;

  const transMap = new Map<number, typeof opts.videoTransitions[0]>();
  for (const t of opts.videoTransitions) transMap.set(t.clipAIndex, t);

  // Shift = (natural back-to-back position of clip i) - (clip i's UI offset) + (cumulative xfade).
  // When the user leaves clips back-to-back, the UI offset matches the natural position and shift
  // grows by transition.duration each xfade - same behavior as the original (back-to-back-only) logic.
  // When the user manually staggers clip B leftward by `s` seconds to create the visual overlap,
  // the UI is already `s` seconds shorter; subtracting `s` from the shift avoids double-pulling
  // audio forward.
  let shift = 0;
  let naturalPos = opts.videoEffectiveDurs[0]; // natural start of clip 1, etc.
  let cumXfade = 0;
  for (let i = 1; i < opts.videoClipOffsets.length; i++) {
    const trans = transMap.get(i - 1);
    if (trans) {
      const dur = Math.min(trans.duration, naturalPos * 0.9, opts.videoEffectiveDurs[i] * 0.9);
      cumXfade += dur;
    }
    if (opts.videoClipOffsets[i] <= timelineOffset + 0.01) {
      shift = cumXfade - (naturalPos - opts.videoClipOffsets[i]);
    }
    naturalPos += opts.videoEffectiveDurs[i];
  }
  const adjusted = timelineOffset - Math.max(0, shift);
  return Number.isFinite(adjusted) ? Math.max(0, adjusted) : timelineOffset;
}

/**
 * Audio-specific alias kept for back-compat. The mapping is general (audio,
 * overlays, base-canvas length) - prefer `computeRenderedTimelineOffset`.
 */
export const computeAdjustedAudioOffset = computeRenderedTimelineOffset;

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
  // Orientation fixes and reverse playback
  flipH?: boolean;   // mirror horizontally
  flipV?: boolean;   // flip vertically
  rotation?: number; // clockwise degrees: 0 | 90 | 180 | 270
  reverse?: boolean; // play video backwards (audio chain is untouched, so audio stays forward)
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
  // Zoom-cut regions (post-speed-ramp clip-output time). See infographics/zoom.ts.
  zooms?: ZoomRegion[];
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

  // Reverse the trimmed segment before any speed/fade work so those still act
  // on output time. The audio chain is built separately and never reversed,
  // which keeps the sound playing forward under reversed picture. Note
  // ffmpeg's reverse filter buffers the whole trimmed segment in memory.
  if (clip.reverse) {
    vFilter += `,reverse,setpts=PTS-STARTPTS`;
  }

  // Speed adjustment (with optional ramps)
  if (speed !== 1) {
    if (ri > 0 || ro > 0) {
      vFilter += `,setpts=${buildSpeedRampExpr(rawDur, speed, ri, ro)}`;
    } else {
      vFilter += `,setpts=PTS/${speed}`;
    }
  }

  // Orientation fixes happen in source pixels, before scale/pad normalizes
  // the aspect, so a 90/270 rotation lands letterboxed like any other source
  // with a sideways aspect ratio. Flips apply before rotation, matching the
  // CSS transform composition in the preview.
  if (clip.flipH) vFilter += `,hflip`;
  if (clip.flipV) vFilter += `,vflip`;
  const rotation = (((clip.rotation || 0) % 360) + 360) % 360;
  if (rotation === 90) vFilter += `,transpose=1`;
  else if (rotation === 180) vFilter += `,hflip,vflip`;
  else if (rotation === 270) vFilter += `,transpose=2`;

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

  // Zoom regions (fixed or tracked) resample the clip at source resolution,
  // before it is scaled to the output, so zoomed pixels keep the source's
  // detail. The filter looks frames up by index, so it needs the stream at
  // the output frame rate first; the later fps= then passes frames through.
  const zoomFrag = buildZoomFilter(clip.zooms, frameRate, effectiveDur);
  if (zoomFrag) {
    vFilter += `,fps=${frameRate}${zoomFrag}`;
    debugExport(`[zoom-export] clip ${label}: applying ${clip.zooms?.length ?? 0} zoom region(s), filter length=${zoomFrag.length} chars`);
  } else {
    debugExport(`[zoom-export] clip ${label}: NO zoom (zooms=${JSON.stringify(clip.zooms?.map((z) => ({ s: z.startTime, e: z.endTime, sc: z.scale })))})`);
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
    vFilter += `,fps=${frameRate},setsar=1`;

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
      `color=black@0:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${effectiveDur.toFixed(4)},format=yuva420p,setsar=1[${canvasBgLabel}]`
    );

    // Overlay clip onto canvas - negative x/y clips the video at frame edges.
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

  // setsar=1: scale's aspect-preserving rounding (e.g. 1184x800 -> 1598x1080)
  // leaves a SAR like 3996:3995, and color= gap sources have none (0:1).
  // concat rejects mismatched SARs, so stamp square pixels on every segment.
  vFilter += `,fps=${frameRate},setsar=1`;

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
 * Concat a track's processed clip streams left to right, padding positive
 * gaps with blank frames and resolving overlaps the way the preview does:
 * the earlier clip keeps playing through the overlap and the later clip
 * enters mid-way, so the later clip's hidden head is trimmed off before the
 * concat. Concatenating the full later clip instead (the old behavior, which
 * silently ignored the negative gap) pushed its picture, and the whole rest
 * of the track, late by the overlap while the audio mix stayed at true
 * timeline offsets: the classic "overlapped clips drift out of sync after
 * export" bug.
 * Returns the concatenated stream's length on the output timeline.
 */
function buildGapAwareConcat(
  clips: VideoClipSpec[],
  videoOutputs: string[],
  effectiveDurs: number[],
  filterParts: string[],
  labelPrefix: string,
  outputLabel: string,
  resolution: { width: number; height: number },
  frameRate: number,
  hasAlpha: boolean,
): number {
  const concatParts: string[] = [];
  let concatPos = 0;
  let gapIdx = 0;
  const fmt = hasAlpha ? "yuva420p" : "yuv420p";
  const gapColor = hasAlpha ? "black@0" : "black";
  for (let i = 0; i < clips.length; i++) {
    const gap = clips[i].offset - concatPos;
    if (gap > 0.01) {
      const gapLabel = `${labelPrefix}gap${gapIdx++}`;
      filterParts.push(
        `color=c=${gapColor}:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${gap.toFixed(4)},format=${fmt},setsar=1[${gapLabel}]`
      );
      concatParts.push(`[${gapLabel}]`);
      concatPos += gap;
    }
    let clipPart = videoOutputs[i];
    let clipDur = effectiveDurs[i];
    const overlap = concatPos - clips[i].offset;
    if (overlap > 0.01) {
      if (overlap >= clipDur - 0.01) {
        // Entirely hidden behind the previous clip: contributes no picture
        // (its audio still plays via amix). Consume the dangling label - an
        // unconnected filter output is a hard FFmpeg error.
        filterParts.push(`${clipPart}nullsink`);
        continue;
      }
      const ovLabel = `${labelPrefix}ov${i}`;
      filterParts.push(
        `${clipPart}trim=start=${overlap.toFixed(4)},setpts=PTS-STARTPTS[${ovLabel}]`
      );
      clipPart = `[${ovLabel}]`;
      clipDur -= overlap;
    }
    concatParts.push(clipPart);
    concatPos += clipDur;
  }
  if (concatParts.length === 1) {
    filterParts.push(`${concatParts[0]}copy[${outputLabel}]`);
  } else {
    filterParts.push(`${concatParts.join("")}concat=n=${concatParts.length}:v=1:a=0[${outputLabel}]`);
  }
  return concatPos;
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
): Promise<{ inputCount: number; effectiveDurs: number[]; trackDuration: number }> {
  const videoOutputs: string[] = [];
  const effectiveDurs: number[] = [];
  // The length of this track's composited stream on the OUTPUT timeline. With
  // xfade transitions this is shorter than the sum of clip durations (each
  // transition overlaps its two clips), so it must come from the same code that
  // emits the filter - never recomputed from raw clip offsets, which is how the
  // base canvas used to overshoot and leave a black tail.
  let trackDuration = 0;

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
    const clipInfos = clips.map((_c, i) => ({
      label: `${trackPrefix}v${i}`,
      effectiveDuration: effectiveDurs[i],
    }));
    const pipeline = buildTransitionPipeline(clipInfos, transitions);
    filterParts.push(...pipeline.filterParts);
    if (pipeline.finalLabel !== outputLabel) {
      filterParts.push(`[${pipeline.finalLabel}]copy[${outputLabel}]`);
    }
    trackDuration = pipeline.totalDuration;
  } else if (videoOutputs.length > 1) {
    // Concat with gap padding and overlap trimming (see buildGapAwareConcat)
    trackDuration = buildGapAwareConcat(
      clips, videoOutputs, effectiveDurs, filterParts,
      trackPrefix, outputLabel, resolution, frameRate, hasAlpha,
    );
  } else if (videoOutputs.length === 1) {
    // A lone clip must still honor its offset - otherwise a sparse track with a
    // single clip (e.g. a reaction Source track covering one source span) renders
    // the clip at t=0 and shows black during its actual span. Prepend a gap to
    // place it at its offset, mirroring the multi-clip concat path above.
    const off = clips[0].offset;
    if (off > 0.01) {
      const fmt = hasAlpha ? "yuva420p" : "yuv420p";
      const gapColor = hasAlpha ? "black@0" : "black";
      const gapLabel = `${trackPrefix}gap0`;
      filterParts.push(
        `color=c=${gapColor}:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${off.toFixed(4)},format=${fmt},setsar=1[${gapLabel}]`
      );
      filterParts.push(`[${gapLabel}]${videoOutputs[0]}concat=n=2:v=1:a=0[${outputLabel}]`);
      trackDuration = off + effectiveDurs[0];
    } else {
      filterParts.push(`${videoOutputs[0]}copy[${outputLabel}]`);
      trackDuration = effectiveDurs[0];
    }
  }

  return { inputCount: clips.length, effectiveDurs, trackDuration };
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

  // For single video clip with no audio, overlays, or transitions - simple fast path
  const hasOverlays = (composition.overlays || []).length > 0;
  const hasTransitions = (composition.transitions || []).length > 0;
  const hasClipTransform = !!(videoClips[0]?.flipH || videoClips[0]?.flipV || videoClips[0]?.rotation || videoClips[0]?.reverse);
  // Zoom regions need the full per-clip filter chain, so they rule out the fast path too.
  const hasZooms = (videoClips[0]?.zooms?.length ?? 0) > 0;
  if (!isMultiTrack && videoClips.length === 1 && audioClips.length === 0 && !hasOverlays && !hasTransitions && !videoClips[0].chromaKeyEnabled && !hasClipTransform && !hasZooms) {
    const vc = videoClips[0];
    const simpleArgs = [
      "-i", vc.filePath,
      "-ss", vc.trimStart.toString(),
      "-t", (vc.trimEnd - vc.trimStart).toString(),
      "-vf", `scale=${resolution.width}:${resolution.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=max(${resolution.width}\\,iw):max(${resolution.height}\\,ih):(ow-iw)/2:(oh-ih)/2`,
      "-r", frameRate.toString(),
      "-c:v", "libx264", "-preset", "medium", "-crf", String(composition.crf ?? 23),
      // Force 4:2:0 chroma subsampling on the final encode. Without this, the
      // output inherits whatever pixel format won out in the filter graph -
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
  // Composited (xfade-compressed) length of the single-track video stream; set
  // by whichever branch emits the filter, consumed by the base-canvas sizing.
  let videoCompositedDuration = 0;

  // Pick the reference track for the UI→rendered time mapping. In multi-track
  // mode, videoEffectiveDurs holds the background (highest trackOrder) track's
  // durations - its xfade chain is what the viewer sees during scene changes, so
  // audio, overlays, and the base-canvas length must all align against that
  // track's compressed timeline. Using composition.videoClips/transitions (the
  // legacy flat mirror across all tracks) would mismatch indexes against
  // videoEffectiveDurs and fall through the NaN guard, leaving elements
  // uncompressed (drifts by the cumulative xfade overlap on long timelines).
  //
  // Declared here (before the video filters are built) so the multi-track base
  // canvas can route through `toRendered`. The closure captures videoEffectiveDurs
  // by reference; it is only CALLED after Phase 1 has populated that array.
  const sortedVideoTracks = isMultiTrack
    ? [...(videoTracks!)].sort((a, b) => b.trackOrder - a.trackOrder)
    : null;
  const refTrack = sortedVideoTracks?.[0] ?? null;
  const refTransitions = refTrack
    ? (refTrack.transitions || [])
    : (composition.transitions || []);
  const refClipOffsets = refTrack
    ? refTrack.clips.map((c) => c.offset)
    : videoClips.map((c) => c.offset);

  // Single source of truth for "where does UI time t land in the output".
  function toRendered(timelineOffset: number): number {
    return computeRenderedTimelineOffset(timelineOffset, {
      videoTransitions: refTransitions,
      videoClipOffsets: refClipOffsets,
      videoEffectiveDurs,
    });
  }
  // Back-compat alias for existing audio call sites.
  const adjustedAudioOffset = toRendered;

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
    // Composited (xfade-compressed) length of each video track, as reported by
    // the builder that actually emits the filter - the authority for base length.
    const trackDurations: number[] = [];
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
      trackDurations.push(result.trackDuration);
      videoTrackLabels.set(layer.trackOrder, trackLabel);
      vtIdx++;
    }

    // Phase 2: Composite all layers in z-order (background → foreground)
    // Size the base canvas to the longest element ON THE RENDERED TIMELINE. Video
    // tracks contribute their composited (xfade-compressed) length from Phase 1;
    // overlays and audio are authored in UI time, so they pass through `toRendered`
    // (the same mapping audio placement uses). Recomputing video ends from raw
    // `offset + effectiveDuration` here - the old behavior - overshot the real
    // video by the cumulative xfade overlap and left a black, audio-only tail.
    // Base canvas = the longest element on the rendered timeline. Start at 0 and
    // fall back to a small floor only when nothing is placed - a hardcoded 10s
    // floor here padded every sub-10s render (short stitches/reactions) with a
    // black tail.
    let maxDuration = 0;
    for (const d of trackDurations) {
      if (d > maxDuration) maxDuration = d;
    }
    for (const layer of layers) {
      if (layer.type === "graphics") {
        for (const o of layer.overlays) {
          const end = toRendered(o.endTime);
          if (end > maxDuration) maxDuration = end;
        }
      }
    }
    for (const a of audioClips) {
      const effDur = computeEffectiveDuration(
        a.trimEnd - a.trimStart, a.speed || 1, a.speedRampIn || 0, a.speedRampOut || 0
      );
      if (effDur <= 0) continue;
      const end = toRendered(a.offset || 0) + effDur;
      if (end > maxDuration) maxDuration = end;
    }
    if (maxDuration <= 0) maxDuration = 10; // nothing placed - avoid a zero-length canvas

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

    // Always composite onto a full-length (maxDuration) black base canvas. If we
    // instead let the first (background) video track BE the base, the overlay
    // chain inherits that track's duration (overlay output follows its main
    // input) - so when a foreground track outlasts the background one the export
    // is truncated to the background track's end. That's exactly the reaction PiP
    // case: the full-span webcam/commentary track sits ABOVE a Source track that
    // only appears while a clip plays, so using Source as the base would stop the
    // export when the source ends (and drop the foreground PiP). A full-length
    // base also lets graphics/overlays extend past the last video frame.
    ensureBaseCanvas();

    for (let l = 0; l < layers.length; l++) {
      const layer = layers[l];

      if (layer.type === "video") {
        const trackLabel = videoTrackLabels.get(layer.trackOrder)!;
        if (currentLabel === "") {
          // First (background) layer - use directly as base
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

        // Overlays are authored in UI time; map their placement onto the
        // compressed rendered timeline so they stay aligned with the video
        // (the render already used the original times - only placement shifts).
        const placedSpecs = renderedSpecs.map((s) => ({
          ...s,
          startTime: toRendered(s.startTime),
          endTime: toRendered(s.endTime),
        }));

        const { buildOverlayFilters } = await import("./overlayFilters");
        const overlayResult = buildOverlayFilters(placedSpecs, resolution, currentLabel, frameRate);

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
      videoCompositedDuration = pipeline.totalDuration;
    } else if (videoOutputs.length > 1) {
      // Concat with gap padding and overlap trimming (see buildGapAwareConcat)
      videoCompositedDuration = buildGapAwareConcat(
        videoClips, videoOutputs, videoEffectiveDurs, filterParts,
        "v", "vout", resolution, frameRate, false,
      );
    } else if (videoOutputs.length === 1) {
      filterParts.push(`${videoOutputs[0]}copy[vout]`);
      videoCompositedDuration = videoEffectiveDurs[0];
    }

    videoFinalLabel = videoOutputs.length > 0 ? "vout" : "";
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

    // A clip trimmed down to zero (trimStart === trimEnd) produces no samples.
    // Including it in amix does one of two things, both bad: with offset === 0
    // the [a${i}] label is a literal 0-frame stream and amix aborts ("Stream
    // has no frames"); with offset > 0 it contributes 0 mixable signal but
    // still leaves an extra `-i` input the filter graph references. Skipping
    // entirely is correct - the silence is irrelevant to the mix anyway.
    if (effectiveAudioDur <= 0) {
      debugExport(`[export-debug] skipping audioClip[${i}] - zero effective duration`);
      inputIdx++;
      continue;
    }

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

  // If there are overlays, fabricate a color base canvas long enough to cover
  // every overlay/audio/video endpoint, then composite the existing video
  // (if any) onto it. Without this:
  //  - With NO video clips: filterComplex would contain only [N:a] filters
  //    and produce audio-only output.
  //  - With video clips shorter than an overlay: ffmpeg's overlay filter
  //    follows the main input's duration, so a motion graphic at the end of
  //    the timeline gets truncated to the last video frame.
  if (!isMultiTrack && overlaySpecs.length > 0) {
    // Size to the longest element on the RENDERED timeline. Video contributes its
    // composited (xfade-compressed) length; overlays and audio are authored in UI
    // time and pass through `toRendered`. The video used to be measured from raw
    // `offset + effectiveDuration`, which overshot the composited stream by the
    // cumulative xfade overlap and left a black, audio-only tail at the end.
    let baseDuration = videoCompositedDuration;
    for (const o of overlaySpecs) {
      const end = toRendered(o.endTime);
      if (end > baseDuration) baseDuration = end;
    }
    for (const a of audioClips) {
      const rawDur = a.trimEnd - a.trimStart;
      const effDur = computeEffectiveDuration(rawDur, a.speed || 1, a.speedRampIn || 0, a.speedRampOut || 0);
      const end = toRendered(a.offset || 0) + effDur;
      if (end > baseDuration) baseDuration = end;
    }
    if (baseDuration <= 0) baseDuration = 10;
    const baseLabel = "vbase";
    filterParts.push(
      `color=c=black:s=${resolution.width}x${resolution.height}:r=${frameRate}:d=${baseDuration.toFixed(4)},format=yuv420p[${baseLabel}]`
    );
    if (videoFinalLabel) {
      filterParts.push(
        `[${baseLabel}][${videoFinalLabel}]overlay=0:0:format=auto:eof_action=pass:shortest=0[vbasecomp]`
      );
      videoFinalLabel = "vbasecomp";
    } else {
      videoFinalLabel = baseLabel;
    }
  }

  if (!isMultiTrack && overlaySpecs.length > 0 && videoFinalLabel) {
    const { prepareOverlays } = await import("./overlayRouter");
    const { specs: renderedSpecs, tempFiles } = await prepareOverlays(overlaySpecs, resolution, frameRate, designResolution);
    overlayTempFiles = tempFiles;

    // Map overlay placement onto the compressed rendered timeline so overlays
    // stay aligned with the xfade-shortened video (render used original times).
    const placedSpecs = renderedSpecs.map((s) => ({
      ...s,
      startTime: toRendered(s.startTime),
      endTime: toRendered(s.endTime),
    }));

    const { buildOverlayFilters } = await import("./overlayFilters");
    const overlayResult = buildOverlayFilters(placedSpecs, resolution, videoFinalLabel, frameRate);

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
  debugExport("[export-debug] === COMPOSITION TIMING ===");
  if (isMultiTrack) {
    const sortedTracks = [...videoTracks].sort((a, b) => b.trackOrder - a.trackOrder);
    for (let t = 0; t < sortedTracks.length; t++) {
      debugExport(`[export-debug] Track order=${sortedTracks[t].trackOrder} (${t === 0 ? "background" : "foreground"}):`);
      for (let i = 0; i < sortedTracks[t].clips.length; i++) {
        const vc = sortedTracks[t].clips[i];
        debugExport(`[export-debug]   clip[${i}]: offset=${vc.offset} trimStart=${vc.trimStart} trimEnd=${vc.trimEnd} chromaKey=${!!vc.chromaKeyEnabled}`);
      }
    }
  } else {
    for (let i = 0; i < videoClips.length; i++) {
      const vc = videoClips[i];
      const dur = videoEffectiveDurs[i];
      debugExport(`[export-debug] videoClip[${i}]: offset=${vc.offset} trimStart=${vc.trimStart} trimEnd=${vc.trimEnd} effectiveDur=${dur} speed=${vc.speed || 1}`);
    }
  }
  for (let i = 0; i < audioClips.length; i++) {
    const ac = audioClips[i];
    const aSpeed = ac.speed || 1;
    const aRawDur = ac.trimEnd - ac.trimStart;
    const aDur = computeEffectiveDuration(aRawDur, aSpeed, ac.speedRampIn || 0, ac.speedRampOut || 0);
    const adjOffset = adjustedAudioOffset(ac.offset);
    debugExport(`[export-debug] audioClip[${i}]: offset=${ac.offset} adjusted=${adjOffset.toFixed(3)} trimStart=${ac.trimStart} trimEnd=${ac.trimEnd} effectiveDur=${aDur} speed=${aSpeed} silenceGap=${adjOffset.toFixed(3)}s`);
  }
  debugExport("[export-debug] filterComplex:", filterComplex);
  // Long tracked zooms carry a per-frame lookup table, which can push the
  // graph past the OS argument-size limit. Past a safe size, hand it to
  // ffmpeg as a file. -filter_complex_script is the spelling the bundled
  // ffmpeg 6 understands; newer builds still accept it.
  let filterScriptPath: string | null = null;
  if (filterComplex.length > 100_000) {
    filterScriptPath = `${outputPath}.filtergraph.txt`;
    await writeFile(filterScriptPath, filterComplex);
    args.push("-filter_complex_script", filterScriptPath);
  } else {
    args.push("-filter_complex", filterComplex);
  }

  if (videoFinalLabel) args.push("-map", `[${videoFinalLabel}]`);
  if (audioOutputs.length > 0) args.push("-map", "[aout]");

  args.push("-c:v", "libx264", "-preset", "medium", "-crf", String(composition.crf ?? 23));
  // Force 4:2:0 chroma subsampling on the final encode. Without this, the
  // output inherits whatever pixel format won out in the filter graph - which
  // with yuva444p Remotion overlays in play ends up as yuv444p. Social
  // platforms (X, Instagram, YouTube web uploads) reject anything other than
  // yuv420p for H.264, often with misleading errors like "aspect ratio too
  // small".
  args.push("-pix_fmt", "yuv420p");
  if (audioOutputs.length > 0) {
    args.push("-c:a", "aac", "-b:a", "192k");
  }
  args.push(outputPath);

  // Log the full ffmpeg invocation so a failed export can be reproduced from a
  // shell. Without this, all we have is the filterComplex; the surrounding
  // -map / -c:v / -pix_fmt / output args matter just as much when ffmpeg
  // rejects a graph.
  debugExport("[export-debug] ffmpeg argv:", JSON.stringify(args));

  let result: { success: boolean; error?: string };
  if (onProgress) {
    result = await runFFmpegWithProgress(args, onProgress);
  } else {
    result = await runFFmpeg(args);
  }
  if (filterScriptPath) await unlink(filterScriptPath).catch(() => {});
  if (!result.success) {
    console.error(
      "[export-debug] ffmpeg FAILED. Last 4KB of stderr:\n" +
        (result.error ?? "(empty)").slice(-4096),
    );
  }

  // Clean up temporary overlay PNG files
  const allTempFiles = [...overlayTempFiles, ...overlayTempFilesForCleanup];
  if (allTempFiles.length > 0) {
    const { cleanupOverlayFiles } = await import("./overlayCanvas");
    cleanupOverlayFiles(allTempFiles).catch(() => {});
  }

  return result;
}

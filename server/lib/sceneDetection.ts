import { resolve } from "path";
import { existsSync, mkdirSync, statSync } from "fs";
import { spawnProcess } from "./compat";
import { getFfmpegPath } from "./config";
import { getUploadsDir } from "./config";
import { runFFmpeg } from "./video";

function getSceneFrameDir(): string {
  const dir = resolve(getUploadsDir(), ".scenes");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Detect scene changes in a video file using FFmpeg's scene detection filter.
 * Returns an array of timestamps (in seconds) where scene changes occur.
 */
export async function detectScenes(filePath: string, threshold: number = 0.3): Promise<number[]> {
  const proc = spawnProcess(getFfmpegPath(), [
    "-i", filePath,
    "-vf", `select='gt(scene,${threshold})',showinfo`,
    "-vsync", "vfr",
    "-f", "null",
    "-",
  ]);

  const { stderr } = await proc.collectBoth();
  await proc.exited;

  const output = stderr.toString("utf-8");
  const timestamps: number[] = [];

  // Parse showinfo output for pts_time values
  const lines = output.split("\n");
  for (const line of lines) {
    const match = line.match(/pts_time:\s*([\d.]+)/);
    if (match) {
      const time = parseFloat(match[1]);
      if (!isNaN(time) && time > 0) {
        timestamps.push(Math.round(time * 100) / 100);
      }
    }
  }

  // Always include time 0 as the first scene
  if (timestamps.length === 0 || timestamps[0] > 0.5) {
    timestamps.unshift(0);
  }

  return timestamps;
}

/**
 * Extract a single frame from a video at a specific timestamp.
 *
 * Uses *accurate* seek (`-i` before `-ss`) so the seek is frame-accurate
 * regardless of keyframe layout — fast seek (`-ss` before `-i`) silently
 * produced empty output near the end of ComfyUI-generated clips whose only
 * keyframe is near the start. On empty output (which still happens when a
 * container reports a duration slightly past its decodable range, as some
 * VHS_VideoCombine outputs do), retry with progressively larger backoffs
 * before giving up.
 */
export async function extractFrameAtTime(
  filePath: string,
  time: number,
  outputPath: string
): Promise<{ success: boolean; error?: string }> {
  const tryAt = async (t: number) => {
    const r = await runFFmpeg([
      "-i", filePath,
      "-ss", Math.max(0, t).toString(),
      "-frames:v", "1",
      "-q:v", "2",
      outputPath,
    ]);
    if (!r.success) return r;
    if (!existsSync(outputPath) || statSync(outputPath).size === 0) {
      return { success: false, error: "ffmpeg produced no output" };
    }
    return { success: true };
  };

  let result = await tryAt(time);
  if (result.success) return result;

  // Retry slightly earlier — encoders sometimes report a duration that's
  // a frame or two past the actual decodable range.
  for (const backoff of [0.1, 0.5, 1.0]) {
    if (time - backoff < 0) break;
    result = await tryAt(time - backoff);
    if (result.success) return result;
  }

  return { success: false, error: result.error || "Frame extraction produced no output" };
}

/**
 * Run full scene detection pipeline for a clip:
 * 1. Detect scene change timestamps
 * 2. Extract a key frame at each scene boundary
 * Returns array of { time, frameFilePath }
 */
export async function extractSceneFrames(
  clipId: string,
  filePath: string,
  threshold: number = 0.3,
  maxScenes: number = 50,
): Promise<Array<{ time: number; frameFilePath: string }>> {
  const scenes = await detectScenes(filePath, threshold);

  // Limit to avoid processing too many frames
  const limitedScenes = scenes.slice(0, maxScenes);

  const sceneDir = resolve(getSceneFrameDir(), clipId);
  if (!existsSync(sceneDir)) mkdirSync(sceneDir, { recursive: true });

  const results: Array<{ time: number; frameFilePath: string }> = [];

  for (let i = 0; i < limitedScenes.length; i++) {
    const time = limitedScenes[i];
    const frameName = `scene_${i}_${time.toFixed(2).replace(".", "_")}.jpg`;
    const framePath = resolve(sceneDir, frameName);
    const storedPath = `.scenes/${clipId}/${frameName}`;

    const result = await extractFrameAtTime(filePath, time, framePath);
    if (result.success && existsSync(framePath)) {
      results.push({ time, frameFilePath: storedPath });
    }
  }

  console.log(`[scene] Detected ${scenes.length} scenes, extracted ${results.length} frames for clip ${clipId}`);
  return results;
}

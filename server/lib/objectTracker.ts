/**
 * Object tracking for tracked zooms. Runs SAM 2 (video segmentation) in a
 * Python subprocess: one click or box on a seed frame is propagated through
 * the following frames, and each frame's mask becomes a centre + size sample.
 *
 * Python is the user's own interpreter with `torch` and `transformers`
 * installed; nothing is bundled. Resolution order: the `objectTrackerPython`
 * setting, the OBJECT_TRACKER_PYTHON env var, then common interpreter names.
 */
import { spawn } from "child_process";
import { writeFile, unlink } from "fs/promises";
import { tmpdir, homedir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { getFfmpegPath } from "./config";
import { newId } from "./nanoid";
import { OBJECT_TRACKER_SCRIPT } from "./objectTrackerScript";
import type { ZoomTrack } from "../../infographics/zoom";

const DEFAULT_MODEL = "facebook/sam2.1-hiera-large";
/** Tracking samples per second. Source frame rates above this add cost, not accuracy. */
const MAX_TRACK_FPS = 30;

export const TRACKER_SETUP_HELP =
  "Object tracking needs a Python 3 interpreter with the 'torch' and 'transformers' packages " +
  "(pip install torch transformers). Set the objectTrackerPython setting or the " +
  "OBJECT_TRACKER_PYTHON environment variable to that interpreter's path.";

export interface TrackRequest {
  videoPath: string;
  width: number;
  height: number;
  sourceFps: number;
  /** Source seconds to decode. The seed must lie inside this range. */
  start: number;
  end: number;
  seed: number;
  /** Seed prompt in % of the source frame: a click, or a box around the object. */
  point?: { x: number; y: number };
  box?: { x: number; y: number; w: number; h: number };
  /** Propagate backwards from the seed (for clips played in reverse). */
  reverse?: boolean;
}

export interface TrackResult {
  track: ZoomTrack;
  /** True when tracking stopped because the object was lost before the range ended. */
  lost: boolean;
  frames: number;
}

let cachedPython: string | null = null;

async function runCapture(cmd: string, args: string[], stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf-8"); });
    proc.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf-8"); });
    proc.on("error", () => resolve({ code: 127, stdout, stderr }));
    proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (stdin !== undefined) proc.stdin.end(stdin);
    else proc.stdin.end();
  });
}

async function readSetting(key: string): Promise<string | null> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, key));
  return row?.value?.trim() || null;
}

/** First interpreter that can import the tracker's dependencies, or null. */
export async function findTrackerPython(): Promise<string | null> {
  if (cachedPython) return cachedPython;
  const home = homedir();
  const candidates = [
    await readSetting("objectTrackerPython"),
    process.env.OBJECT_TRACKER_PYTHON || null,
    "python3", "python3.13", "python3.12", "python3.11", "python",
    "/opt/anaconda3/bin/python3", join(home, "anaconda3/bin/python3"),
    join(home, "miniconda3/bin/python3"), join(home, "miniforge3/bin/python3"),
  ].filter((c): c is string => !!c);
  for (const candidate of candidates) {
    const probe = await runCapture(candidate, ["-c", "import torch; from transformers import Sam2VideoModel"]);
    if (probe.code === 0) {
      cachedPython = candidate;
      return candidate;
    }
  }
  return null;
}

/**
 * Track one object through [start, end] of a source video. Rejects with a
 * user-facing message when Python is not set up, decoding fails, or the
 * object could not be found at the seed.
 */
export async function trackObject(
  req: TrackRequest,
  onProgress?: (fraction: number) => void,
): Promise<TrackResult> {
  const python = await findTrackerPython();
  if (!python) throw new Error(TRACKER_SETUP_HELP);

  const scriptPath = join(tmpdir(), `object-tracker-${newId()}.py`);
  await writeFile(scriptPath, OBJECT_TRACKER_SCRIPT);
  const payload = JSON.stringify({
    video: req.videoPath,
    ffmpeg: getFfmpegPath(),
    width: req.width,
    height: req.height,
    fps: Math.min(MAX_TRACK_FPS, req.sourceFps > 0 ? req.sourceFps : MAX_TRACK_FPS),
    start: req.start,
    end: req.end,
    seed: req.seed,
    point: req.point,
    box: req.box,
    reverse: !!req.reverse,
    model: (await readSetting("objectTrackerModel")) || process.env.OBJECT_TRACKER_MODEL || DEFAULT_MODEL,
  });

  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const proc = spawn(python, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PYTORCH_ENABLE_MPS_FALLBACK: "1", HF_HUB_DISABLE_TELEMETRY: "1" },
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf-8"); });
      proc.stderr.on("data", (d: Buffer) => {
        const text = d.toString("utf-8");
        stderr += text;
        if (onProgress) {
          for (const m of text.matchAll(/\{"progress": ([\d.]+)\}/g)) onProgress(Number(m[1]));
        }
      });
      proc.on("error", (err) => resolve({ code: 127, stdout, stderr: stderr + String(err) }));
      proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      proc.stdin.end(payload);
    });

    const lastLine = result.stdout.trim().split("\n").pop() ?? "";
    let parsed: { error?: string; detail?: string; points?: ZoomTrack["points"]; lost?: boolean; frames?: number } | null = null;
    try { parsed = JSON.parse(lastLine); } catch { parsed = null; }
    if (!parsed) {
      const tail = result.stderr.replace(/\{"progress": [\d.]+\}\n?/g, "").trim().split("\n").slice(-4).join("\n");
      throw new Error(`Object tracker failed (exit ${result.code}): ${tail || "no output"}`);
    }
    if (parsed.error === "missing_dependency") throw new Error(`${TRACKER_SETUP_HELP} (${parsed.detail})`);
    if (parsed.error) throw new Error(`Object tracker could not read the video: ${parsed.detail ?? parsed.error}`);
    const points = parsed.points ?? [];
    if (points.length < 2) {
      throw new Error("No trackable object found at that spot. Try clicking directly on the object, or on a frame where it is larger.");
    }
    return { track: { v: 1, points }, lost: !!parsed.lost, frames: parsed.frames ?? points.length };
  } finally {
    await unlink(scriptPath).catch(() => {});
  }
}

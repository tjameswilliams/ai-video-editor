/**
 * yt-dlp integration: bootstrap the binary, probe a video's subtitles without
 * downloading the media, and download either a full video or just a time span.
 *
 * This backs the web clip-sourcing feature (find footage of someone saying X,
 * cut to the moment, place on the timeline). The design principle is
 * download-the-least: we read a candidate's subtitles first (cheap, no media),
 * locate the quote, and only then pull the exact span via yt-dlp's
 * --download-sections. yt-dlp doubles as our "general web video" support - its
 * extractors cover YouTube, X/Twitter, Vimeo, news embeds, etc.
 *
 * yt-dlp is not a project dependency; ensureYtDlp() bootstraps a self-contained
 * release binary into <dataDir>/bin on first use (no pip/brew/python needed).
 */

import { spawn } from "child_process";
import { existsSync, mkdirSync, chmodSync, readdirSync, statSync } from "fs";
import { readFile, writeFile, rm } from "fs/promises";
import { join, resolve } from "path";
import { tmpdir } from "os";
import { getDataDir, getFfmpegPath } from "./config";
import { newId } from "./nanoid";

// ── Binary bootstrap ────────────────────────────────────────────────────────

/** Maps the current platform/arch to the matching yt-dlp release asset name. */
function ytDlpAssetName(): string {
  if (process.platform === "win32") return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos"; // universal binary
  // linux (and other unix): pick by arch
  if (process.arch === "arm64" || process.arch === "arm") return "yt-dlp_linux_aarch64";
  return "yt-dlp_linux";
}

function binName(): string {
  return process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

/** Where we cache a bootstrapped binary if the system doesn't already have one. */
function cachedBinPath(): string {
  return join(getDataDir(), "bin", binName());
}

// yt-dlp releases are date-versioned (YYYY.MM.DD). YouTube regularly ships
// extractor-breaking changes, so anything older than this is treated as stale
// and refreshed - a stale binary fails with nsig/"format not available" errors.
const MAX_YTDLP_AGE_DAYS = 60;

/**
 * Return the release date encoded in a yt-dlp `--version` string, or null if the
 * binary can't run or the version can't be parsed. Doubles as the "is this a
 * working yt-dlp?" probe.
 */
function ytDlpVersionDate(cmd: string): Promise<Date | null> {
  return new Promise((res) => {
    let proc;
    try {
      proc = spawn(cmd, ["--version"]);
    } catch {
      res(null);
      return;
    }
    let out = "";
    proc.stdout.on("data", (d) => { out += d.toString(); });
    proc.on("error", () => res(null));
    proc.on("close", (code) => {
      if (code !== 0) { res(null); return; }
      const m = out.trim().match(/^(\d{4})\.(\d{2})\.(\d{2})/);
      if (!m) { res(null); return; }
      res(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])));
    });
  });
}

function isFresh(date: Date | null): boolean {
  if (!date) return false;
  const ageDays = (Date.now() - date.getTime()) / 86_400_000;
  return ageDays <= MAX_YTDLP_AGE_DAYS;
}

async function downloadYtDlpBinary(dest: string): Promise<void> {
  const asset = ytDlpAssetName();
  const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(
      `Failed to download yt-dlp (${asset}): HTTP ${res.status}. ` +
        `Install yt-dlp manually (https://github.com/yt-dlp/yt-dlp#installation) and ensure it is on PATH.`,
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(join(getDataDir(), "bin"), { recursive: true });
  await writeFile(dest, buf);
  if (process.platform !== "win32") chmodSync(dest, 0o755);
}

let ytDlpPromise: Promise<string> | null = null;

/**
 * Resolve a usable, RECENT yt-dlp path, bootstrapping one if needed. Order:
 *   1. a yt-dlp on PATH, if it's fresh (< MAX_YTDLP_AGE_DAYS old) - respect the
 *      user's install, but not a stale one (YouTube breaks old versions).
 *   2. a previously bootstrapped copy in <dataDir>/bin, if still fresh.
 *   3. download the latest release binary into <dataDir>/bin.
 *   4. last resort: a stale PATH binary (better than nothing for non-YouTube).
 * Memoized so the probe/download runs at most once per process. On failure the
 * memo is cleared so a later call can retry.
 */
export function ensureYtDlp(): Promise<string> {
  if (ytDlpPromise) return ytDlpPromise;
  ytDlpPromise = (async () => {
    const onPath = binName();
    const pathDate = await ytDlpVersionDate(onPath);
    if (isFresh(pathDate)) return onPath;

    const cached = cachedBinPath();
    if (existsSync(cached) && isFresh(await ytDlpVersionDate(cached))) return cached;

    try {
      await downloadYtDlpBinary(cached);
    } catch (err) {
      // Download failed - fall back to any working PATH binary, even if stale.
      if (pathDate) return onPath;
      throw err;
    }
    if (!(await ytDlpVersionDate(cached))) {
      if (pathDate) return onPath;
      throw new Error("Bootstrapped yt-dlp but it failed to execute. Check platform/arch compatibility.");
    }
    return cached;
  })().catch((err) => {
    ytDlpPromise = null; // allow retry on next call
    throw err;
  });
  return ytDlpPromise;
}

// ── Process runner ──────────────────────────────────────────────────────────

interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runYtDlp(bin: string, args: string[], timeoutMs = 180_000): Promise<ProcResult> {
  return new Promise((res, reject) => {
    // Route yt-dlp's ffmpeg calls (span cutting, muxing) through the app's ffmpeg.
    const fullArgs = ["--ffmpeg-location", getFfmpegPath(), "--no-warnings", ...args];
    const proc = spawn(bin, fullArgs);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
    proc.on("close", (code) => { clearTimeout(timer); res({ code, stdout, stderr }); });
  });
}

// ── Metadata + subtitles ────────────────────────────────────────────────────

export interface SubtitleCue {
  start: number; // seconds
  end: number;   // seconds
  text: string;
}

export interface SubtitleProbe {
  title: string;
  durationSeconds: number | null;
  hasSubtitles: boolean;
  language: string | null;
  cues: SubtitleCue[];
}

function parseTimestamp(ts: string): number {
  // "HH:MM:SS.mmm" or "MM:SS.mmm"
  const parts = ts.trim().split(":");
  let h = 0, m = 0, s = 0;
  if (parts.length === 3) {
    h = parseInt(parts[0], 10);
    m = parseInt(parts[1], 10);
    s = parseFloat(parts[2].replace(",", "."));
  } else if (parts.length === 2) {
    m = parseInt(parts[0], 10);
    s = parseFloat(parts[1].replace(",", "."));
  } else {
    s = parseFloat(parts[0].replace(",", "."));
  }
  return h * 3600 + m * 60 + s;
}

/**
 * Parse WebVTT into cues, tolerant of YouTube auto-caption quirks: inline
 * word-timing tags (<00:00:01.000><c>word</c>) and rolling duplicates where each
 * cue repeats the previous line. We strip tags and drop cues whose text is fully
 * contained in the immediately-preceding cue's text.
 */
export function parseVtt(vtt: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  const blocks = vtt.replace(/\r/g, "").split("\n\n");
  const timeRe = /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}/;
  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length === 0) continue;
    const timeLine = lines.find((l) => timeRe.test(l));
    if (!timeLine) continue;
    const m = timeLine.match(/((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/);
    if (!m) continue;
    const start = parseTimestamp(m[1]);
    const end = parseTimestamp(m[2]);
    const textLines = lines.slice(lines.indexOf(timeLine) + 1);
    let text = textLines
      .join(" ")
      .replace(/<[^>]+>/g, "")        // inline timing / styling tags
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const prev = cues[cues.length - 1];
    // Auto-caption rolling dupes: skip a cue that just re-states the prior text.
    if (prev && (prev.text === text || prev.text.endsWith(text))) {
      prev.end = end; // extend the existing cue's window
      continue;
    }
    cues.push({ start, end, text });
  }
  return cues;
}

interface VideoMeta {
  title: string;
  duration: number | null;
}

async function fetchVideoMeta(bin: string, url: string): Promise<VideoMeta> {
  const res = await runYtDlp(bin, ["-J", "--no-playlist", url], 120_000);
  if (res.code !== 0) {
    throw new Error(`yt-dlp could not read "${url}": ${res.stderr.trim().split("\n").slice(-3).join(" ") || "unknown error"}`);
  }
  try {
    const json = JSON.parse(res.stdout);
    return {
      title: typeof json.title === "string" ? json.title : url,
      duration: typeof json.duration === "number" ? json.duration : null,
    };
  } catch {
    return { title: url, duration: null };
  }
}

/**
 * Probe a video URL for subtitles WITHOUT downloading the media. Prefers manual
 * subtitles, falls back to auto-generated captions. Returns hasSubtitles=false
 * (with title/duration still populated) when none are available - the caller
 * then falls back to downloading + transcribing.
 */
export async function probeSubtitles(url: string, langs = "en.*,en"): Promise<SubtitleProbe> {
  const bin = await ensureYtDlp();
  const meta = await fetchVideoMeta(bin, url);

  const workDir = join(tmpdir(), `subs-${newId()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const outTemplate = join(workDir, "%(id)s.%(ext)s");
    const res = await runYtDlp(bin, [
      "--skip-download",
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs", langs,
      "--sub-format", "vtt",
      "--convert-subs", "vtt",
      "--no-playlist",
      "-o", outTemplate,
      url,
    ], 150_000);

    const vttFiles = existsSync(workDir)
      ? readdirSync(workDir).filter((f) => f.endsWith(".vtt")).map((f) => join(workDir, f))
      : [];
    if (vttFiles.length === 0) {
      // No subtitles available (res.code may be non-zero purely because there
      // were no subs to write) - signal the fallback lane.
      return { title: meta.title, durationSeconds: meta.duration, hasSubtitles: false, language: null, cues: [] };
    }
    // Prefer a manual sub track (larger, cleaner) over auto captions by size.
    vttFiles.sort((a, b) => statSync(b).size - statSync(a).size);
    const chosen = vttFiles[0];
    const language = chosen.match(/\.([a-zA-Z-]+)\.vtt$/)?.[1] ?? null;
    const cues = parseVtt(await readFile(chosen, "utf-8"));
    return {
      title: meta.title,
      durationSeconds: meta.duration,
      hasSubtitles: cues.length > 0,
      language,
      cues,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Media download ──────────────────────────────────────────────────────────

export interface DownloadResult {
  filePath: string;   // absolute path to the downloaded .mp4
  fileName: string;   // basename
}

/**
 * Download a video to `destPath` (an .mp4 path). If start/end are given, only
 * that span is fetched via --download-sections (seconds), keyframe-cut for clean
 * edges; otherwise the whole video is pulled. Caps resolution at 1080p to keep
 * files sane. Remuxes to mp4 so the app's ffmpeg/Remotion pipeline is happy.
 */
export async function downloadVideoFile(
  url: string,
  destPath: string,
  opts: { start?: number; end?: number; maxHeight?: number } = {},
): Promise<DownloadResult> {
  const bin = await ensureYtDlp();
  const maxHeight = opts.maxHeight ?? 1080;
  // Prefer H.264 (avc1) + AAC (mp4a) so the resulting MP4 is decodable by the
  // browser/Electron preview <video>. YouTube's newer VP9/AV1 variants remux
  // into MP4 fine for the export's ffmpeg, but Chromium can't decode them
  // ("Unsupported pixel format") - the source then shows black in the preview.
  // Falls back to any codec if no H.264 rendition exists at this resolution.
  const fmt =
    `bv*[vcodec^=avc1][height<=${maxHeight}]+ba[acodec^=mp4a]/` +
    `bv*[vcodec^=avc1][height<=${maxHeight}]+ba/` +
    `b[vcodec^=avc1][height<=${maxHeight}]/` +
    `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]/b`;
  const args: string[] = [
    "-f", fmt,
    "--merge-output-format", "mp4",
    "--remux-video", "mp4",
    "--no-playlist",
    "-o", destPath,
  ];
  const hasSpan = typeof opts.start === "number" && typeof opts.end === "number" && opts.end > opts.start;
  if (hasSpan) {
    args.push("--download-sections", `*${opts.start}-${opts.end}`, "--force-keyframes-at-cuts");
  }
  args.push(url);

  const res = await runYtDlp(bin, args, hasSpan ? 240_000 : 600_000);
  if (!existsSync(destPath)) {
    const tail = res.stderr.trim().split("\n").slice(-4).join(" ");
    throw new Error(`yt-dlp did not produce an output file. ${tail || `exit code ${res.code}`}`);
  }
  return { filePath: resolve(destPath), fileName: destPath.split("/").pop() || destPath };
}

import { join } from "path";
import { existsSync, mkdirSync } from "fs";

let dataDir = process.cwd();
let ffmpegPath = "ffmpeg";
let ffprobePath = "ffprobe";
let migrationsDir = "";

export function configure(opts: {
  dataDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  migrationsDir?: string;
}) {
  dataDir = opts.dataDir;
  if (opts.ffmpegPath) ffmpegPath = opts.ffmpegPath;
  if (opts.ffprobePath) ffprobePath = opts.ffprobePath;
  if (opts.migrationsDir) migrationsDir = opts.migrationsDir;

  // Ensure directories exist
  const uploads = getUploadsDir();
  if (!existsSync(uploads)) {
    mkdirSync(uploads, { recursive: true });
  }
}

export function getDataDir(): string {
  return dataDir;
}

export function getDbPath(): string {
  return join(dataDir, "data.db");
}

export function getUploadsDir(): string {
  return join(dataDir, "uploads");
}

export function getFfmpegPath(): string {
  return ffmpegPath;
}

export function getFfprobePath(): string {
  return ffprobePath;
}

export function getMigrationsDir(): string {
  return migrationsDir;
}

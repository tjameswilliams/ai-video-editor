import { app } from "electron";
import path from "path";

export function getFfmpegPaths(): { ffmpeg: string; ffprobe: string } {
  if (app.isPackaged) {
    return {
      ffmpeg: path.join(process.resourcesPath, "ffmpeg"),
      ffprobe: path.join(process.resourcesPath, "ffprobe"),
    };
  }

  // Development mode — use ffmpeg-static / ffprobe-static from node_modules
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffmpegStatic = require("ffmpeg-static") as string;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffprobeStatic = require("ffprobe-static") as { path: string };
    return {
      ffmpeg: ffmpegStatic,
      ffprobe: ffprobeStatic.path,
    };
  } catch {
    // Fallback to system PATH
    return { ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
  }
}

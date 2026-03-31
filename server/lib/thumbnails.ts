import { resolve } from "path";
import { existsSync, mkdirSync, readdirSync } from "fs";
import { getUploadsDir } from "./config";
import { runFFmpeg } from "./video";

function getThumbnailDir(): string {
  const dir = resolve(getUploadsDir(), ".thumbnails");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export async function generateThumbnails(
  clipId: string,
  filePath: string,
  duration: number,
  count: number = 20,
  height: number = 60
): Promise<string> {
  const outDir = resolve(getThumbnailDir(), clipId);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  // Calculate FPS to get approximately `count` frames
  const fps = count / Math.max(duration, 0.1);

  const result = await runFFmpeg([
    "-i", filePath,
    "-vf", `fps=${fps.toFixed(4)},scale=-1:${height}`,
    "-q:v", "5",
    resolve(outDir, "%04d.jpg"),
  ]);

  if (!result.success) {
    console.error("[thumbnails] Generation failed:", result.error);
  }

  return outDir;
}

export function getThumbnailFiles(clipId: string): string[] {
  const dir = resolve(getThumbnailDir(), clipId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jpg"))
    .sort()
    .map((f) => resolve(dir, f));
}

export function getThumbnailUrl(clipId: string, index: number): string {
  return `/api/thumbnails/${clipId}/${String(index + 1).padStart(4, "0")}.jpg`;
}

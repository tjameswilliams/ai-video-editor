/**
 * Web video sourcing tools: probe a video's subtitles (cheap, no media
 * download), download a full video or a single span into the asset library, and
 * transcribe a downloaded file that isn't on a track yet. These back the
 * "find footage of X saying Y and cut to it" flow — usually driven by the
 * delegate_clip_hunt sub-agent, but usable directly too.
 */

import { existsSync, mkdirSync, statSync } from "fs";
import { resolve } from "path";
import { db, schema } from "../../db/client";
import { getUploadsDir } from "../config";
import { newId } from "../nanoid";
import { embedAsset } from "../assetEmbeddings";
import { getMediaInfo, getFilePath } from "../video";
import { transcribeAudio } from "../stt";
import { probeSubtitles, downloadVideoFile } from "../videoDownload";
import type { ToolHandler } from "../types";

function ensureUploadsDir(): string {
  const dir = getUploadsDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/** Compact a cue list into timestamped lines so the model can scan for a quote
 *  without drowning in JSON. Kept in the (sub-agent's) context, never the main. */
function formatCues(cues: Array<{ start: number; end: number; text: string }>): string {
  return cues
    .map((c) => `[${c.start.toFixed(1)}-${c.end.toFixed(1)}] ${c.text}`)
    .join("\n");
}

export const videoWebTools: Record<string, ToolHandler> = {
  fetch_video_subtitles: async (args) => {
    const url = (args.url as string)?.trim();
    if (!url) return { success: false, result: "url is required" };
    const langs = (args.langs as string | undefined)?.trim() || "en.*,en";
    try {
      const probe = await probeSubtitles(url, langs);
      if (!probe.hasSubtitles) {
        return {
          success: true,
          result: {
            url,
            title: probe.title,
            durationSeconds: probe.durationSeconds,
            hasSubtitles: false,
            message:
              "No subtitles/captions available for this video. To locate a quote, download the video with download_video (full) and run transcribe_media_file on it.",
          },
        };
      }
      return {
        success: true,
        result: {
          url,
          title: probe.title,
          durationSeconds: probe.durationSeconds,
          hasSubtitles: true,
          language: probe.language,
          cueCount: probe.cues.length,
          // Timestamped transcript lines: scan these for the target quote, then
          // pass the surrounding start/end to download_video to grab just that span.
          transcript: formatCues(probe.cues),
        },
      };
    } catch (err) {
      return { success: false, result: `Subtitle probe failed: ${(err as Error).message}` };
    }
  },

  download_video: async (args, projectId) => {
    const url = (args.url as string)?.trim();
    if (!url) return { success: false, result: "url is required" };
    const description = (args.description as string) || "";
    const sourcePageUrl = (args.source_page_url as string) || "";
    const start = args.start_time as number | undefined;
    const end = args.end_time as number | undefined;

    const uploadsDir = ensureUploadsDir();
    const storedName = `${newId()}.mp4`;
    const destPath = resolve(uploadsDir, storedName);

    try {
      await downloadVideoFile(url, destPath, { start, end });
      const info = await getMediaInfo(destPath);
      const sizeBytes = statSync(destPath).size;

      const assetId = newId();
      const now = new Date().toISOString();
      const promptText = description || `Video clip from ${url}`;
      const spanned = typeof start === "number" && typeof end === "number" && end > start;

      await db.insert(schema.assets).values({
        id: assetId,
        projectId,
        type: "video",
        filePath: storedName,
        fileName: storedName,
        description,
        prompt: promptText,
        generationTool: "web_download",
        generationParams: JSON.stringify({
          sourceUrl: url,
          sourcePageUrl: sourcePageUrl || undefined,
          spanStart: spanned ? start : undefined,
          spanEnd: spanned ? end : undefined,
        }),
        duration: info.duration,
        width: info.width,
        height: info.height,
        fileSize: sizeBytes,
        createdAt: now,
        updatedAt: now,
      });

      if (promptText) embedAsset(assetId, promptText).catch(() => {});

      return {
        success: true,
        result: {
          assetId,
          filePath: storedName,
          fileName: storedName,
          duration: info.duration,
          width: info.width,
          height: info.height,
          sizeBytes,
          span: spanned ? { start, end } : null,
          sourceUrl: url,
          message:
            `Downloaded ${spanned ? `span ${start}-${end}s` : "full video"} (${info.duration?.toFixed(1)}s) as asset ${assetId}. ` +
            `Place it on the timeline with add_clip(file_path="${storedName}").`,
        },
      };
    } catch (err) {
      return { success: false, result: `Video download failed: ${(err as Error).message}` };
    }
  },

  transcribe_media_file: async (args) => {
    const filePathArg = (args.file_path as string)?.trim();
    if (!filePathArg) return { success: false, result: "file_path is required (relative to uploads/, e.g. the value returned by download_video)" };
    const language = args.language as string | undefined;

    const fullPath = getFilePath(filePathArg);
    if (!existsSync(fullPath)) return { success: false, result: `File not found: ${filePathArg}` };

    try {
      const segments = await transcribeAudio(fullPath, language);
      const MAX = 2000;
      const truncated = segments.length > MAX;
      const out = (truncated ? segments.slice(0, MAX) : segments).map((s) => ({
        start: Math.round(s.start * 10) / 10,
        end: Math.round(s.end * 10) / 10,
        text: s.text,
        ...(s.speaker ? { speaker: s.speaker } : {}),
      }));
      return {
        success: true,
        result: {
          filePath: filePathArg,
          segmentCount: segments.length,
          ...(truncated ? { note: `Only the first ${MAX} segments are shown.` } : {}),
          // Timestamped lines to scan for the quote, then hand the span to add_clip's trim.
          transcript: out.map((s) => `[${s.start}-${s.end}]${s.speaker ? ` (${s.speaker})` : ""} ${s.text}`).join("\n"),
        },
      };
    } catch (err) {
      return { success: false, result: `Transcription failed: ${(err as Error).message}` };
    }
  },
};

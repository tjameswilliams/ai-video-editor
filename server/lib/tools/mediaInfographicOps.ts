/**
 * Data-driven infographic tools that assemble their own props from project
 * state before creating the overlay:
 *
 *   add_captions_from_transcription — reads transcriptions[] for a track
 *     within a time range and builds a captions.kinetic overlay.
 *   add_audiogram                  — pre-samples an audio clip and builds
 *     an audiogram.bars overlay.
 *
 * These share the Zod-validated add path with add_infographic
 * (server/lib/tools/infographicOps.ts) — they just pre-compute the heavy
 * props array and delegate.
 */

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, and, gte, lte } from "drizzle-orm";
import { existsSync } from "fs";
import { getFilePath, generateWaveformData } from "../video";
import { infographicTools } from "./infographicOps";

export const mediaInfographicTools: Record<string, ToolHandler> = {
  /**
   * Build a captions.kinetic overlay from transcription rows on a track.
   *
   * Inputs:
   *   track_id           — the audio/video track whose transcription to read.
   *   start_time?        — project-timeline start (seconds). Defaults to 0.
   *   end_time?          — project-timeline end. Defaults to last segment's end.
   *   style?             — "tiktok" | "karaoke" | "subtitle". Default "tiktok".
   *   overlay_start_time?— project-timeline time where the overlay begins.
   *                        Defaults to start_time; the component's `spans[]`
   *                        are converted to be relative to overlay_start_time.
   *   y? / width? / height? / x? — overlay positioning on the frame (%).
   *   font_size? / color? / highlight_color? / background_color? — style props.
   */
  add_captions_from_transcription: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    if (!trackId) return { success: false, result: "Missing track_id" };

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    if (!track) return { success: false, result: `Track not found: ${trackId}` };
    if (track.projectId !== projectId) {
      return { success: false, result: "Track belongs to a different project" };
    }

    const startTime = (args.start_time as number) ?? 0;
    // Pull candidate rows then filter by time to avoid over-restrictive SQL.
    const allRows = await db.select().from(schema.transcriptions)
      .where(eq(schema.transcriptions.trackId, trackId));

    if (allRows.length === 0) {
      return {
        success: false,
        result:
          "No transcriptions found for this track. Run transcribe_track first.",
      };
    }

    const projectEnd =
      (args.end_time as number) ??
      Math.max(...allRows.map((r) => r.endTime));

    const rowsInRange = allRows
      .filter((r) => r.endTime > startTime && r.startTime < projectEnd)
      .sort((a, b) => a.startTime - b.startTime);
    if (rowsInRange.length === 0) {
      return {
        success: false,
        result: `No transcription segments between ${startTime}s and ${projectEnd}s.`,
      };
    }

    const overlayStart = (args.overlay_start_time as number) ?? startTime;

    const spans = rowsInRange.map((r) => ({
      start: Math.max(0, r.startTime - overlayStart),
      end: Math.max(0, r.endTime - overlayStart),
      text: r.text,
      speaker: r.speaker ?? undefined,
    }));

    const overlayEnd = overlayStart + Math.max(...spans.map((s) => s.end)) + 0.3;

    const props = {
      spans,
      style: (args.style as string) ?? "tiktok",
      fontSize: (args.font_size as number) ?? 72,
      color: (args.color as string) ?? "#ffffff",
      highlightColor: (args.highlight_color as string) ?? "#ffcc00",
      backgroundColor: (args.background_color as string) ?? "transparent",
      maxWordsPerLine: (args.max_words_per_line as number) ?? 3,
      align: (args.align as string) ?? "center",
    };

    return infographicTools.add_infographic(
      {
        component: "captions.kinetic",
        props,
        start_time: overlayStart,
        end_time: overlayEnd,
        x: (args.x as number) ?? 50,
        y: (args.y as number) ?? 78,
        width: (args.width as number) ?? 90,
        height: (args.height as number) ?? 25,
        name: `Captions — ${track.name}`,
      },
      projectId,
      undoContext,
    );
  },

  /**
   * Build an audiogram.bars overlay from a specific audio clip.
   *
   * Inputs:
   *   clip_id                 — audio or video clip id whose audio to sample.
   *   overlay_start_time?     — project-timeline start. Defaults to clip.offset.
   *   duration?               — how long the overlay should last.
   *                             Defaults to clip's effective audible duration.
   *   sample_count?           — samples in the array (default 240 ≈ 8s @ 30fps
   *                             × 1 sample/frame, but the component resamples
   *                             per-frame so more samples → finer reactivity).
   *   style?                  — "bars" | "wave" | "circular". Default "bars".
   *   bar_count? / bar_color? / background_color? / mirrored? / reactiveness?
   *                           — visual props forwarded to the component.
   *   x? / y? / width? / height? — position.
   */
  add_audiogram: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "Missing clip_id" };

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: `Clip not found: ${clipId}` };

    // Sanity: does the clip actually have audio?
    if (clip.type === "video" && !clip.sampleRate) {
      return { success: false, result: "Clip has no audio track" };
    }
    if (clip.audioMuted) {
      return { success: false, result: "Clip audio is muted" };
    }

    const srcPath = getFilePath(clip.filePath);
    if (!existsSync(srcPath)) {
      return { success: false, result: `Clip source file missing: ${clip.filePath}` };
    }

    const trimStart = clip.trimStart ?? 0;
    const trimEnd = clip.trimEnd ?? clip.duration ?? 0;
    const audibleDur = Math.max(0.1, trimEnd - trimStart);
    const overlayStart = (args.overlay_start_time as number) ?? (clip.offset ?? 0);
    const durationSec = (args.duration as number) ?? audibleDur;
    const sampleCount = (args.sample_count as number) ?? Math.max(120, Math.min(1200, Math.round(durationSec * 30)));

    // generateWaveformData samples the WHOLE file uniformly. We want just
    // the trimmed portion, scaled to `sampleCount` peaks within that window.
    // Slicing the full-file peak array preserves the same data without
    // re-running FFmpeg for the nth tool call.
    const fullPeaks = await generateWaveformData(srcPath, 2000);
    const fullDur = clip.duration ?? audibleDur;
    const startIdx = Math.round((trimStart / Math.max(0.001, fullDur)) * fullPeaks.length);
    const endIdx = Math.round((trimEnd / Math.max(0.001, fullDur)) * fullPeaks.length);
    const sliced = fullPeaks.slice(startIdx, endIdx);

    const samples: number[] = new Array(sampleCount);
    if (sliced.length === 0) {
      samples.fill(0);
    } else {
      const step = sliced.length / sampleCount;
      for (let i = 0; i < sampleCount; i++) {
        const j = Math.floor(i * step);
        samples[i] = sliced[Math.min(sliced.length - 1, j)] ?? 0;
      }
    }

    const props = {
      samples,
      barCount: (args.bar_count as number) ?? 48,
      barColor: (args.bar_color as string) ?? "#3b82f6",
      backgroundColor: (args.background_color as string) ?? "transparent",
      mirrored: (args.mirrored as boolean) ?? true,
      reactiveness: (args.reactiveness as number) ?? 1.4,
      minHeightPct: (args.min_height_pct as number) ?? 6,
      roundedCaps: (args.rounded_caps as boolean) ?? true,
      style: (args.style as string) ?? "bars",
    };

    return infographicTools.add_infographic(
      {
        component: "audiogram.bars",
        props,
        start_time: overlayStart,
        end_time: overlayStart + durationSec,
        x: (args.x as number) ?? 50,
        y: (args.y as number) ?? 85,
        width: (args.width as number) ?? 70,
        height: (args.height as number) ?? 20,
        name: `Audiogram — ${clip.fileName}`,
      },
      projectId,
      undoContext,
    );
  },
};

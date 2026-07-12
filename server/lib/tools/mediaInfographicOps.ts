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

type ClipRow = typeof schema.clips.$inferSelect;

interface WordTiming {
  text: string;
  start: number;
  end: number;
}

/**
 * A gap (project seconds) between two consecutive spoken words large enough to
 * assume dead air / a removed silence sits between them — forces a new caption
 * span so the line disappears during the pause instead of hanging on screen.
 */
const SPAN_GAP = 0.6;

/**
 * Build a source-file-seconds → project-timeline-seconds mapper from a track's
 * current clip layout. A source time maps through whichever clip window
 * [trimStart, trimEnd] contains it: project = offset + (t - trimStart) / speed.
 * Times that fall in no clip (e.g. removed silence between pieces) return null,
 * so callers drop those words. This is what keeps captions aligned regardless
 * of whether dead air was cut before OR after transcription.
 */
function buildSourceToProject(clips: ClipRow[]): (t: number) => number | null {
  const sorted = [...clips].sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0));
  return (t: number): number | null => {
    for (const c of sorted) {
      const ts = c.trimStart ?? 0;
      const te = c.trimEnd ?? c.duration ?? 0;
      if (t >= ts - 0.001 && t <= te + 0.001) {
        const speed = c.speed || 1;
        return (c.offset ?? 0) + (t - ts) / speed;
      }
    }
    return null;
  };
}

function parseWords(raw: string | null): WordTiming[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((w) => w && typeof w.start === "number" && typeof w.end === "number")
      .map((w) => ({ text: String(w.text ?? ""), start: w.start, end: w.end }));
  } catch {
    return [];
  }
}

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

    const allRows = await db.select().from(schema.transcriptions)
      .where(eq(schema.transcriptions.trackId, trackId));

    if (allRows.length === 0) {
      return {
        success: false,
        result:
          "No transcriptions found for this track. Run transcribe_track first.",
      };
    }

    // Transcription times are SOURCE-FILE seconds. Map them through the track's
    // current clips so captions follow edits (cut dead air, trims, ripples).
    const trackClips = await db.select().from(schema.clips)
      .where(eq(schema.clips.trackId, trackId));
    if (trackClips.length === 0) {
      return { success: false, result: "Track has no clips to align captions to." };
    }
    // Restrict to clips from the transcribed source (the earliest clip's file),
    // so a second B-roll clip on the same track can't capture the wrong words.
    const clipRows = trackClips as ClipRow[];
    const earliest = [...clipRows].sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))[0];
    const sourceClips = clipRows.filter((c) => c.filePath === earliest.filePath);
    const toProject = buildSourceToProject(sourceClips);

    const rangeStart = startTime;
    const rangeEnd = (args.end_time as number) ?? Infinity;
    const rows = [...allRows].sort((a, b) => a.startTime - b.startTime);

    type BuiltSpan = { start: number; end: number; text: string; speaker?: string; words: WordTiming[] };
    const built: BuiltSpan[] = [];
    let wordAlignedRows = 0;

    for (const row of rows) {
      const rowWords = parseWords(row.words);
      if (rowWords.length > 0) {
        wordAlignedRows++;
        let cur: WordTiming[] = [];
        let lastEnd: number | null = null;
        const flush = () => {
          if (cur.length === 0) return;
          built.push({
            start: cur[0].start,
            end: cur[cur.length - 1].end,
            text: cur.map((w) => w.text).join(" ").trim(),
            speaker: row.speaker ?? undefined,
            words: cur,
          });
          cur = [];
        };
        for (const w of rowWords) {
          const ps = toProject(w.start);
          const pe = toProject(w.end);
          // A word inside removed silence maps to null → break the span there.
          if (ps == null || pe == null) { flush(); lastEnd = null; continue; }
          if (lastEnd != null && ps - lastEnd > SPAN_GAP) flush();
          cur.push({ text: w.text, start: ps, end: Math.max(pe, ps + 0.02) });
          lastEnd = pe;
        }
        flush();
      } else {
        // Legacy / no word granularity: map the whole segment; the renderer
        // will distribute words evenly across it (best-effort fallback).
        const ps = toProject(row.startTime);
        if (ps == null) continue;
        const pe = toProject(row.endTime) ?? ps + (row.endTime - row.startTime);
        if (pe > ps) built.push({ start: ps, end: pe, text: row.text, speaker: row.speaker ?? undefined, words: [] });
      }
    }

    const inRange = built
      .filter((s) => s.end > rangeStart && s.start < rangeEnd)
      .sort((a, b) => a.start - b.start);
    if (inRange.length === 0) {
      return {
        success: false,
        result:
          "No caption spans fell within range after aligning to the timeline. " +
          "If you cut this clip, the words may have mapped into removed regions — re-transcribe the track and try again.",
      };
    }

    const overlayStart = (args.overlay_start_time as number) ?? Math.max(0, inRange[0].start);

    const rel = (t: number) => Math.max(0, t - overlayStart);
    const spans = inRange.map((s) => ({
      start: rel(s.start),
      end: rel(s.end),
      text: s.text,
      speaker: s.speaker,
      words: s.words.length > 0
        ? s.words.map((w) => ({ text: w.text, start: rel(w.start), end: rel(w.end) }))
        : undefined,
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

    const outcome = await infographicTools.add_infographic(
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

    // Surface when captions fell back to even word spacing because the
    // transcription lacked per-word timings — otherwise this degradation is
    // silent and captions drift within each line.
    const contentRows = rows.filter((r) => (r.text ?? "").trim().length > 0).length;
    if (outcome.success && contentRows > 0 && wordAlignedRows < contentRows) {
      const full = wordAlignedRows === 0;
      const warning = full
        ? "No per-word timings on this track — words are spaced EVENLY across each line, so they will drift from the audio. " +
          "Re-run transcribe_track with a word-capable STT model (e.g. set sttModel to 'whisper-1' in settings) to lock captions to each spoken word."
        : `Only ${wordAlignedRows}/${contentRows} lines had per-word timings; the rest use even spacing and may drift. Re-transcribe with a word-capable STT model for full alignment.`;
      const res = outcome.result as Record<string, unknown> | undefined;
      return {
        ...outcome,
        result: typeof res === "object" && res !== null
          ? { ...res, wordAlignment: full ? "none" : "partial", wordAlignedLines: wordAlignedRows, totalLines: contentRows, warning }
          : outcome.result,
      };
    }

    return outcome;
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

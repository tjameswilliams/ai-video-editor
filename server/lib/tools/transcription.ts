import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { getFilePath } from "../video";
import { transcribeAudio } from "../stt";
import { embedTrackTranscriptions, searchTranscriptSemantic } from "../embeddings";
import type { ToolHandler } from "../types";

const transcribe_track: ToolHandler = async (args, projectId) => {
  const trackId = args.track_id as string;
  const language = args.language as string | undefined;
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  if (!track) return { success: false, result: "Track not found" };

  // Find the first clip's file to transcribe
  const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  if (clips.length === 0) return { success: false, result: "Track has no clips to transcribe" };

  const clip = clips[0];
  const filePath = getFilePath(clip.filePath);
  const segments = await transcribeAudio(filePath, language);

  await db.delete(schema.transcriptions).where(eq(schema.transcriptions.trackId, trackId));
  const now = new Date().toISOString();
  for (const seg of segments) {
    await db.insert(schema.transcriptions).values({
      id: newId(),
      trackId,
      startTime: seg.start,
      endTime: seg.end,
      text: seg.text,
      confidence: seg.confidence,
      speaker: seg.speaker || null,
      words: seg.words && seg.words.length > 0 ? JSON.stringify(seg.words) : null,
      createdAt: now,
    });
  }

  let embeddingCount = 0;
  try {
    embeddingCount = await embedTrackTranscriptions(trackId);
  } catch (err) {
    console.error("Embedding generation failed (non-fatal):", err);
  }

  const totalDuration = segments.length > 0
    ? segments[segments.length - 1].end - segments[0].start
    : 0;
  const preview = segments.slice(0, 3).map((s) => s.text).join(" ");
  const previewText = preview.length > 150 ? preview.slice(0, 150) + "..." : preview;

  const speakerSet = new Set(segments.map((s) => s.speaker).filter(Boolean));
  const hasSpeakers = speakerSet.size > 1;

  return {
    success: true,
    result: {
      message: `Transcribed "${track.name}": ${segments.length} segments, ${totalDuration.toFixed(1)}s of speech` +
        (hasSpeakers ? `, ${speakerSet.size} speakers detected` : "") +
        (embeddingCount > 0 ? `, ${embeddingCount} semantic search chunks indexed` : ""),
      preview: previewText,
      segmentCount: segments.length,
      speakersDetected: hasSpeakers ? speakerSet.size : 0,
      hint: hasSpeakers
        ? "Speaker labels are stored. Use search_transcription or search_transcript_semantic to query."
        : "Use search_transcription or search_transcript_semantic tools to query the transcript content.",
    },
  };
};

const search_transcription: ToolHandler = async (args, projectId) => {
  const trackId = args.track_id as string | undefined;
  const query = args.query as string;
  const useRegex = args.regex as boolean | undefined;

  let allTranscriptions: Array<{ id: string; trackId: string; startTime: number; endTime: number; text: string }> = [];
  if (trackId) {
    allTranscriptions = await db.select().from(schema.transcriptions).where(eq(schema.transcriptions.trackId, trackId));
  } else {
    const projectTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    for (const t of projectTracks) {
      const rows = await db.select().from(schema.transcriptions).where(eq(schema.transcriptions.trackId, t.id));
      allTranscriptions.push(...rows);
    }
  }

  const matches: Array<{ start: number; end: number; text: string; segmentId: string; trackId: string }> = [];
  for (const seg of allTranscriptions) {
    let isMatch = false;
    if (useRegex) {
      try {
        const re = new RegExp(query, "i");
        isMatch = re.test(seg.text);
      } catch {
        isMatch = seg.text.toLowerCase().includes(query.toLowerCase());
      }
    } else {
      isMatch = seg.text.toLowerCase().includes(query.toLowerCase());
    }
    if (isMatch) {
      matches.push({ start: seg.startTime, end: seg.endTime, text: seg.text, segmentId: seg.id, trackId: seg.trackId });
    }
  }
  return { success: true, result: { matches, totalMatches: matches.length } };
};

const search_transcript_semantic: ToolHandler = async (args, projectId) => {
  const query = args.query as string;
  const trackId = args.track_id as string | undefined;
  const topK = args.top_k as number | undefined;
  const timeStart = args.time_start as number | undefined;
  const timeEnd = args.time_end as number | undefined;

  const results = await searchTranscriptSemantic(projectId, query, {
    trackId,
    topK,
    timeStart,
    timeEnd,
  });

  return {
    success: true,
    result: {
      matches: results.map((r) => ({
        trackId: r.trackId,
        trackName: r.trackName,
        startTime: r.startTime,
        endTime: r.endTime,
        text: r.text,
        score: Math.round(r.score * 1000) / 1000,
        segments: r.segments,
      })),
      totalMatches: results.length,
    },
  };
};

const rename_speaker: ToolHandler = async (args, projectId) => {
  const trackId = args.track_id as string | undefined;
  const from = args.from as string;
  const to = args.to as string;

  const affectedTrackIds: string[] = [];
  if (trackId) {
    affectedTrackIds.push(trackId);
  } else {
    const projectTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    affectedTrackIds.push(...projectTracks.map((t) => t.id));
  }

  let updated = 0;
  for (const tid of affectedTrackIds) {
    const before = await db.select({ id: schema.transcriptions.id }).from(schema.transcriptions)
      .where(eq(schema.transcriptions.trackId, tid));
    const matching = before.length;
    if (matching > 0) {
      // Update only segments matching the 'from' speaker
      const segs = await db.select().from(schema.transcriptions).where(eq(schema.transcriptions.trackId, tid));
      for (const seg of segs) {
        if (seg.speaker === from) {
          await db.update(schema.transcriptions).set({ speaker: to }).where(eq(schema.transcriptions.id, seg.id));
          updated++;
        }
      }
    }
  }

  return { success: true, result: `Renamed speaker "${from}" to "${to}" (${updated} segments updated)` };
};

export const transcriptionTools: Record<string, ToolHandler> = {
  transcribe_track,
  search_transcription,
  search_transcript_semantic,
  rename_speaker,
};

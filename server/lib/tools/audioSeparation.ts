import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { extractAudio, getMediaInfo, getFilePath, generateWaveformData } from "../video";

export const audioSeparationTools: Record<string, ToolHandler> = {
  extract_audio: async (args, projectId) => {
    const clipId = args.clip_id as string;
    const trackName = args.track_name as string | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (clip.type !== "video") return { success: false, result: "Clip is not a video" };

    const audioId = newId();
    const audioFileName = `${audioId}.wav`;
    const audioPath = getFilePath(audioFileName);

    const result = await extractAudio(getFilePath(clip.filePath), audioPath);
    if (!result.success) return { success: false, result: `FFmpeg error: ${result.error}` };

    const info = await getMediaInfo(audioPath);
    const waveform = await generateWaveformData(audioPath);

    // Create new audio track
    const trackId = newId();
    const now = new Date().toISOString();
    await db.insert(schema.tracks).values({
      id: trackId,
      projectId,
      name: trackName || `${clip.fileName} (audio)`,
      type: "audio",
      order: 0,
      createdAt: now,
      updatedAt: now,
    });

    // Mute audio on the source video clip since it's now extracted
    await db.update(schema.clips)
      .set({ audioMuted: 1, updatedAt: now })
      .where(eq(schema.clips.id, clipId));

    // Create audio clip linked to video clip
    await db.insert(schema.clips).values({
      id: audioId,
      trackId,
      type: "audio",
      filePath: audioFileName,
      fileName: `${clip.fileName}.wav`,
      duration: info.duration,
      trimStart: clip.trimStart,
      trimEnd: clip.trimEnd,
      offset: clip.offset,
      order: 0,
      sampleRate: info.sampleRate,
      channels: info.channels,
      format: "wav",
      waveformData: JSON.stringify(waveform),
      locked: 1,
      linkedClipId: clipId,
      createdAt: now,
      updatedAt: now,
    });

    return { success: true, result: { trackId, clipId: audioId } };
  },
};

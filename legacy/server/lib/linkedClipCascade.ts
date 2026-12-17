import { db, schema } from "../db/client";
import { eq, and } from "drizzle-orm";
import { newId } from "./nanoid";
import { copyFileSync } from "fs";
import { getFilePath } from "./video";

type ClipRow = typeof schema.clips.$inferSelect;

/**
 * Find all locked audio clips linked to a given video clip.
 */
export async function getLockedLinkedClips(videoClipId: string): Promise<ClipRow[]> {
  return db.select().from(schema.clips)
    .where(and(
      eq(schema.clips.linkedClipId, videoClipId),
      eq(schema.clips.locked, 1)
    ));
}

/**
 * Cascade a split operation to locked linked audio clips.
 * Splits each linked audio clip at the same relative point.
 * The new audio clip (second half) links to the new video clip.
 */
export async function cascadeSplit(
  videoClipId: string,
  splitPoint: number, // absolute time in source file where split occurred
  newVideoClipId: string, // the new video clip (second half)
  newVideoOffset: number, // offset of the new video clip
): Promise<void> {
  const linked = await getLockedLinkedClips(videoClipId);
  const now = new Date().toISOString();

  for (const audioClip of linked) {
    const audioTrimStart = audioClip.trimStart || 0;
    const audioTrimEnd = audioClip.trimEnd || audioClip.duration || 0;

    // Only split if the split point falls within this audio clip's trim range
    if (splitPoint <= audioTrimStart || splitPoint >= audioTrimEnd) continue;

    // Update original audio clip to end at split point
    await db.update(schema.clips).set({
      trimEnd: splitPoint,
      updatedAt: now,
    }).where(eq(schema.clips.id, audioClip.id));

    // Create new audio clip for the second half, linked to the new video clip
    const newAudioClipId = newId();
    const ext = audioClip.filePath.split(".").pop() || "wav";
    const newFileName = `${newAudioClipId}.${ext}`;
    copyFileSync(getFilePath(audioClip.filePath), getFilePath(newFileName));

    await db.insert(schema.clips).values({
      id: newAudioClipId,
      trackId: audioClip.trackId,
      type: "audio",
      filePath: newFileName,
      fileName: audioClip.fileName,
      duration: audioClip.duration,
      trimStart: splitPoint,
      trimEnd: audioTrimEnd,
      offset: newVideoOffset,
      order: (audioClip.order || 0) + 1,
      sampleRate: audioClip.sampleRate,
      channels: audioClip.channels,
      format: audioClip.format,
      waveformData: audioClip.waveformData,
      linkedClipId: newVideoClipId,
      locked: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
}

/**
 * Cascade a move operation to locked linked audio clips.
 * Applies the same offset delta.
 */
export async function cascadeMove(
  videoClipId: string,
  newOffset: number,
  oldOffset: number,
): Promise<void> {
  const linked = await getLockedLinkedClips(videoClipId);
  const delta = newOffset - oldOffset;
  const now = new Date().toISOString();

  for (const audioClip of linked) {
    const currentOffset = audioClip.offset || 0;
    await db.update(schema.clips).set({
      offset: Math.max(0, currentOffset + delta),
      updatedAt: now,
    }).where(eq(schema.clips.id, audioClip.id));
  }
}

/**
 * Cascade a trim operation to locked linked audio clips.
 * Mirrors the same trim deltas.
 */
export async function cascadeTrim(
  videoClipId: string,
  oldTrimStart: number,
  oldTrimEnd: number,
  newTrimStart: number,
  newTrimEnd: number,
  _oldOffset?: number,
): Promise<void> {
  const linked = await getLockedLinkedClips(videoClipId);
  const startDelta = newTrimStart - oldTrimStart;
  const endDelta = newTrimEnd - oldTrimEnd;
  const now = new Date().toISOString();

  for (const audioClip of linked) {
    const updates: Record<string, unknown> = { updatedAt: now };
    if (startDelta !== 0) {
      updates.trimStart = (audioClip.trimStart || 0) + startDelta;
      // Left-trim also shifts offset forward
      updates.offset = (audioClip.offset || 0) + startDelta;
    }
    if (endDelta !== 0) {
      updates.trimEnd = (audioClip.trimEnd || audioClip.duration || 0) + endDelta;
    }
    await db.update(schema.clips).set(updates).where(eq(schema.clips.id, audioClip.id));
  }
}

/**
 * Cascade a delete operation - delete all locked linked audio clips.
 */
export async function cascadeDelete(videoClipId: string): Promise<void> {
  const linked = await getLockedLinkedClips(videoClipId);
  for (const audioClip of linked) {
    await db.delete(schema.clips).where(eq(schema.clips.id, audioClip.id));
  }
}

/**
 * Drop or clamp zoom regions on a clip whose times now fall outside the
 * clip's effective duration. Call after trim or speed changes.
 *
 * Manual zoom rows (where `sourceHotspotIds IS NULL`) are clamped or
 * dropped in place. Hotspot-derived rows are regenerated from scratch via
 * `regenerateZoomsForClip` so they reflect the new effective duration
 * (and any hotspots that are now out of bounds become no-ops).
 */
export async function cleanupClipZooms(
  clipId: string,
  newEffectiveDur: number,
): Promise<void> {
  // Lazy-import to avoid a cycle (hotspotRegenerate imports from video.ts which we depend on).
  const { regenerateZoomsForClip } = await import("./hotspotRegenerate");

  const manualZooms = await db.select().from(schema.clipZooms)
    .where(eq(schema.clipZooms.clipId, clipId));
  const now = new Date().toISOString();
  for (const z of manualZooms) {
    if (z.sourceHotspotIds) continue; // derived rows are handled by regenerate below
    const tIn = z.transitionIn ?? 0.4;
    const tOut = z.transitionOut ?? 0.4;
    if (z.startTime >= newEffectiveDur) {
      await db.delete(schema.clipZooms).where(eq(schema.clipZooms.id, z.id));
      continue;
    }
    if (z.endTime > newEffectiveDur) {
      const newEnd = newEffectiveDur;
      const remainingHold = newEnd - z.startTime - tIn - tOut;
      if (remainingHold < 0.2) {
        await db.delete(schema.clipZooms).where(eq(schema.clipZooms.id, z.id));
      } else {
        await db.update(schema.clipZooms)
          .set({ endTime: newEnd, updatedAt: now })
          .where(eq(schema.clipZooms.id, z.id));
      }
    }
  }

  // Hotspots whose `time` now exceeds the new duration silently produce no
  // region (the clamp inside buildDerivedRegions handles it). Regenerate
  // recomputes from current hotspots.
  await regenerateZoomsForClip(clipId);

  // Effect windows live in the same clip-output time base; clamp them too.
  const { cleanupClipEffectWindows } = await import("./effectWindowOps");
  await cleanupClipEffectWindows(clipId, newEffectiveDur);
}

/**
 * Cascade a freeze frame gap into locked linked audio clips.
 * Splits audio at the freeze point and pushes remainder forward.
 */
export async function cascadeFreezeGap(
  videoClipId: string,
  freezePoint: number, // absolute time in source where freeze occurs
  _freezeDuration: number,
  remainderVideoClipId: string,
  remainderOffset: number,
): Promise<void> {
  const linked = await getLockedLinkedClips(videoClipId);
  const now = new Date().toISOString();

  for (const audioClip of linked) {
    const audioTrimStart = audioClip.trimStart || 0;
    const audioTrimEnd = audioClip.trimEnd || audioClip.duration || 0;

    if (freezePoint <= audioTrimStart || freezePoint >= audioTrimEnd) continue;

    // Trim original audio to end at freeze point
    await db.update(schema.clips).set({
      trimEnd: freezePoint,
      updatedAt: now,
    }).where(eq(schema.clips.id, audioClip.id));

    // Create remainder audio clip pushed forward by freeze duration
    const newAudioClipId = newId();
    const ext = audioClip.filePath.split(".").pop() || "wav";
    const newFileName = `${newAudioClipId}.${ext}`;
    copyFileSync(getFilePath(audioClip.filePath), getFilePath(newFileName));

    await db.insert(schema.clips).values({
      id: newAudioClipId,
      trackId: audioClip.trackId,
      type: "audio",
      filePath: newFileName,
      fileName: audioClip.fileName,
      duration: audioClip.duration,
      trimStart: freezePoint,
      trimEnd: audioTrimEnd,
      offset: remainderOffset,
      order: (audioClip.order || 0) + 2,
      sampleRate: audioClip.sampleRate,
      channels: audioClip.channels,
      format: audioClip.format,
      waveformData: audioClip.waveformData,
      linkedClipId: remainderVideoClipId,
      locked: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
}

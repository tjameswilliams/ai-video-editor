import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { getMediaInfo, getFilePath, runFFmpeg, computeEffectiveDuration, generateWaveformData } from "../video";
import { normalizeClipSource } from "../sourceNormalize";
import { generateThumbnails } from "../thumbnails";
import { extractFrameAtTime } from "../sceneDetection";
import { snapshotClip, snapshotAllClips, snapshotTrack, withUndo } from "../trackHelpers";
import { copyFileSync } from "fs";
import { resolve } from "path";
import { getUploadsDir } from "../config";
import { cascadeSplit, cascadeMove, cascadeTrim, cascadeDelete, cascadeFreezeGap } from "../linkedClipCascade";
import { effectUpdatesFromArgs } from "../effectFields";
import { applyEffectWindowArgs } from "../effectWindowOps";

/** Update transition references when a clip is split. Transitions that pointed to the original
 *  clip as clipAId (outgoing) should now point to the new clip (the second half), since that's
 *  the segment adjacent to whatever comes after. */
async function updateTransitionRefsAfterSplit(originalClipId: string, newClipId: string) {
  const transitions = await db.select().from(schema.transitions);
  for (const t of transitions) {
    if (t.clipAId === originalClipId) {
      // The original was the "outgoing" clip - the new clip (second half) is now adjacent to clipB
      await db.update(schema.transitions).set({ clipAId: newClipId, updatedAt: new Date().toISOString() })
        .where(eq(schema.transitions.id, t.id));
    }
    // clipBId stays pointing to original if the original was the "incoming" clip - the first half is still the one being transitioned into
  }
}

export const clipOpsTools: Record<string, ToolHandler> = {
  add_clip: async (args, projectId, undoContext) => {
    const filePath = args.file_path as string;
    const trackId = args.track_id as string | undefined;
    const trackName = args.track_name as string | undefined;
    const trackType = (args.track_type as string) || "video";
    const offset = (args.offset as number) || 0;

    const fullPath = getFilePath(filePath);
    // Library files (chat attachments, clip-hunt downloads) skip the upload
    // routes' normalization, so do it here before the probe: bakes rotation
    // and re-encodes preview-hostile codecs, refreshing any rows that already
    // point at the same file.
    await normalizeClipSource(filePath);
    const info = await getMediaInfo(fullPath);

    let targetTrackId = trackId;
    if (!targetTrackId) {
      // Create a new track
      const id = newId();
      const now = new Date().toISOString();
      await db.insert(schema.tracks).values({
        id,
        projectId,
        name: trackName || filePath,
        type: trackType,
        order: 0,
        createdAt: now,
        updatedAt: now,
      });
      targetTrackId = id;
    }

    const clipId = newId();
    const now = new Date().toISOString();
    const clipData: any = {
      id: clipId,
      trackId: targetTrackId,
      type: info.hasVideo ? "video" : "audio",
      filePath,
      fileName: filePath.split("/").pop() || filePath,
      duration: info.duration,
      trimStart: 0,
      trimEnd: info.duration,
      offset,
      order: 0,
      createdAt: now,
      updatedAt: now,
    };

    if (info.hasVideo) {
      clipData.width = info.width;
      clipData.height = info.height;
      clipData.frameRate = info.frameRate;
      clipData.codec = info.videoCodec;
      // Generate thumbnails
      const thumbDir = await generateThumbnails(clipId, fullPath, info.duration);
      clipData.thumbnailsPath = thumbDir;
    }

    if (info.hasAudio) {
      clipData.sampleRate = info.sampleRate;
      clipData.channels = info.channels;
      clipData.audioCodec = info.audioCodec;
      // Generate waveform for audio-only clips
      if (!info.hasVideo) {
        const waveform = await generateWaveformData(fullPath);
        clipData.waveformData = JSON.stringify(waveform);
      }
    }

    await db.insert(schema.clips).values(clipData);

    return { success: true, result: { clipId, trackId: targetTrackId, duration: info.duration } };
  },

  split_clip: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const time = args.time as number;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    const trimStart = clip.trimStart || 0;
    const trimEnd = clip.trimEnd || clip.duration || 0;
    const splitPoint = trimStart + time;

    if (splitPoint <= trimStart || splitPoint >= trimEnd) {
      return { success: false, result: "Split point is outside clip bounds" };
    }

    return withUndo({
      undoContext,
      projectId,
      toolName: "split_clip",
      label: "Split clip",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        // Update existing clip to end at split point
        await db.update(schema.clips).set({
          trimEnd: splitPoint,
          updatedAt: new Date().toISOString(),
        }).where(eq(schema.clips.id, clipId));

        // Create new clip starting from split point
        const newClipId = newId();
        const now = new Date().toISOString();
        const newOffset = (clip.offset || 0) + time;

        await db.insert(schema.clips).values({
          id: newClipId,
          trackId: clip.trackId,
          type: clip.type,
          filePath: clip.filePath,
          fileName: clip.fileName,
          duration: clip.duration,
          trimStart: splitPoint,
          trimEnd: trimEnd,
          offset: newOffset,
          order: (clip.order || 0) + 1,
          width: clip.width,
          height: clip.height,
          frameRate: clip.frameRate,
          codec: clip.codec,
          thumbnailsPath: clip.thumbnailsPath,
          sampleRate: clip.sampleRate,
          channels: clip.channels,
          format: clip.format,
          waveformData: clip.waveformData,
          linkedClipId: clip.linkedClipId,
          flipH: clip.flipH,
          flipV: clip.flipV,
          rotation: clip.rotation,
          reverse: clip.reverse,
          createdAt: now,
          updatedAt: now,
        });

        // Cascade to locked linked audio clips
        if (clip.type === "video") {
          await cascadeSplit(clipId, splitPoint, newClipId, newOffset);
        }

        // Update transition references - transitions "after" the original now point to the new clip
        await updateTransitionRefsAfterSplit(clipId, newClipId);

        return { result: { clip1Id: clipId, clip2Id: newClipId } };
      },
      snapshotAfter: async () => [await snapshotClip(clipId), await snapshotClip(newId())],
    });
  },

  trim_clip: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const trimStart = args.trim_start as number | undefined;
    const trimEnd = args.trim_end as number | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    return withUndo({
      undoContext,
      projectId,
      toolName: "trim_clip",
      label: "Trim clip",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        const oldTs = clip.trimStart || 0;
        const oldTe = clip.trimEnd || clip.duration || 0;
        const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
        if (trimStart !== undefined) updates.trimStart = trimStart;
        if (trimEnd !== undefined) updates.trimEnd = trimEnd;
        await db.update(schema.clips).set(updates).where(eq(schema.clips.id, clipId));

        // Cascade to locked linked audio
        if (clip.type === "video") {
          await cascadeTrim(clipId, oldTs, oldTe, trimStart ?? oldTs, trimEnd ?? oldTe);
        }
        return { result: "Clip trimmed" };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },

  move_clip: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const offset = args.offset as number;
    const newTrackId = args.track_id as string | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    return withUndo({
      undoContext,
      projectId,
      toolName: "move_clip",
      label: "Move clip",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        const oldOffset = clip.offset || 0;
        const updates: Record<string, unknown> = { offset, updatedAt: new Date().toISOString() };
        if (newTrackId) updates.trackId = newTrackId;
        await db.update(schema.clips).set(updates).where(eq(schema.clips.id, clipId));

        // Cascade to locked linked audio (offset change only, not track change)
        if (clip.type === "video") {
          await cascadeMove(clipId, offset, oldOffset);
        }
        return { result: "Clip moved" };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },

  close_track_gaps: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const startTime = args.start_time as number | undefined;

    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    if (!track) return { success: false, result: "Track not found" };

    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
    if (clips.length === 0) return { success: false, result: "Track has no clips" };

    // Pack in timeline order; ties broken by the stored order field so two
    // clips stacked at the same offset keep a stable sequence.
    const sorted = [...clips].sort(
      (a, b) => (a.offset || 0) - (b.offset || 0) || (a.order || 0) - (b.order || 0)
    );

    // cascadeMove can shift locked linked audio on other tracks, so snapshot
    // the whole project's clips for undo (same as remove_track_silence).
    const allTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
    const snapshotAll = async () =>
      (await Promise.all(allTracks.map((t: typeof schema.tracks.$inferSelect) => snapshotAllClips(t.id)))).flat();

    return withUndo({
      undoContext,
      projectId,
      toolName: "close_track_gaps",
      label: "Close track gaps",
      snapshotBefore: async () => ({ snapshots: await snapshotAll() }),
      execute: async () => {
        const now = new Date().toISOString();
        let cursor = startTime ?? (sorted[0].offset || 0);
        let moved = 0;
        for (let i = 0; i < sorted.length; i++) {
          const clip = sorted[i];
          const oldOffset = clip.offset || 0;
          const rawDur = (clip.trimEnd || clip.duration || 0) - (clip.trimStart || 0);
          const effective = computeEffectiveDuration(
            rawDur, clip.speed || 1, clip.speedRampIn || 0, clip.speedRampOut || 0
          );
          const needsMove = Math.abs(oldOffset - cursor) > 0.0001;
          if (needsMove || (clip.order || 0) !== i) {
            await db.update(schema.clips)
              .set({ offset: cursor, order: i, updatedAt: now })
              .where(eq(schema.clips.id, clip.id));
            if (needsMove) {
              moved++;
              if (clip.type === "video") await cascadeMove(clip.id, cursor, oldOffset);
            }
          }
          cursor += effective;
        }
        return {
          result: {
            clips: sorted.length,
            moved,
            trackEnd: cursor,
            message: `Aligned ${sorted.length} clips end to end (${moved} moved).`,
          },
        };
      },
      snapshotAfter: snapshotAll,
    });
  },

  delete_clip: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    return withUndo({
      undoContext,
      projectId,
      toolName: "delete_clip",
      label: "Delete clip",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        // Cascade delete to locked linked audio first
        if (clip.type === "video") {
          await cascadeDelete(clipId);
        }
        // Clean up transitions referencing this clip
        const transitions = await db.select().from(schema.transitions);
        for (const t of transitions) {
          if (t.clipAId === clipId || t.clipBId === clipId) {
            await db.delete(schema.transitions).where(eq(schema.transitions.id, t.id));
          }
        }
        await db.delete(schema.clips).where(eq(schema.clips.id, clipId));
        return { result: "Clip deleted" };
      },
      snapshotAfter: async () => [{ table: "clips" as const, id: clipId, row: null }],
    });
  },

  duplicate_clip: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const offset = args.offset as number | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    const newClipId = newId();
    const now = new Date().toISOString();
    const effectiveDur = (clip.trimEnd || clip.duration || 0) - (clip.trimStart || 0);
    const newOffset = offset ?? ((clip.offset || 0) + effectiveDur);

    // Copy the media file
    const ext = clip.filePath.split(".").pop() || "mp4";
    const newFileName = `${newClipId}.${ext}`;
    copyFileSync(getFilePath(clip.filePath), getFilePath(newFileName));

    await db.insert(schema.clips).values({
      ...clip,
      id: newClipId,
      filePath: newFileName,
      offset: newOffset,
      order: (clip.order || 0) + 1,
      createdAt: now,
      updatedAt: now,
    } as any);

    return { success: true, result: { newClipId, offset: newOffset } };
  },

  freeze_frame: async (args, projectId) => {
    const clipId = args.clip_id as string;
    const time = args.time as number; // time within the clip (relative to trimStart)
    const freezeDuration = (args.duration as number) || 3;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (clip.type !== "video") return { success: false, result: "Freeze frame only works on video clips" };

    const filePath = getFilePath(clip.filePath);
    const trimStart = clip.trimStart || 0;
    const trimEnd = clip.trimEnd || clip.duration || 0;
    const clipOffset = clip.offset || 0;

    // Absolute time in source file for the frame
    const frameTime = trimStart + time;
    if (frameTime < trimStart || frameTime > trimEnd) {
      return { success: false, result: "Time is outside clip bounds" };
    }

    // 1. Extract the frame as an image
    const frameId = newId();
    const frameName = `freeze_${frameId}.jpg`;
    const framePath = resolve(getUploadsDir(), frameName);
    const extractResult = await extractFrameAtTime(filePath, frameTime, framePath);
    if (!extractResult.success) {
      return { success: false, result: `Frame extraction failed: ${extractResult.error}` };
    }

    // 2. Convert the frame to a short video (still image as video) for timeline compatibility
    const stillVideoName = `still_${frameId}.mp4`;
    const stillVideoPath = resolve(getUploadsDir(), stillVideoName);
    const info = await getMediaInfo(filePath);
    const fps = info.frameRate || 30;
    const ffResult = await runFFmpeg([
      "-loop", "1",
      "-i", framePath,
      "-c:v", "libx264",
      "-t", freezeDuration.toString(),
      "-pix_fmt", "yuv420p",
      "-r", fps.toString(),
      stillVideoPath,
    ]);
    if (!ffResult.success) {
      return { success: false, result: `Still video creation failed: ${ffResult.error}` };
    }

    const now = new Date().toISOString();

    // 3. Split the original clip at the freeze point
    // Update original clip to end at the freeze point
    await db.update(schema.clips).set({
      trimEnd: frameTime,
      updatedAt: now,
    }).where(eq(schema.clips.id, clipId));

    // 4. Insert the freeze frame clip
    const freezeClipId = newId();
    const freezeOffset = clipOffset + time;
    await db.insert(schema.clips).values({
      id: freezeClipId,
      trackId: clip.trackId,
      type: "video",
      filePath: stillVideoName,
      fileName: `Freeze Frame`,
      duration: freezeDuration,
      trimStart: 0,
      trimEnd: freezeDuration,
      offset: freezeOffset,
      order: (clip.order || 0) + 1,
      width: info.width,
      height: info.height,
      frameRate: fps,
      // The still is extracted from the raw source file, so it needs the same
      // orientation fixes as the clip it was pulled from.
      flipH: clip.flipH,
      flipV: clip.flipV,
      rotation: clip.rotation,
      createdAt: now,
      updatedAt: now,
    });

    // 5. Insert the remainder of the original clip
    const remainderClipId = newId();
    const remainderOffset = freezeOffset + freezeDuration;

    // Copy the original file for the remainder
    const remainderExt = clip.filePath.split(".").pop() || "mp4";
    const remainderFileName = `${remainderClipId}.${remainderExt}`;
    copyFileSync(getFilePath(clip.filePath), getFilePath(remainderFileName));

    await db.insert(schema.clips).values({
      id: remainderClipId,
      trackId: clip.trackId,
      type: "video",
      filePath: remainderFileName,
      fileName: clip.fileName,
      duration: clip.duration,
      trimStart: frameTime,
      trimEnd: trimEnd,
      offset: remainderOffset,
      order: (clip.order || 0) + 2,
      width: clip.width,
      height: clip.height,
      frameRate: clip.frameRate,
      codec: clip.codec,
      thumbnailsPath: clip.thumbnailsPath,
      flipH: clip.flipH,
      flipV: clip.flipV,
      rotation: clip.rotation,
      reverse: clip.reverse,
      createdAt: now,
      updatedAt: now,
    });

    // Cascade freeze gap to locked linked audio
    await cascadeFreezeGap(clipId, frameTime, freezeDuration, remainderClipId, remainderOffset);

    // Update transition references - transitions "after" the original now point to the remainder
    await updateTransitionRefsAfterSplit(clipId, remainderClipId);

    return {
      success: true,
      result: {
        message: `Freeze frame inserted at ${time.toFixed(1)}s for ${freezeDuration}s`,
        freezeClipId,
        remainderClipId,
        frameImagePath: frameName,
        freezeOffset,
      },
    };
  },

  set_clip_lock: async (args) => {
    const clipId = args.clip_id as string;
    const locked = args.locked as boolean;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (!clip.linkedClipId) return { success: false, result: "Clip is not linked to a video clip" };

    await db.update(schema.clips).set({
      locked: locked ? 1 : 0,
      updatedAt: new Date().toISOString(),
    }).where(eq(schema.clips.id, clipId));

    return { success: true, result: locked ? "Audio locked to video" : "Audio unlocked from video" };
  },

  set_clip_speed: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const speed = args.speed as number;
    const preservePitch = args.preserve_pitch !== false;
    const speedRampIn = (args.speed_ramp_in as number) || 0;
    const speedRampOut = (args.speed_ramp_out as number) || 0;

    if (speed < 0.25 || speed > 4) {
      return { success: false, result: "Speed must be between 0.25 and 4.0" };
    }

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    const oldSpeed = clip.speed || 1;
    const trimStart = clip.trimStart || 0;
    const trimEnd = clip.trimEnd || clip.duration || 0;
    const rawDur = trimEnd - trimStart;
    const oldEffective = computeEffectiveDuration(rawDur, oldSpeed, clip.speedRampIn || 0, clip.speedRampOut || 0);
    const newEffective = computeEffectiveDuration(rawDur, speed, speedRampIn, speedRampOut);
    const delta = newEffective - oldEffective;
    const clipEnd = (clip.offset || 0) + oldEffective;

    return withUndo({
      undoContext, projectId, toolName: "set_clip_speed",
      label: `Set speed to ${speed}x${speedRampIn || speedRampOut ? " with ramp" : ""}`,
      snapshotBefore: async () => {
        const allClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, clip.trackId));
        return { snapshots: allClips.map((c) => ({ table: "clips" as const, id: c.id, row: c as unknown as Record<string, unknown> })) };
      },
      execute: async () => {
        const now = new Date().toISOString();
        await db.update(schema.clips).set({
          speed, preservePitch: preservePitch ? 1 : 0,
          speedRampIn, speedRampOut, updatedAt: now,
        }).where(eq(schema.clips.id, clipId));

        // Ripple: shift all subsequent clips on the same track
        if (delta !== 0) {
          const trackClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, clip.trackId));
          for (const tc of trackClips) {
            if (tc.id === clipId) continue;
            const tcOffset = tc.offset || 0;
            if (tcOffset >= clipEnd - 0.01) {
              await db.update(schema.clips).set({
                offset: Math.max(0, tcOffset + delta), updatedAt: now,
              }).where(eq(schema.clips.id, tc.id));
              // Cascade move to locked linked audio
              if (tc.type === "video") {
                await cascadeMove(tc.id, tcOffset + delta, tcOffset);
              }
            }
          }
        }

        const parts = [`Speed set to ${speed}x`];
        if (preservePitch) parts.push("(pitch preserved)");
        if (speedRampIn > 0) parts.push(`ramp in: ${speedRampIn}s`);
        if (speedRampOut > 0) parts.push(`ramp out: ${speedRampOut}s`);
        return { result: parts.join(", ") };
      },
      snapshotAfter: async () => {
        const allClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, clip.trackId));
        return allClips.map((c) => ({ table: "clips" as const, id: c.id, row: c as unknown as Record<string, unknown> }));
      },
    });
  },

  set_clip_chroma_key: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const enabled = args.enabled as boolean;
    const color = (args.color as string) || "#00ff00";
    const similarity = (args.similarity as number) ?? 0.3;
    const blend = (args.blend as number) ?? 0.05;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (clip.type !== "video") return { success: false, result: "Chroma key only works on video clips" };

    return withUndo({
      undoContext, projectId, toolName: "set_clip_chroma_key",
      label: enabled ? "Enable chroma key" : "Disable chroma key",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        const updates: Record<string, unknown> = {
          chromaKeyEnabled: enabled ? 1 : 0,
          updatedAt: new Date().toISOString(),
        };
        if (enabled) {
          updates.chromaKeyColor = color;
          updates.chromaKeySimilarity = similarity;
          updates.chromaKeyBlend = blend;
        }
        await db.update(schema.clips).set(updates).where(eq(schema.clips.id, clipId));
        return { result: enabled ? `Chroma key enabled (color: ${color}, tolerance: ${similarity}, softness: ${blend})` : "Chroma key disabled" };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },

  /**
   * Switch a GPU effect (chromatic aberration, VHS, CRT, chroma key) on or
   * off for one clip, or tune its parameters. Track-level settings apply to
   * every clip; a clip that enables the same effect overrides them.
   */
  set_clip_effect: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (clip.type !== "video") return { success: false, result: "Effects only apply to video clips" };
    const parsed = effectUpdatesFromArgs(args);
    if (!parsed.ok) return { success: false, result: parsed.error };

    return withUndo({
      undoContext, projectId, toolName: "set_clip_effect",
      label: `Clip effect: ${parsed.summary}`,
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        await db.update(schema.clips)
          .set({ ...parsed.updates, updatedAt: new Date().toISOString() })
          .where(eq(schema.clips.id, clipId));
        const timing = await applyEffectWindowArgs({ clipId }, args.effect as string, args);
        if (!timing.ok) return { result: `Clip effect updated: ${parsed.summary}, but timing was rejected: ${timing.error}` };
        return { result: `Clip effect updated: ${parsed.summary}${timing.summary ? `, ${timing.summary}` : ""}` };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },

  set_clip_fade: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    const fadeIn = args.fade_in as number | undefined;
    const fadeOut = args.fade_out as number | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    return withUndo({
      undoContext, projectId, toolName: "set_clip_fade",
      label: "Set clip fade",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
        if (fadeIn !== undefined) updates.fadeIn = fadeIn;
        if (fadeOut !== undefined) updates.fadeOut = fadeOut;
        await db.update(schema.clips).set(updates).where(eq(schema.clips.id, clipId));
        const parts = [];
        if (fadeIn !== undefined) parts.push(`fade in: ${fadeIn}s`);
        if (fadeOut !== undefined) parts.push(`fade out: ${fadeOut}s`);
        return { result: parts.join(", ") || "Fade updated" };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },

  set_clip_canvas_transform: async (args, projectId, undoContext) => {
    const clipId = args.clip_id as string;
    // All positions/sizes are percentages of the output frame (0-100).
    // x/y are the CENTER of the clip; width/height are its size as a % of output.
    const x = args.x as number | undefined;
    const y = args.y as number | undefined;
    const width = args.width as number | undefined;
    const height = args.height as number | undefined;
    const flipH = args.flip_h as boolean | undefined;
    const flipV = args.flip_v as boolean | undefined;
    const rotation = args.rotation as number | undefined;
    const reverse = args.reverse as boolean | undefined;

    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };
    if (clip.type !== "video") return { success: false, result: "Canvas transform only applies to video clips" };

    if (x === undefined && y === undefined && width === undefined && height === undefined &&
        flipH === undefined && flipV === undefined && rotation === undefined && reverse === undefined) {
      return { success: false, result: "Provide at least one of x, y, width, height, flip_h, flip_v, rotation, reverse" };
    }
    // Guard against nonsensical sizes; positions may go negative/over 100 for partial offscreen placement.
    if ((width !== undefined && width <= 0) || (height !== undefined && height <= 0)) {
      return { success: false, result: "width and height must be greater than 0" };
    }
    if (rotation !== undefined && ![0, 90, 180, 270].includes(rotation)) {
      return { success: false, result: "rotation must be 0, 90, 180, or 270 (clockwise degrees)" };
    }

    return withUndo({
      undoContext, projectId, toolName: "set_clip_canvas_transform",
      label: "Set clip canvas transform",
      snapshotBefore: async () => ({ snapshots: [await snapshotClip(clipId)] }),
      execute: async () => {
        const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
        if (x !== undefined) updates.canvasX = x;
        if (y !== undefined) updates.canvasY = y;
        if (width !== undefined) updates.canvasWidth = width;
        if (height !== undefined) updates.canvasHeight = height;
        if (flipH !== undefined) updates.flipH = flipH ? 1 : 0;
        if (flipV !== undefined) updates.flipV = flipV ? 1 : 0;
        if (rotation !== undefined) updates.rotation = rotation;
        if (reverse !== undefined) updates.reverse = reverse ? 1 : 0;
        await db.update(schema.clips).set(updates).where(eq(schema.clips.id, clipId));
        const parts = [];
        if (x !== undefined || y !== undefined) {
          parts.push(`position (${x ?? clip.canvasX ?? 50}%, ${y ?? clip.canvasY ?? 50}%)`);
        }
        if (width !== undefined || height !== undefined) {
          parts.push(`size ${width ?? clip.canvasWidth ?? 100}%×${height ?? clip.canvasHeight ?? 100}%`);
        }
        if (flipH !== undefined) parts.push(`flip horizontal ${flipH ? "on" : "off"}`);
        if (flipV !== undefined) parts.push(`flip vertical ${flipV ? "on" : "off"}`);
        if (rotation !== undefined) parts.push(`rotation ${rotation} degrees`);
        if (reverse !== undefined) parts.push(`reverse ${reverse ? "on (audio stays forward)" : "off"}`);
        return { result: `Canvas transform set: ${parts.join(", ")}` };
      },
      snapshotAfter: async () => [await snapshotClip(clipId)],
    });
  },
};

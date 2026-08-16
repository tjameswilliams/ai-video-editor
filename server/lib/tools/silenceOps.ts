import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { getFilePath, type SilenceInterval } from "../video";
import * as videoLib from "../video";
import { snapshotAllClips, withUndo } from "../trackHelpers";
import { getLockedLinkedClips, cleanupClipZooms } from "../linkedClipCascade";

type ClipRow = typeof schema.clips.$inferSelect;
type TrackRow = typeof schema.tracks.$inferSelect;

const DEFAULT_NOISE_DB = -30;
const DEFAULT_MIN_SILENCE = 0.5;
const DEFAULT_PADDING = 0.1;
/** Don't bother cutting a region that, after padding, is shorter than this. */
const MIN_CUTTABLE = 0.1;

export interface Seg {
  start: number; // source-file seconds
  end: number; // source-file seconds
  kind: "speech" | "silence";
}

/**
 * Resolve which file actually carries the speech for a clip. If a video clip
 * has its audio extracted to a locked linked audio clip, that wav is the real
 * audio; otherwise use the clip's own file (video has embedded audio).
 */
async function resolveAudioSource(clip: ClipRow): Promise<{ filePath: string }> {
  if (clip.type === "video") {
    const linked = await getLockedLinkedClips(clip.id);
    if (linked.length > 0) return { filePath: getFilePath(linked[0].filePath) };
  }
  return { filePath: getFilePath(clip.filePath) };
}

/** Padded, in-bounds cut regions (source seconds) safe to remove/speed without clipping speech. */
export function computeCuts(
  silences: SilenceInterval[],
  trimStart: number,
  trimEnd: number,
  padding: number,
): Array<{ start: number; end: number }> {
  const cuts: Array<{ start: number; end: number }> = [];
  for (const s of silences) {
    if (s.end <= trimStart || s.start >= trimEnd) continue; // outside the visible clip region
    const cs = Math.max(trimStart, s.start + padding);
    const ce = Math.min(trimEnd, s.end - padding);
    if (ce - cs >= MIN_CUTTABLE) cuts.push({ start: cs, end: ce });
  }
  // Merge any accidental overlaps (defensive - silencedetect is already ordered & disjoint).
  cuts.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c.start <= last.end) last.end = Math.max(last.end, c.end);
    else merged.push({ ...c });
  }
  return merged;
}

/** Split [trimStart, trimEnd] into alternating speech/silence segments around the cut regions. */
export function buildSegments(
  cuts: Array<{ start: number; end: number }>,
  trimStart: number,
  trimEnd: number,
): Seg[] {
  const segs: Seg[] = [];
  let cursor = trimStart;
  for (const cut of cuts) {
    if (cut.start > cursor + 0.001) segs.push({ start: cursor, end: cut.start, kind: "speech" });
    segs.push({ start: cut.start, end: cut.end, kind: "silence" });
    cursor = cut.end;
  }
  if (cursor < trimEnd - 0.001) segs.push({ start: cursor, end: trimEnd, kind: "speech" });
  return segs;
}

const detect_silence: ToolHandler = async (args) => {
  const clipId = args.clip_id as string;
  const noiseDb = (args.noise_db as number) ?? DEFAULT_NOISE_DB;
  const minSilence = (args.min_silence as number) ?? DEFAULT_MIN_SILENCE;
  const padding = (args.padding as number) ?? DEFAULT_PADDING;

  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return { success: false, result: "Clip not found" };

  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;

  const { filePath } = await resolveAudioSource(clip);
  const silences = await videoLib.detectSilences(filePath, { noiseDb, minDurationSec: minSilence });
  const cuts = computeCuts(silences, trimStart, trimEnd, padding);

  // Report clip-relative times (relative to clip start) so they map directly onto split_clip's `time`.
  const regions = cuts.map((c) => ({
    cut_start: Math.round((c.start - trimStart) * 1000) / 1000,
    cut_end: Math.round((c.end - trimStart) * 1000) / 1000,
    duration: Math.round((c.end - c.start) * 1000) / 1000,
  }));
  const totalSilence = regions.reduce((sum, r) => sum + r.duration, 0);

  return {
    success: true,
    result: {
      message: regions.length === 0
        ? `No dead air found (threshold ${noiseDb}dB, min ${minSilence}s).`
        : `Found ${regions.length} dead section(s) totaling ${totalSilence.toFixed(1)}s. Times are clip-relative; boundaries already padded by ${padding}s so they sit inside the silence, not on speech.`,
      regions,
      totalSilenceSeconds: Math.round(totalSilence * 1000) / 1000,
      hint: "To act on these, prefer remove_silence (it splits and removes/speeds these regions atomically). Use these regions for inspection or manual split_clip calls.",
    },
  };
};

/**
 * Restructure one clip into the given segments, reusing its file (non-destructive
 * trimming). The first kept segment reuses the original clip row/id (preserving
 * transition & zoom references); the rest become new clips laid out contiguously.
 * Returns the ordered new clip ids paired with their offsets, for cascading.
 */
async function rebuildClip(
  clip: ClipRow,
  segs: Seg[],
  action: "remove" | "speed_up",
  speed: number,
  preservePitch: boolean,
  startOffset: number,
  now: string,
  linkOverride?: (index: number) => string | null,
): Promise<{ pieces: Array<{ id: string; offset: number }>; totalEffective: number }> {
  const kept = segs.filter((s) => !(action === "remove" && s.kind === "silence"));
  const pieces: Array<{ id: string; offset: number }> = [];
  let off = startOffset;

  for (let i = 0; i < kept.length; i++) {
    const seg = kept[i];
    const raw = seg.end - seg.start;
    const segSpeed = action === "speed_up" && seg.kind === "silence" ? speed : 1;
    const eff = raw / segSpeed;
    const linkedClipId = linkOverride ? linkOverride(i) : clip.linkedClipId;

    if (i === 0) {
      // Reuse the original row for the first kept segment.
      await db.update(schema.clips).set({
        trimStart: seg.start,
        trimEnd: seg.end,
        offset: off,
        speed: segSpeed,
        preservePitch: preservePitch ? 1 : 0,
        speedRampIn: 0,
        speedRampOut: 0,
        ...(linkOverride ? { linkedClipId } : {}),
        updatedAt: now,
      }).where(eq(schema.clips.id, clip.id));
      pieces.push({ id: clip.id, offset: off });
    } else {
      const id = newId();
      await db.insert(schema.clips).values({
        ...clip,
        id,
        trimStart: seg.start,
        trimEnd: seg.end,
        offset: off,
        speed: segSpeed,
        preservePitch: preservePitch ? 1 : 0,
        speedRampIn: 0,
        speedRampOut: 0,
        linkedClipId,
        order: (clip.order || 0) + i,
        // Don't carry per-clip overlays/zooms onto the duplicated tail pieces.
        thumbnailsPath: clip.thumbnailsPath,
        createdAt: now,
        updatedAt: now,
      } as ClipRow);
      pieces.push({ id, offset: off });
    }
    off += eff;
  }

  return { pieces, totalEffective: off - startOffset };
}

/** Ripple clips after `afterOffset` on a track by `delta` seconds. */
async function rippleTrack(
  trackId: string,
  afterOffset: number,
  delta: number,
  excludeIds: Set<string>,
  now: string,
): Promise<void> {
  if (delta === 0) return;
  const trackClips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
  for (const tc of trackClips) {
    if (excludeIds.has(tc.id)) continue;
    const tcOffset = tc.offset || 0;
    if (tcOffset >= afterOffset - 0.01) {
      await db.update(schema.clips).set({
        offset: Math.max(0, tcOffset + delta),
        updatedAt: now,
      }).where(eq(schema.clips.id, tc.id));
    }
  }
}

/**
 * Ripple EVERY track in the project after `afterOffset` by `delta`. Used by
 * track-level silence removal on a reaction track: closing dead air in the
 * commentary must shift the paired Source-track clips (and everything else) by
 * the same amount so the sync captured at record time is preserved.
 */
async function rippleAllTracks(
  projectId: string,
  afterOffset: number,
  delta: number,
  excludeIds: Set<string>,
  now: string,
): Promise<void> {
  if (delta === 0) return;
  const tracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  for (const t of tracks) {
    await rippleTrack(t.id, afterOffset, delta, excludeIds, now);
  }
}

/** A sync-locked reaction segment (source-playing PiP span) - protected from
 *  silence cuts. Distinct from an extracted-audio clip, which is also `locked`
 *  but carries a `linkedClipId`. */
function isProtectedReactionClip(clip: ClipRow): boolean {
  return !!clip.locked && !clip.linkedClipId && clip.type === "video";
}

const remove_silence: ToolHandler = async (args, projectId, undoContext) => {
  const clipId = args.clip_id as string;
  const action = (args.action as "remove" | "speed_up") || "remove";
  const speed = (args.speed as number) ?? 4;
  const preservePitch = args.preserve_pitch !== false;
  const noiseDb = (args.noise_db as number) ?? DEFAULT_NOISE_DB;
  const minSilence = (args.min_silence as number) ?? DEFAULT_MIN_SILENCE;
  const padding = (args.padding as number) ?? DEFAULT_PADDING;

  if (action !== "remove" && action !== "speed_up") {
    return { success: false, result: "action must be 'remove' or 'speed_up'" };
  }
  if (action === "speed_up" && (speed < 1.25 || speed > 8)) {
    return { success: false, result: "speed must be between 1.25 and 8 for speed_up" };
  }

  const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
  if (!clip) return { success: false, result: "Clip not found" };

  // Reaction-aware guard: this single-clip tool ripples only the clip's own
  // track, which would slide a reaction take out of sync with its paired Source
  // track. Route reaction tracks to remove_track_silence (skips locked spans,
  // ripples all tracks together).
  if (isProtectedReactionClip(clip)) {
    return { success: false, result: "This is a sync-locked reaction segment (a source is playing under your PiP). Don't cut inside it - call remove_track_silence on the whole reaction track so the Source clips stay aligned." };
  }
  const siblings = await db.select().from(schema.clips).where(eq(schema.clips.trackId, clip.trackId));
  if (siblings.some(isProtectedReactionClip)) {
    return { success: false, result: `This clip is on a reaction track that has sync-locked source segments. Use remove_track_silence(track_id="${clip.trackId}") instead, so cutting your commentary keeps the Source clips lined up.` };
  }

  // Keep the math exact: this tool assumes the clip plays at 1x with no ramps.
  if ((clip.speed || 1) !== 1 || (clip.speedRampIn || 0) !== 0 || (clip.speedRampOut || 0) !== 0) {
    return { success: false, result: "Clip already has a speed change or ramp. Reset it to 1x before removing dead air." };
  }

  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  const offset = clip.offset || 0;
  const originalEffective = trimEnd - trimStart;

  const { filePath } = await resolveAudioSource(clip);
  const silences = await videoLib.detectSilences(filePath, { noiseDb, minDurationSec: minSilence });
  const cuts = computeCuts(silences, trimStart, trimEnd, padding);

  if (cuts.length === 0) {
    return { success: true, result: { message: "No dead air detected - nothing changed.", regionsCut: 0 } };
  }

  const segs = buildSegments(cuts, trimStart, trimEnd);
  const linked = clip.type === "video" ? await getLockedLinkedClips(clip.id) : [];

  return withUndo({
    undoContext,
    projectId,
    toolName: "remove_silence",
    label: action === "remove" ? "Remove dead air" : "Speed up dead air",
    snapshotBefore: async () => {
      const trackIds = new Set<string>([clip.trackId, ...linked.map((l) => l.trackId)]);
      const snapshots = (await Promise.all([...trackIds].map((t) => snapshotAllClips(t)))).flat();
      return { snapshots };
    },
    execute: async () => {
      const now = new Date().toISOString();

      // 1. Rebuild the primary clip.
      const { pieces, totalEffective } = await rebuildClip(
        clip, segs, action, speed, preservePitch, offset, now,
      );
      const delta = totalEffective - originalEffective;

      // 2. Cascade the identical layout onto each locked linked audio clip,
      //    linking each audio piece to the matching new video piece.
      const newClipIds = new Set<string>(pieces.map((p) => p.id));
      for (const audio of linked) {
        const { pieces: audioPieces } = await rebuildClip(
          audio, segs, action, speed, preservePitch, audio.offset || 0, now,
          (i) => pieces[i]?.id ?? null,
        );
        for (const ap of audioPieces) newClipIds.add(ap.id);
        await rippleTrack(audio.trackId, (audio.offset || 0) + originalEffective, delta, newClipIds, now);
      }

      // 3. Ripple downstream clips on the primary track.
      await rippleTrack(clip.trackId, offset + originalEffective, delta, newClipIds, now);

      // 4. Clamp/regenerate zooms on the retained first piece against its new duration.
      const firstSeg = segs.find((s) => !(action === "remove" && s.kind === "silence"));
      if (firstSeg) {
        const firstSpeed = action === "speed_up" && firstSeg.kind === "silence" ? speed : 1;
        await cleanupClipZooms(clip.id, (firstSeg.end - firstSeg.start) / firstSpeed)
          .catch((e) => console.warn("[silence] cleanupClipZooms failed", e));
      }

      const removedCount = segs.filter((s) => s.kind === "silence").length;
      const verb = action === "remove" ? "Removed" : `Sped up (${speed}x)`;
      return {
        result: {
          message: `${verb} ${removedCount} dead section(s). Timeline ${delta < 0 ? "tightened" : "changed"} by ${Math.abs(delta).toFixed(1)}s. Clip is now ${pieces.length} piece(s).`,
          action,
          regionsCut: removedCount,
          deltaSeconds: Math.round(delta * 1000) / 1000,
          pieceCount: pieces.length,
        },
      };
    },
    snapshotAfter: async () => {
      const trackIds = new Set<string>([clip.trackId, ...linked.map((l) => l.trackId)]);
      return (await Promise.all([...trackIds].map((t) => snapshotAllClips(t)))).flat();
    },
  });
};

/**
 * Remove (or speed up) dead air across a WHOLE track, honoring reaction sync:
 * sync-locked source-playing spans are never cut, only the commentary between
 * them is tightened, and every track ripples together so the paired Source
 * clips stay lined up with the reaction. This is the tool for "cut the silence
 * out of my reaction recording".
 */
const remove_track_silence: ToolHandler = async (args, projectId, undoContext) => {
  const trackId = args.track_id as string;
  const action = (args.action as "remove" | "speed_up") || "remove";
  const speed = (args.speed as number) ?? 4;
  const preservePitch = args.preserve_pitch !== false;
  const noiseDb = (args.noise_db as number) ?? DEFAULT_NOISE_DB;
  const minSilence = (args.min_silence as number) ?? DEFAULT_MIN_SILENCE;
  const padding = (args.padding as number) ?? DEFAULT_PADDING;

  if (action !== "remove" && action !== "speed_up") {
    return { success: false, result: "action must be 'remove' or 'speed_up'" };
  }
  if (action === "speed_up" && (speed < 1.25 || speed > 8)) {
    return { success: false, result: "speed must be between 1.25 and 8 for speed_up" };
  }

  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
  if (!track) return { success: false, result: "Track not found" };

  const clipsAtStart = (await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId)))
    .sort((a: ClipRow, b: ClipRow) => (a.offset || 0) - (b.offset || 0));
  // Cuttable = not a protected reaction span, at 1x with no ramps.
  const targetIds = clipsAtStart
    .filter((c: ClipRow) => !isProtectedReactionClip(c) && !c.locked
      && (c.speed || 1) === 1 && (c.speedRampIn || 0) === 0 && (c.speedRampOut || 0) === 0)
    .map((c: ClipRow) => c.id);
  const protectedCount = clipsAtStart.filter(isProtectedReactionClip).length;

  if (targetIds.length === 0) {
    return { success: true, result: { message: "No cuttable clips on this track (all locked or already sped).", regionsCut: 0 } };
  }

  const allTracks = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));
  const snapshotAll = async () => (await Promise.all(allTracks.map((t: TrackRow) => snapshotAllClips(t.id)))).flat();

  return withUndo({
    undoContext,
    projectId,
    toolName: "remove_track_silence",
    label: action === "remove" ? "Remove dead air (track)" : "Speed up dead air (track)",
    snapshotBefore: async () => ({ snapshots: await snapshotAll() }),
    execute: async () => {
      const now = new Date().toISOString();
      let totalDelta = 0, regionsCut = 0, clipsChanged = 0;

      // Process left→right. Each cut ripples everything downstream (all tracks),
      // so re-fetch each clip to read its now-shifted offset before cutting.
      for (const id of targetIds) {
        const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, id));
        if (!clip) continue;

        const trimStart = clip.trimStart || 0;
        const trimEnd = clip.trimEnd || clip.duration || 0;
        const offset = clip.offset || 0;
        const originalEffective = trimEnd - trimStart;

        const { filePath } = await resolveAudioSource(clip);
        const silences = await videoLib.detectSilences(filePath, { noiseDb, minDurationSec: minSilence });
        const cuts = computeCuts(silences, trimStart, trimEnd, padding);
        if (cuts.length === 0) continue;

        const segs = buildSegments(cuts, trimStart, trimEnd);
        const linked = clip.type === "video" ? await getLockedLinkedClips(clip.id) : [];

        const { pieces, totalEffective } = await rebuildClip(clip, segs, action, speed, preservePitch, offset, now);
        const delta = totalEffective - originalEffective;
        const newIds = new Set<string>(pieces.map((p) => p.id));

        // Cascade any locked linked audio (rare for a webcam reaction clip).
        for (const audio of linked) {
          const { pieces: audioPieces } = await rebuildClip(
            audio, segs, action, speed, preservePitch, audio.offset || 0, now, (i) => pieces[i]?.id ?? null,
          );
          audioPieces.forEach((p) => newIds.add(p.id));
        }

        // Global ripple: shift the rest of the project left so sources stay synced.
        await rippleAllTracks(projectId, offset + originalEffective, delta, newIds, now);

        const firstSeg = segs.find((s) => !(action === "remove" && s.kind === "silence"));
        if (firstSeg) {
          const firstSpeed = action === "speed_up" && firstSeg.kind === "silence" ? speed : 1;
          await cleanupClipZooms(clip.id, (firstSeg.end - firstSeg.start) / firstSpeed).catch(() => {});
        }

        totalDelta += delta;
        regionsCut += segs.filter((s) => s.kind === "silence").length;
        clipsChanged++;
      }

      if (clipsChanged === 0) {
        return { result: { message: "No dead air detected on this track - nothing changed.", regionsCut: 0 } };
      }
      const verb = action === "remove" ? "Removed" : `Sped up (${speed}x)`;
      return {
        result: {
          message: `${verb} dead air in ${clipsChanged} clip(s) on "${track.name}"` +
            (protectedCount > 0 ? `, protecting ${protectedCount} sync-locked source span(s)` : "") +
            `. Timeline tightened by ${Math.abs(totalDelta).toFixed(1)}s; all tracks rippled together so sources stay aligned.`,
          action,
          regionsCut,
          deltaSeconds: Math.round(totalDelta * 1000) / 1000,
          clipsChanged,
          protectedSpans: protectedCount,
        },
      };
    },
    snapshotAfter: snapshotAll,
  });
};

export const silenceOpsTools: Record<string, ToolHandler> = {
  detect_silence,
  remove_silence,
  remove_track_silence,
};

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { snapshotTrack, withUndo } from "../trackHelpers";
import { effectUpdatesFromArgs } from "../effectFields";
import { applyEffectWindowArgs } from "../effectWindowOps";

export const trackOpsTools: Record<string, ToolHandler> = {
  add_track: async (args, projectId) => {
    const name = args.name as string;
    const type = args.type as string;
    const id = newId();
    const now = new Date().toISOString();

    const existing = await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId));

    await db.insert(schema.tracks).values({
      id,
      projectId,
      name,
      type,
      order: existing.length,
      createdAt: now,
      updatedAt: now,
    });

    return { success: true, result: { trackId: id } };
  },

  delete_track: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    if (!track) return { success: false, result: "Track not found" };

    return withUndo({
      undoContext,
      projectId,
      toolName: "delete_track",
      label: `Delete track "${track.name}"`,
      snapshotBefore: async () => {
        const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, trackId));
        return {
          snapshots: [
            await snapshotTrack(trackId),
            ...clips.map((c) => ({ table: "clips" as const, id: c.id, row: c as unknown as Record<string, unknown> })),
          ],
        };
      },
      execute: async () => {
        await db.delete(schema.tracks).where(eq(schema.tracks.id, trackId));
        return { result: `Deleted track "${track.name}"` };
      },
      snapshotAfter: async () => [{ table: "tracks" as const, id: trackId, row: null }],
    });
  },

  rename_track: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const name = args.name as string;

    return withUndo({
      undoContext,
      projectId,
      toolName: "rename_track",
      label: `Rename track to "${name}"`,
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        await db.update(schema.tracks).set({ name, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackId));
        return { result: `Track renamed to "${name}"` };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  reorder_tracks: async (args, projectId) => {
    const trackIds = args.track_ids as string[];
    for (let i = 0; i < trackIds.length; i++) {
      await db.update(schema.tracks).set({ order: i, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackIds[i]));
    }
    return { success: true, result: "Tracks reordered" };
  },

  set_track_volume: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const volume = args.volume as number;

    return withUndo({
      undoContext,
      projectId,
      toolName: "set_track_volume",
      label: `Set volume to ${volume}`,
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        await db.update(schema.tracks).set({ volume, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackId));
        return { result: `Volume set to ${volume}` };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  set_track_mute: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const muted = args.muted as boolean;

    return withUndo({
      undoContext,
      projectId,
      toolName: "set_track_mute",
      label: muted ? "Mute track" : "Unmute track",
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        await db.update(schema.tracks).set({ muted: muted ? 1 : 0, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackId));
        return { result: muted ? "Track muted" : "Track unmuted" };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  set_track_enabled: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const enabled = args.enabled as boolean;

    return withUndo({
      undoContext,
      projectId,
      toolName: "set_track_enabled",
      label: enabled ? "Enable track" : "Disable track",
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
        if (!track) return { result: "Track not found" };
        await db.update(schema.tracks).set({
          muted: enabled ? 0 : 1,
          visible: enabled ? 1 : 0,
          updatedAt: new Date().toISOString(),
        }).where(eq(schema.tracks.id, trackId));
        return { result: enabled ? `Track "${track.name}" enabled (unmuted + visible)` : `Track "${track.name}" disabled (muted + hidden)` };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  set_track_visibility: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const visible = args.visible as boolean;

    return withUndo({
      undoContext,
      projectId,
      toolName: "set_track_visibility",
      label: visible ? "Show track" : "Hide track",
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        await db.update(schema.tracks).set({ visible: visible ? 1 : 0, updatedAt: new Date().toISOString() }).where(eq(schema.tracks.id, trackId));
        return { result: visible ? "Track shown" : "Track hidden" };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  /**
   * Set the track-level backdrop look (mute/mono/dim/blur/tint) applied to
   * every video clip on the track. Use this when a user wants a cleaner base
   * for infographics on top. Clip-level overrides win over this if set on
   * individual clips.
   */
  /**
   * Switch a GPU effect on or off for a whole video track. Every clip on the
   * track gets it unless the clip enables the same effect with its own settings.
   */
  set_track_effect: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, trackId));
    if (!track) return { success: false, result: "Track not found" };
    if (track.type !== "video") return { success: false, result: "Effects only apply to video tracks" };
    const parsed = effectUpdatesFromArgs(args);
    if (!parsed.ok) return { success: false, result: parsed.error };

    return withUndo({
      undoContext, projectId, toolName: "set_track_effect",
      label: `Track effect: ${parsed.summary}`,
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        await db.update(schema.tracks)
          .set({ ...parsed.updates, updatedAt: new Date().toISOString() })
          .where(eq(schema.tracks.id, trackId));
        const timing = await applyEffectWindowArgs({ trackId }, args.effect as string, args);
        if (!timing.ok) return { result: `Track effect updated: ${parsed.summary}, but timing was rejected: ${timing.error}` };
        return { result: `Track effect updated: ${parsed.summary}${timing.summary ? `, ${timing.summary}` : ""}` };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },

  set_track_backdrop: async (args, projectId, undoContext) => {
    const trackId = args.track_id as string;
    const effect = args.effect as string | undefined;
    const intensity = args.intensity as number | undefined;
    const color = args.color as string | undefined;

    const validEffects = new Set(["none", "mute", "mono", "dim", "blur", "tint"]);
    if (effect !== undefined && !validEffects.has(effect)) {
      return {
        success: false,
        result: `Invalid effect '${effect}'. Allowed: ${[...validEffects].join(", ")}`,
      };
    }

    return withUndo({
      undoContext,
      projectId,
      toolName: "set_track_backdrop",
      label: `Set backdrop to ${effect ?? "(unchanged)"}`,
      snapshotBefore: async () => ({ snapshots: [await snapshotTrack(trackId)] }),
      execute: async () => {
        const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
        if (effect !== undefined) updates.backdropEffect = effect;
        if (typeof intensity === "number") updates.backdropIntensity = Math.max(0, Math.min(1, intensity));
        if (typeof color === "string") updates.backdropColor = color;
        await db.update(schema.tracks).set(updates).where(eq(schema.tracks.id, trackId));
        return { result: `Track backdrop updated` };
      },
      snapshotAfter: async () => [await snapshotTrack(trackId)],
    });
  },
};

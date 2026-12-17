import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";

export const transitionTools: Record<string, ToolHandler> = {
  add_transition: async (args, projectId) => {
    const clipAId = args.clip_a_id as string;
    const clipBId = args.clip_b_id as string;
    const type = (args.type as string) || "crossfade";
    const duration = (args.duration as number) ?? 1.0;

    const [clipA] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipAId));
    if (!clipA) return { success: false, result: "Clip A not found" };
    const [clipB] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipBId));
    if (!clipB) return { success: false, result: "Clip B not found" };

    if (clipA.trackId !== clipB.trackId) {
      return { success: false, result: "Clips must be on the same track" };
    }

    // Check for existing transition
    const existing = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, clipA.trackId));
    const dupe = existing.find((t) =>
      (t.clipAId === clipAId && t.clipBId === clipBId) ||
      (t.clipAId === clipBId && t.clipBId === clipAId)
    );
    if (dupe) {
      await db.update(schema.transitions).set({
        type, duration, updatedAt: new Date().toISOString(),
      }).where(eq(schema.transitions.id, dupe.id));
      return { success: true, result: { transitionId: dupe.id, updated: true } };
    }

    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.transitions).values({
      id, trackId: clipA.trackId, clipAId, clipBId, type, duration,
      createdAt: now, updatedAt: now,
    });

    return { success: true, result: { transitionId: id } };
  },

  update_transition: async (args) => {
    const transitionId = args.transition_id as string;
    const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (args.type !== undefined) updates.type = args.type;
    if (args.duration !== undefined) updates.duration = args.duration;
    if (args.easing !== undefined) updates.easing = args.easing;
    await db.update(schema.transitions).set(updates).where(eq(schema.transitions.id, transitionId));
    return { success: true, result: "Transition updated" };
  },

  delete_transition: async (args) => {
    const transitionId = args.transition_id as string;
    await db.delete(schema.transitions).where(eq(schema.transitions.id, transitionId));
    return { success: true, result: "Transition deleted" };
  },

  list_transitions: async (_args, projectId) => {
    const tracks = await db.select().from(schema.tracks)
      .where(eq(schema.tracks.projectId, projectId));
    const all = [];
    for (const track of tracks) {
      const rows = await db.select().from(schema.transitions)
        .where(eq(schema.transitions.trackId, track.id));
      all.push(...rows.map((t) => ({
        id: t.id, trackId: t.trackId,
        clipAId: t.clipAId, clipBId: t.clipBId,
        type: t.type, duration: t.duration,
      })));
    }
    return { success: true, result: all };
  },
};

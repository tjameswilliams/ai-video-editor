/**
 * Generic overlay CRUD tools (update, delete, list, set animation). These
 * are type-agnostic and work against any row in the `overlays` table
 * regardless of which component rendered it.
 *
 * The creation tools (add_text_overlay / add_shape_overlay / add_image_overlay)
 * were removed in Phase 5 of the Remotion migration — new creations go
 * through server/lib/tools/infographicOps.ts (`add_infographic`), which
 * validates props against the component's Zod schema.
 */

import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, asc } from "drizzle-orm";

export const overlayTools: Record<string, ToolHandler> = {
  update_overlay: async (args) => {
    const overlayId = args.overlay_id as string;
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
    if (!overlay) return { success: false, result: "Overlay not found" };

    const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    for (const key of ["name", "startTime", "endTime", "x", "y", "width", "height", "rotation", "opacity", "enterAnimation", "exitAnimation", "enterDuration", "exitDuration"]) {
      const snakeKey = key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
      if (args[snakeKey] !== undefined) updates[key] = args[snakeKey];
    }

    if (args.properties !== undefined) {
      const existingProps = JSON.parse(overlay.properties || "{}");
      updates.properties = JSON.stringify({ ...existingProps, ...(args.properties as Record<string, unknown>) });
    }

    await db.update(schema.overlays).set(updates).where(eq(schema.overlays.id, overlayId));
    return { success: true, result: "Overlay updated" };
  },

  delete_overlay: async (args) => {
    const overlayId = args.overlay_id as string;
    await db.delete(schema.overlays).where(eq(schema.overlays.id, overlayId));
    return { success: true, result: "Overlay deleted" };
  },

  list_overlays: async (_args, projectId) => {
    const tracks = await db.select().from(schema.tracks)
      .where(eq(schema.tracks.projectId, projectId));
    const allOverlays = [];
    for (const track of tracks.filter((t) => t.type === "graphics")) {
      const overlays = await db.select().from(schema.overlays)
        .where(eq(schema.overlays.trackId, track.id))
        .orderBy(asc(schema.overlays.startTime));
      for (const o of overlays) {
        allOverlays.push({
          id: o.id,
          type: o.type,
          component: o.component,
          name: o.name,
          startTime: o.startTime,
          endTime: o.endTime,
          x: o.x,
          y: o.y,
          properties: JSON.parse(o.properties || "{}"),
        });
      }
    }
    return { success: true, result: allOverlays };
  },

  set_overlay_animation: async (args) => {
    const overlayId = args.overlay_id as string;
    const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (args.enter_animation !== undefined) updates.enterAnimation = args.enter_animation;
    if (args.exit_animation !== undefined) updates.exitAnimation = args.exit_animation;
    if (args.enter_duration !== undefined) updates.enterDuration = args.enter_duration;
    if (args.exit_duration !== undefined) updates.exitDuration = args.exit_duration;
    await db.update(schema.overlays).set(updates).where(eq(schema.overlays.id, overlayId));
    return { success: true, result: "Animation updated" };
  },
};

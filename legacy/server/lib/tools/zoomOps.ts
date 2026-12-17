import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { suggestZooms } from "../zoomDetector";
import { VALID_EASINGS, getEffectiveDur, validateRegion } from "../zoomValidation";
import { createTrackedZoom } from "../trackedZoom";
import { removeZoomUpscale, upscaleZoom } from "../zoomUpscale";

export const zoomTools: Record<string, ToolHandler> = {
  add_zoom: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };

    const startTime = Number(args.start_time ?? 0);
    const endTime = Number(args.end_time ?? startTime + 1.5);
    const transitionIn = Number(args.transition_in ?? 0.4);
    const transitionOut = Number(args.transition_out ?? 0.4);
    const targetX = Number(args.target_x ?? 50);
    const targetY = Number(args.target_y ?? 50);
    const scale = Number(args.scale ?? 2.0);
    const easing = VALID_EASINGS.has(String(args.easing)) ? String(args.easing) : "easeInOut";

    const err = await validateRegion(clipId, { startTime, endTime, transitionIn, transitionOut });
    if (err) return { success: false, result: err };

    const id = newId();
    const now = new Date().toISOString();
    await db.insert(schema.clipZooms).values({
      id, clipId,
      startTime, endTime,
      transitionIn, transitionOut,
      targetX, targetY,
      scale, easing,
      order: 0,
      createdAt: now, updatedAt: now,
    });
    return { success: true, result: { zoomId: id } };
  },

  track_object_zoom: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };
    const hasBox = args.box_width !== undefined && args.box_height !== undefined;
    const result = await createTrackedZoom(clipId, {
      time: Number(args.time ?? 0),
      x: args.x !== undefined ? Number(args.x) : undefined,
      y: args.y !== undefined ? Number(args.y) : undefined,
      box: hasBox
        ? { x: Number(args.box_x ?? 0), y: Number(args.box_y ?? 0), w: Number(args.box_width), h: Number(args.box_height) }
        : undefined,
      scale: args.scale !== undefined ? Number(args.scale) : undefined,
      fill: args.fill !== undefined ? Number(args.fill) : undefined,
      endTime: args.end_time !== undefined ? Number(args.end_time) : undefined,
    });
    if (!result.ok) return { success: false, result: result.error };
    return {
      success: true,
      result: {
        zoomId: result.zoom.id,
        startTime: result.zoom.startTime,
        endTime: result.zoom.endTime,
        trackedSeconds: Number(result.trackedSeconds.toFixed(2)),
        objectLostBeforeEnd: result.lost,
      },
    };
  },

  upscale_zoom: async (args) => {
    const zoomId = args.zoom_id as string;
    if (!zoomId) return { success: false, result: "zoom_id is required" };
    if (args.remove) {
      const found = await removeZoomUpscale(zoomId);
      return found
        ? { success: true, result: { zoomId, upscaled: false } }
        : { success: false, result: "Zoom region not found" };
    }
    const result = await upscaleZoom(zoomId);
    if (!result.ok) return { success: false, result: result.error };
    return {
      success: true,
      result: {
        zoomId,
        upscaledClipId: result.clipId,
        trackId: result.trackId,
        from: `${result.from.width}x${result.from.height}`,
        to: `${result.to.width}x${result.to.height}`,
        model: result.model,
        seconds: result.seconds,
        parts: result.parts,
      },
    };
  },

  update_zoom: async (args) => {
    const zoomId = args.zoom_id as string;
    if (!zoomId) return { success: false, result: "zoom_id is required" };
    const [existing] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
    if (!existing) return { success: false, result: "Zoom region not found" };

    const merged = {
      startTime: args.start_time !== undefined ? Number(args.start_time) : existing.startTime,
      endTime: args.end_time !== undefined ? Number(args.end_time) : existing.endTime,
      transitionIn: args.transition_in !== undefined ? Number(args.transition_in) : (existing.transitionIn ?? 0.4),
      transitionOut: args.transition_out !== undefined ? Number(args.transition_out) : (existing.transitionOut ?? 0.4),
    };
    const err = await validateRegion(existing.clipId, merged, zoomId);
    if (err) return { success: false, result: err };

    const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
    if (args.start_time !== undefined) updates.startTime = Number(args.start_time);
    if (args.end_time !== undefined) updates.endTime = Number(args.end_time);
    if (args.transition_in !== undefined) updates.transitionIn = Number(args.transition_in);
    if (args.transition_out !== undefined) updates.transitionOut = Number(args.transition_out);
    if (args.target_x !== undefined) updates.targetX = Number(args.target_x);
    if (args.target_y !== undefined) updates.targetY = Number(args.target_y);
    if (args.scale !== undefined) updates.scale = Number(args.scale);
    if (args.easing !== undefined && VALID_EASINGS.has(String(args.easing))) {
      updates.easing = String(args.easing);
    }
    if (args.fill !== undefined) {
      const fill = Number(args.fill);
      updates.trackFill = fill > 0 ? Math.max(5, Math.min(100, fill)) : null;
    }
    if (args.smoothing !== undefined) updates.trackSmoothing = Math.max(0, Math.min(2, Number(args.smoothing)));

    await db.update(schema.clipZooms).set(updates).where(eq(schema.clipZooms.id, zoomId));
    return { success: true, result: "Zoom updated" };
  },

  delete_zoom: async (args) => {
    const zoomId = args.zoom_id as string;
    if (!zoomId) return { success: false, result: "zoom_id is required" };
    // Match update_zoom: report a miss rather than silently claiming success.
    const [existing] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
    if (!existing) return { success: false, result: "Zoom region not found" };
    await db.delete(schema.clipZooms).where(eq(schema.clipZooms.id, zoomId));
    return { success: true, result: "Zoom deleted" };
  },

  list_zooms: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };
    const rows = await db.select().from(schema.clipZooms)
      .where(eq(schema.clipZooms.clipId, clipId));
    // The raw track is thousands of numbers; tell the agent it exists instead.
    const summary = rows.map(({ trackPath, ...rest }: typeof schema.clipZooms.$inferSelect) => ({
      ...rest,
      tracked: !!trackPath,
    }));
    return { success: true, result: summary };
  },

  suggest_zooms: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };
    const suggestions = await suggestZooms(clipId);
    return { success: true, result: suggestions };
  },
};

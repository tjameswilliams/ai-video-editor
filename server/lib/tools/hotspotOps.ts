import type { ToolHandler } from "../types";
import {
  listHotspots,
  createHotspot,
  updateHotspot,
  deleteHotspot,
} from "../hotspotService";

export const hotspotTools: Record<string, ToolHandler> = {
  add_hotspot: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };

    const time = Number(args.time);
    const targetX = Number(args.target_x);
    const targetY = Number(args.target_y);
    if (!Number.isFinite(time) || !Number.isFinite(targetX) || !Number.isFinite(targetY)) {
      return { success: false, result: "time, target_x, target_y must be numbers" };
    }

    const result = await createHotspot(clipId, {
      time,
      targetX,
      targetY,
      kind: args.kind as string | undefined,
      scale: args.scale !== undefined ? Number(args.scale) : undefined,
      preRoll: args.pre_roll !== undefined ? Number(args.pre_roll) : undefined,
      holdAfter: args.hold_after !== undefined ? Number(args.hold_after) : undefined,
      transitionIn: args.transition_in !== undefined ? Number(args.transition_in) : undefined,
      transitionOut: args.transition_out !== undefined ? Number(args.transition_out) : undefined,
      easing: args.easing as string | undefined,
      label: args.label as string | undefined,
    });

    if ("error" in result) return { success: false, result: result.error };
    return { success: true, result: { hotspotId: result.row.id, kind: result.row.kind } };
  },

  update_hotspot: async (args) => {
    const hotspotId = args.hotspot_id as string;
    if (!hotspotId) return { success: false, result: "hotspot_id is required" };

    const result = await updateHotspot(hotspotId, {
      time: args.time !== undefined ? Number(args.time) : undefined,
      targetX: args.target_x !== undefined ? Number(args.target_x) : undefined,
      targetY: args.target_y !== undefined ? Number(args.target_y) : undefined,
      kind: args.kind as string | undefined,
      scale: args.scale !== undefined ? Number(args.scale) : undefined,
      preRoll: args.pre_roll !== undefined ? Number(args.pre_roll) : undefined,
      holdAfter: args.hold_after !== undefined ? Number(args.hold_after) : undefined,
      transitionIn: args.transition_in !== undefined ? Number(args.transition_in) : undefined,
      transitionOut: args.transition_out !== undefined ? Number(args.transition_out) : undefined,
      easing: args.easing as string | undefined,
      enabled: args.enabled !== undefined ? Number(args.enabled) : undefined,
      label: args.label as string | undefined,
    });

    if ("error" in result) return { success: false, result: result.error };
    return { success: true, result: "Hotspot updated" };
  },

  delete_hotspot: async (args) => {
    const hotspotId = args.hotspot_id as string;
    if (!hotspotId) return { success: false, result: "hotspot_id is required" };
    const result = await deleteHotspot(hotspotId);
    if ("error" in result) return { success: false, result: result.error };
    return { success: true, result: "Hotspot deleted" };
  },

  list_hotspots: async (args) => {
    const clipId = args.clip_id as string;
    if (!clipId) return { success: false, result: "clip_id is required" };
    const rows = await listHotspots(clipId);
    return { success: true, result: rows };
  },
};

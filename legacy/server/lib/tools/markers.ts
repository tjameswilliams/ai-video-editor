import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../nanoid";

export const markerTools: Record<string, ToolHandler> = {
  add_marker: async (args, projectId) => {
    const time = args.time as number;
    const name = (args.name as string) || "Marker";
    const color = (args.color as string) || "#fbbf24";
    const id = newId();
    await db.insert(schema.markers).values({
      id,
      projectId,
      time,
      name,
      color,
      createdAt: new Date().toISOString(),
    });
    return { success: true, result: { markerId: id } };
  },

  list_markers: async (_args, projectId) => {
    const markers = await db.select().from(schema.markers)
      .where(eq(schema.markers.projectId, projectId))
      .orderBy(asc(schema.markers.time));
    return { success: true, result: markers };
  },

  delete_marker: async (args) => {
    const markerId = args.marker_id as string;
    await db.delete(schema.markers).where(eq(schema.markers.id, markerId));
    return { success: true, result: "Marker deleted" };
  },
};

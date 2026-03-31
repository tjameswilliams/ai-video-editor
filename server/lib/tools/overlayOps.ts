import type { ToolHandler } from "../types";
import { db, schema } from "../../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../nanoid";

async function ensureGraphicsTrack(projectId: string): Promise<string> {
  const tracks = await db.select().from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId));
  const existing = tracks.find((t) => t.type === "graphics");
  if (existing) return existing.id;

  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.tracks).values({
    id,
    projectId,
    name: "Graphics",
    type: "graphics",
    order: tracks.length,
    color: "#a855f7",
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export const overlayTools: Record<string, ToolHandler> = {
  add_text_overlay: async (args, projectId) => {
    const trackId = await ensureGraphicsTrack(projectId);
    const id = newId();
    const now = new Date().toISOString();

    await db.insert(schema.overlays).values({
      id,
      trackId,
      type: "text",
      name: (args.name as string) || "Text",
      startTime: (args.start_time as number) ?? 0,
      endTime: (args.end_time as number) ?? 5,
      x: (args.x as number) ?? 50,
      y: (args.y as number) ?? 80,
      width: (args.width as number) ?? 60,
      height: (args.height as number) ?? 8,
      opacity: (args.opacity as number) ?? 1,
      properties: JSON.stringify({
        text: (args.text as string) || "Text",
        fontSize: (args.font_size as number) || 36,
        color: (args.color as string) || "#ffffff",
        backgroundColor: (args.background_color as string) || "transparent",
        fontWeight: (args.font_weight as string) || "normal",
        textAlign: (args.text_align as string) || "center",
        padding: (args.padding as number) || 8,
        borderRadius: (args.border_radius as number) || 0,
      }),
      enterAnimation: (args.enter_animation as string) || "fadeIn",
      exitAnimation: (args.exit_animation as string) || "fadeOut",
      enterDuration: (args.enter_duration as number) ?? 0.5,
      exitDuration: (args.exit_duration as number) ?? 0.5,
      createdAt: now,
      updatedAt: now,
    });

    return { success: true, result: { overlayId: id, trackId } };
  },

  add_shape_overlay: async (args, projectId) => {
    const trackId = await ensureGraphicsTrack(projectId);
    const id = newId();
    const now = new Date().toISOString();

    await db.insert(schema.overlays).values({
      id,
      trackId,
      type: "shape",
      name: (args.name as string) || "Shape",
      startTime: (args.start_time as number) ?? 0,
      endTime: (args.end_time as number) ?? 5,
      x: (args.x as number) ?? 50,
      y: (args.y as number) ?? 50,
      width: (args.width as number) ?? 30,
      height: (args.height as number) ?? 20,
      opacity: (args.opacity as number) ?? 1,
      properties: JSON.stringify({
        shape: (args.shape as string) || "rect",
        fillColor: (args.fill_color as string) || "#3b82f680",
        strokeColor: (args.stroke_color as string) || "#3b82f6",
        strokeWidth: (args.stroke_width as number) || 2,
        borderRadius: (args.border_radius as number) || 0,
      }),
      enterAnimation: (args.enter_animation as string) || "none",
      exitAnimation: (args.exit_animation as string) || "none",
      createdAt: now,
      updatedAt: now,
    });

    return { success: true, result: { overlayId: id, trackId } };
  },

  add_image_overlay: async (args, projectId) => {
    const trackId = await ensureGraphicsTrack(projectId);
    const id = newId();
    const now = new Date().toISOString();

    await db.insert(schema.overlays).values({
      id,
      trackId,
      type: "image",
      name: (args.name as string) || "Image",
      startTime: (args.start_time as number) ?? 0,
      endTime: (args.end_time as number) ?? 5,
      x: (args.x as number) ?? 50,
      y: (args.y as number) ?? 50,
      width: (args.width as number) ?? 20,
      height: (args.height as number) ?? 20,
      opacity: (args.opacity as number) ?? 1,
      properties: JSON.stringify({
        filePath: (args.file_path as string) || "",
        objectFit: (args.object_fit as string) || "contain",
      }),
      createdAt: now,
      updatedAt: now,
    });

    return { success: true, result: { overlayId: id, trackId } };
  },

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

import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../lib/nanoid";

const app = new Hono();

// List all overlays for a project
app.get("/projects/:projectId/overlays", async (c) => {
  const projectId = c.req.param("projectId");
  const tracks = await db.select().from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId));
  const graphicsTrackIds = tracks.filter((t) => t.type === "graphics").map((t) => t.id);

  const allOverlays = [];
  for (const trackId of graphicsTrackIds) {
    const overlays = await db.select().from(schema.overlays)
      .where(eq(schema.overlays.trackId, trackId))
      .orderBy(asc(schema.overlays.startTime));
    allOverlays.push(...overlays);
  }
  return c.json(allOverlays);
});

// Get single overlay
app.get("/overlays/:id", async (c) => {
  const id = c.req.param("id");
  const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
  if (!overlay) return c.json({ error: "Not found" }, 404);
  return c.json(overlay);
});

// Create overlay (auto-creates graphics track if needed)
app.post("/projects/:projectId/overlays", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json();
  const now = new Date().toISOString();

  // Find or create a graphics track
  let trackId = body.trackId;
  if (!trackId) {
    const existingTracks = await db.select().from(schema.tracks)
      .where(eq(schema.tracks.projectId, projectId));
    const graphicsTrack = existingTracks.find((t) => t.type === "graphics");
    if (graphicsTrack) {
      trackId = graphicsTrack.id;
    } else {
      trackId = newId();
      await db.insert(schema.tracks).values({
        id: trackId,
        projectId,
        name: body.trackName || "Graphics",
        type: "graphics",
        order: existingTracks.length,
        color: "#a855f7",
        createdAt: now,
        updatedAt: now,
      });
    }
  }

  const id = newId();
  const overlay = {
    id,
    trackId,
    type: body.type || "text",
    name: body.name || "",
    startTime: body.startTime ?? 0,
    endTime: body.endTime ?? 5,
    x: body.x ?? 50,
    y: body.y ?? 50,
    width: body.width ?? 50,
    height: body.height ?? 10,
    rotation: body.rotation ?? 0,
    opacity: body.opacity ?? 1,
    anchorX: body.anchorX ?? 0.5,
    anchorY: body.anchorY ?? 0.5,
    properties: JSON.stringify(body.properties || {}),
    enterAnimation: body.enterAnimation || "none",
    exitAnimation: body.exitAnimation || "none",
    enterDuration: body.enterDuration ?? 0.5,
    exitDuration: body.exitDuration ?? 0.5,
    keyframes: JSON.stringify(body.keyframes || []),
    order: body.order ?? 0,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(schema.overlays).values(overlay);
  const [created] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
  return c.json(created, 201);
});

// Duplicate an overlay at a new time position
app.post("/overlays/:id/duplicate", async (c) => {
  const overlayId = c.req.param("id");
  const body = await c.req.json();
  const { startTime } = body;

  const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, overlayId));
  if (!overlay) return c.json({ error: "Overlay not found" }, 404);

  const now = new Date().toISOString();
  const newOverlayId = newId();
  const duration = overlay.endTime - overlay.startTime;
  const newStart = startTime ?? overlay.startTime;

  const { id: _id, createdAt: _ca, updatedAt: _ua, ...rest } = overlay;
  await db.insert(schema.overlays).values({
    ...rest,
    id: newOverlayId,
    startTime: newStart,
    endTime: newStart + duration,
    createdAt: now,
    updatedAt: now,
  });

  const [created] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, newOverlayId));
  return c.json(created, 201);
});

// Update overlay
app.put("/overlays/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };

  // Copy simple fields
  for (const key of [
    "type", "name", "component", "startTime", "endTime", "x", "y", "width", "height",
    "rotation", "opacity", "anchorX", "anchorY",
    "enterAnimation", "exitAnimation", "enterDuration", "exitDuration", "order",
  ]) {
    if (body[key] !== undefined) updates[key] = body[key];
  }

  // JSON fields
  if (body.properties !== undefined) {
    updates.properties = typeof body.properties === "string" ? body.properties : JSON.stringify(body.properties);
  }
  if (body.keyframes !== undefined) {
    updates.keyframes = typeof body.keyframes === "string" ? body.keyframes : JSON.stringify(body.keyframes);
  }

  await db.update(schema.overlays).set(updates).where(eq(schema.overlays.id, id));
  const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
  if (!overlay) return c.json({ error: "Not found" }, 404);
  return c.json(overlay);
});

// Delete overlay
app.delete("/overlays/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.overlays).where(eq(schema.overlays.id, id));
  return c.json({ success: true });
});

// Update keyframes specifically
app.put("/overlays/:id/keyframes", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  await db.update(schema.overlays).set({
    keyframes: JSON.stringify(body.keyframes || []),
    updatedAt: new Date().toISOString(),
  }).where(eq(schema.overlays.id, id));
  const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, id));
  return c.json(overlay);
});

export default app;

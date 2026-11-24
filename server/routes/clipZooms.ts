import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { suggestZooms } from "../lib/zoomDetector";
import { VALID_EASINGS, validateRegion } from "../lib/zoomValidation";
import { createTrackedZoom } from "../lib/trackedZoom";
import { removeZoomUpscale, upscaleZoom } from "../lib/zoomUpscale";

const app = new Hono();

interface ZoomBody {
  startTime?: number;
  endTime?: number;
  transitionIn?: number;
  transitionOut?: number;
  targetX?: number;
  targetY?: number;
  scale?: number;
  easing?: string;
  order?: number;
  /** Tracked zooms only. `trackPath: null` drops the track (back to a fixed target). */
  trackFill?: number | null;
  trackSmoothing?: number;
  trackPath?: null;
}

// List zooms for a clip
app.get("/clips/:clipId/zooms", async (c) => {
  const clipId = c.req.param("clipId");
  const rows = await db.select().from(schema.clipZooms)
    .where(eq(schema.clipZooms.clipId, clipId))
    .orderBy(asc(schema.clipZooms.startTime));
  return c.json(rows);
});

// Create zoom region
app.post("/clips/:clipId/zooms", async (c) => {
  const clipId = c.req.param("clipId");
  const body: ZoomBody = await c.req.json().catch(() => ({}));
  const now = new Date().toISOString();

  const startTime = body.startTime ?? 0;
  const endTime = body.endTime ?? startTime + 1.5;
  const transitionIn = body.transitionIn ?? 0.4;
  const transitionOut = body.transitionOut ?? 0.4;
  const targetX = body.targetX ?? 50;
  const targetY = body.targetY ?? 50;
  const scale = body.scale ?? 2.0;
  const easing = VALID_EASINGS.has(body.easing ?? "") ? body.easing! : "easeInOut";

  const err = await validateRegion(clipId, { startTime, endTime, transitionIn, transitionOut });
  if (err) return c.json({ error: err }, 400);

  const id = newId();
  await db.insert(schema.clipZooms).values({
    id, clipId,
    startTime, endTime,
    transitionIn, transitionOut,
    targetX, targetY,
    scale,
    easing,
    order: body.order ?? 0,
    createdAt: now,
    updatedAt: now,
  });
  const [created] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, id));
  return c.json(created, 201);
});

// Update zoom region
app.put("/clip-zooms/:id", async (c) => {
  const id = c.req.param("id");
  const body: ZoomBody = await c.req.json();
  const [existing] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, id));
  if (!existing) return c.json({ error: "Not found" }, 404);

  const merged = {
    startTime: body.startTime ?? existing.startTime,
    endTime: body.endTime ?? existing.endTime,
    transitionIn: body.transitionIn ?? existing.transitionIn ?? 0.4,
    transitionOut: body.transitionOut ?? existing.transitionOut ?? 0.4,
  };
  const err = await validateRegion(existing.clipId, merged, id);
  if (err) return c.json({ error: err }, 400);

  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.startTime !== undefined) updates.startTime = body.startTime;
  if (body.endTime !== undefined) updates.endTime = body.endTime;
  if (body.transitionIn !== undefined) updates.transitionIn = body.transitionIn;
  if (body.transitionOut !== undefined) updates.transitionOut = body.transitionOut;
  if (body.targetX !== undefined) updates.targetX = body.targetX;
  if (body.targetY !== undefined) updates.targetY = body.targetY;
  if (body.scale !== undefined) updates.scale = body.scale;
  if (body.easing !== undefined && VALID_EASINGS.has(body.easing)) updates.easing = body.easing;
  if (body.order !== undefined) updates.order = body.order;
  if (body.trackFill !== undefined) {
    updates.trackFill = body.trackFill && body.trackFill > 0 ? Math.max(5, Math.min(100, body.trackFill)) : null;
  }
  if (body.trackSmoothing !== undefined) updates.trackSmoothing = Math.max(0, Math.min(2, body.trackSmoothing));
  if (body.trackPath === null) updates.trackPath = null;

  await db.update(schema.clipZooms).set(updates).where(eq(schema.clipZooms.id, id));
  const [updated] = await db.select().from(schema.clipZooms).where(eq(schema.clipZooms.id, id));
  return c.json(updated);
});

// Delete zoom region
app.delete("/clip-zooms/:id", async (c) => {
  const id = c.req.param("id");
  // An upscaled copy only makes sense alongside its zoom.
  await removeZoomUpscale(id);
  await db.delete(schema.clipZooms).where(eq(schema.clipZooms.id, id));
  return c.json({ success: true });
});

// Track an object from a click (x, y) or box on the frame at `time`, and
// create a zoom region that follows it. Runs the tracker synchronously, so
// the request lasts as long as the tracking does.
app.post("/clips/:clipId/zooms/track", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json().catch(() => ({}));
  const result = await createTrackedZoom(clipId, body);
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json({ zoom: result.zoom, lost: result.lost, trackedSeconds: result.trackedSeconds }, 201);
});

// AI-upscale a zoom through ComfyUI and place the result on a track above the
// clip. Synchronous: the request lasts as long as the upscale does.
app.post("/clip-zooms/:id/upscale", async (c) => {
  const result = await upscaleZoom(c.req.param("id"));
  if (!result.ok) return c.json({ error: result.error }, result.status);
  const { ok: _ok, ...rest } = result;
  return c.json(rest, 201);
});

// Remove the upscaled clip again. The zoom itself is untouched.
app.delete("/clip-zooms/:id/upscale", async (c) => {
  const found = await removeZoomUpscale(c.req.param("id"));
  if (!found) return c.json({ error: "zoom not found" }, 404);
  return c.json({ ok: true });
});

// Suggest zoom regions via AI vision
app.post("/clips/:clipId/zooms/suggest", async (c) => {
  const clipId = c.req.param("clipId");
  try {
    const suggestions = await suggestZooms(clipId);
    return c.json({ suggestions });
  } catch (err) {
    console.error("[suggestZooms] failed:", err);
    return c.json({ error: (err as Error).message || "Suggestion failed" }, 500);
  }
});

export default app;

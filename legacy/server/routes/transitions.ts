import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";

const app = new Hono();

// List all transitions for a project
app.get("/projects/:projectId/transitions", async (c) => {
  const projectId = c.req.param("projectId");
  const tracks = await db.select().from(schema.tracks)
    .where(eq(schema.tracks.projectId, projectId));

  const allTransitions = [];
  for (const track of tracks) {
    const rows = await db.select().from(schema.transitions)
      .where(eq(schema.transitions.trackId, track.id));
    allTransitions.push(...rows);
  }
  return c.json(allTransitions);
});

// Create transition
app.post("/projects/:projectId/transitions", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json();
  const now = new Date().toISOString();

  // Determine track from clipA
  let trackId = body.trackId;
  if (!trackId && body.clipAId) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, body.clipAId));
    if (clip) trackId = clip.trackId;
  }

  if (!trackId) return c.json({ error: "Could not determine track" }, 400);

  // Check for existing transition between these clips
  const existing = await db.select().from(schema.transitions)
    .where(eq(schema.transitions.trackId, trackId));
  const dupe = existing.find((t) =>
    (t.clipAId === body.clipAId && t.clipBId === body.clipBId) ||
    (t.clipAId === body.clipBId && t.clipBId === body.clipAId)
  );
  if (dupe) {
    // Update existing instead
    await db.update(schema.transitions).set({
      type: body.type || dupe.type,
      duration: body.duration ?? dupe.duration,
      easing: body.easing || dupe.easing,
      updatedAt: now,
    }).where(eq(schema.transitions.id, dupe.id));
    const [updated] = await db.select().from(schema.transitions).where(eq(schema.transitions.id, dupe.id));
    return c.json(updated);
  }

  const id = newId();
  await db.insert(schema.transitions).values({
    id,
    trackId,
    clipAId: body.clipAId,
    clipBId: body.clipBId,
    type: body.type || "crossfade",
    duration: body.duration ?? 1.0,
    easing: body.easing || "linear",
    createdAt: now,
    updatedAt: now,
  });
  const [created] = await db.select().from(schema.transitions).where(eq(schema.transitions.id, id));
  return c.json(created, 201);
});

// Update transition
app.put("/transitions/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.type !== undefined) updates.type = body.type;
  if (body.duration !== undefined) updates.duration = body.duration;
  if (body.easing !== undefined) updates.easing = body.easing;
  await db.update(schema.transitions).set(updates).where(eq(schema.transitions.id, id));
  const [transition] = await db.select().from(schema.transitions).where(eq(schema.transitions.id, id));
  if (!transition) return c.json({ error: "Not found" }, 404);
  return c.json(transition);
});

// Delete transition
app.delete("/transitions/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.transitions).where(eq(schema.transitions.id, id));
  return c.json({ success: true });
});

export default app;

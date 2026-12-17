import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, asc } from "drizzle-orm";
import { newId } from "../lib/nanoid";

const app = new Hono();

app.get("/projects/:projectId/markers", async (c) => {
  const projectId = c.req.param("projectId");
  const rows = await db.select().from(schema.markers)
    .where(eq(schema.markers.projectId, projectId))
    .orderBy(asc(schema.markers.time));
  return c.json(rows);
});

app.post("/projects/:projectId/markers", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json();
  const id = newId();
  await db.insert(schema.markers).values({
    id, projectId, time: body.time,
    name: body.name || "Marker",
    color: body.color || "#fbbf24",
    createdAt: new Date().toISOString(),
  });
  const [marker] = await db.select().from(schema.markers).where(eq(schema.markers.id, id));
  return c.json(marker, 201);
});

app.delete("/markers/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.markers).where(eq(schema.markers.id, id));
  return c.json({ success: true });
});

export default app;

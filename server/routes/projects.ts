import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { cloneProject } from "../lib/cloneProject";
import { publishAppEvent } from "../lib/appEvents";
import {
  TOOL_BUCKETS,
  ALWAYS_ON_BUCKET_IDS,
  getDisabledToolBuckets,
  setDisabledToolBuckets,
} from "../lib/toolBuckets";

const app = new Hono();

app.get("/", async (c) => {
  const rows = await db.select().from(schema.projects);
  return c.json(rows);
});

app.get("/:id", async (c) => {
  const id = c.req.param("id");
  const rows = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  if (rows.length === 0) return c.json({ error: "Not found" }, 404);
  return c.json(rows[0]);
});

app.post("/", async (c) => {
  const body = await c.req.json();
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.projects).values({
    id,
    name: body.name || "Untitled Project",
    description: body.description || "",
    frameRate: body.frameRate || 30,
    resolution: body.resolution || "1920x1080",
    createdAt: now,
    updatedAt: now,
  });
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  publishAppEvent({ type: "project_created", projectId: id });
  return c.json(project, 201);
});

app.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  await db
    .update(schema.projects)
    .set({ ...body, updatedAt: new Date().toISOString() })
    .where(eq(schema.projects.id, id));
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  return c.json(project);
});

app.delete("/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.projects).where(eq(schema.projects.id, id));
  publishAppEvent({ type: "project_deleted", projectId: id });
  return c.json({ success: true });
});

app.get("/:id/toolsets", async (c) => {
  const id = c.req.param("id");
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  if (!project) return c.json({ error: "Not found" }, 404);
  const disabled = await getDisabledToolBuckets(id);
  return c.json({
    buckets: TOOL_BUCKETS.map((b) => ({
      id: b.id,
      label: b.label,
      description: b.description,
      alwaysOn: b.alwaysOn,
      toolCount: b.toolNames.length,
      enabled: b.alwaysOn || !disabled.has(b.id),
    })),
    alwaysOnIds: Array.from(ALWAYS_ON_BUCKET_IDS),
  });
});

app.put("/:id/toolsets", async (c) => {
  const id = c.req.param("id");
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  if (!project) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const disabledIds = Array.isArray(body?.disabledBucketIds) ? body.disabledBucketIds : [];
  const saved = await setDisabledToolBuckets(id, disabledIds);
  return c.json({ success: true, disabledBucketIds: saved });
});

app.post("/:id/clone", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  try {
    const { newProjectId, counts } = await cloneProject(id, body?.newName);
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, newProjectId));
    return c.json({ success: true, project, counts }, 201);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Clone failed";
    return c.json({ error: message }, 500);
  }
});

export default app;

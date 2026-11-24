import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";

const app = new Hono();

app.get("/projects/:projectId/messages", async (c) => {
  const projectId = c.req.param("projectId");
  const rows = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.projectId, projectId));
  return c.json(rows);
});

app.post("/projects/:projectId/messages", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json();
  const id = newId();
  await db.insert(schema.chatMessages).values({
    id,
    projectId,
    role: body.role,
    content: body.content || "",
    thinking: body.thinking || null,
    toolCalls: body.toolCalls ? JSON.stringify(body.toolCalls) : null,
    segments: body.segments ? JSON.stringify(body.segments) : null,
    attachments: Array.isArray(body.attachments) && body.attachments.length > 0 ? JSON.stringify(body.attachments) : null,
    createdAt: new Date().toISOString(),
  });
  return c.json({ id }, 201);
});

app.delete("/projects/:projectId/messages", async (c) => {
  const projectId = c.req.param("projectId");
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  return c.json({ success: true });
});

export default app;

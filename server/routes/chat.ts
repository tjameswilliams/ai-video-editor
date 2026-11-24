import { Hono } from "hono";
import { summarizeConversation } from "../lib/llm";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { RunConflictError } from "../lib/agentRuns";
import { startChatRun } from "../lib/startChatRun";

const app = new Hono();

app.post("/chat", async (c) => {
  const body = await c.req.json();
  const { messages: clientMessages, projectId, selectedTrackId, selectedClipId, selectedOverlayId, selectedAssetId } = body;

  if (!projectId) {
    return c.json({ error: "projectId is required for chat" }, 400);
  }

  try {
    const { runId, assistantMsgId } = await startChatRun({
      projectId,
      clientMessages,
      selectedTrackId,
      selectedClipId,
      selectedOverlayId,
      selectedAssetId,
    });
    return c.json({ runId, assistantMsgId });
  } catch (err) {
    if (err instanceof RunConflictError) {
      return c.json({ error: "a run is already active for this project", runId: err.existingRunId }, 409);
    }
    throw err;
  }
});

app.post("/chat/summarize", async (c) => {
  const body = await c.req.json();
  const { projectId } = body;
  const rows = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  const messages = rows.map((r) => ({ role: r.role, content: r.content }));
  const summary = await summarizeConversation(messages);
  const messageId = newId();
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  await db.insert(schema.chatMessages).values({
    id: messageId, projectId, role: "system", content: summary, thinking: null, toolCalls: null, segments: null, createdAt: new Date().toISOString(),
  });
  return c.json({ summary, messageId });
});

export default app;

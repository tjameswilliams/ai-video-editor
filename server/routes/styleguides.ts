import { Hono } from "hono";
import { resolve } from "path";
import { writeFile, unlink } from "fs/promises";
import { db, schema } from "../db/client";
import { and, eq, desc, asc, sql } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { ensureUploadsDir, safeExtension, isValidChatMessageRole } from "../lib/uploadPaths";
import { createAgenticSSEResponse, runAgenticLoop } from "../lib/agenticSSE";
import { streamChat } from "../lib/llm";
import { getStyleguideSystemPrompt } from "../lib/styleguideSystemPrompt";
import { getStyleguideToolDefinitions, executeStyleguideToolCall } from "../lib/tools/styleguideOps";
import { processAttachments } from "../lib/chatHelpers";
import { removeCustomComponent } from "../lib/codegen/compile";

const app = new Hono();

function mimeFromExt(ext: string): string | null {
  const m: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
    webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp",
  };
  return m[ext.toLowerCase()] ?? null;
}

async function loadStyleguideDetail(id: string) {
  const [sg] = await db.select().from(schema.styleguides).where(eq(schema.styleguides.id, id));
  if (!sg) return null;

  const assets = await db.select().from(schema.styleguideAssets)
    .where(eq(schema.styleguideAssets.styleguideId, id))
    .orderBy(schema.styleguideAssets.order, schema.styleguideAssets.createdAt);

  const animations = await db.select().from(schema.styleguideAnimations)
    .where(eq(schema.styleguideAnimations.styleguideId, id))
    .orderBy(desc(schema.styleguideAnimations.createdAt));

  const attachedProjects = await db.select({
    projectId: schema.projectStyleguides.projectId,
    projectName: schema.projects.name,
    attachedAt: schema.projectStyleguides.attachedAt,
  })
    .from(schema.projectStyleguides)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.projectStyleguides.projectId))
    .where(eq(schema.projectStyleguides.styleguideId, id));

  return { ...sg, assets, animations, attachedProjects };
}

// ===== Styleguide CRUD =====

app.get("/styleguides", async (c) => {
  const rows = await db.select({
    id: schema.styleguides.id,
    name: schema.styleguides.name,
    description: schema.styleguides.description,
    markdown: schema.styleguides.markdown,
    createdAt: schema.styleguides.createdAt,
    updatedAt: schema.styleguides.updatedAt,
    attachedProjectCount: sql<number>`(SELECT COUNT(*) FROM ${schema.projectStyleguides} WHERE ${schema.projectStyleguides.styleguideId} = ${schema.styleguides.id})`,
  }).from(schema.styleguides).orderBy(desc(schema.styleguides.updatedAt));
  return c.json(rows);
});

app.get("/styleguides/:id", async (c) => {
  const detail = await loadStyleguideDetail(c.req.param("id"));
  if (!detail) return c.json({ error: "Not found" }, 404);
  return c.json(detail);
});

app.post("/styleguides", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.styleguides).values({
    id,
    name: body.name || "Untitled Styleguide",
    description: body.description || "",
    markdown: body.markdown || "",
    createdAt: now,
    updatedAt: now,
  });
  const detail = await loadStyleguideDetail(id);
  return c.json(detail, 201);
});

app.patch("/styleguides/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.name !== undefined) updates.name = body.name;
  if (body.description !== undefined) updates.description = body.description;
  if (body.markdown !== undefined) updates.markdown = body.markdown;
  await db.update(schema.styleguides).set(updates).where(eq(schema.styleguides.id, id));
  const detail = await loadStyleguideDetail(id);
  if (!detail) return c.json({ error: "Not found" }, 404);
  return c.json(detail);
});

app.delete("/styleguides/:id", async (c) => {
  const id = c.req.param("id");
  // Collect animation hashes before cascade deletes the rows so we can do
  // refcount-based on-disk cleanup afterward.
  const animsBefore = await db.select().from(schema.styleguideAnimations)
    .where(eq(schema.styleguideAnimations.styleguideId, id));
  const hashesToCheck: Set<string> = new Set(
    animsBefore.map((a: typeof schema.styleguideAnimations.$inferSelect) => a.componentHash),
  );

  // Cascade will remove styleguide_assets, styleguide_animations,
  // project_styleguides, styleguide_chat_messages via FK ON DELETE CASCADE.
  // Brand asset files on disk are cleaned up here (best-effort).
  const brandAssets = await db.select().from(schema.styleguideAssets)
    .where(eq(schema.styleguideAssets.styleguideId, id));
  for (const a of brandAssets) {
    try { await unlink(resolve(ensureUploadsDir(), a.filePath)); } catch { /* ignore */ }
  }
  await db.delete(schema.styleguides).where(eq(schema.styleguides.id, id));

  // Orphan cleanup for custom components that no other styleguide/overlay uses.
  for (const hash of hashesToCheck) {
    const stillReferenced = await db.select().from(schema.styleguideAnimations)
      .where(eq(schema.styleguideAnimations.componentHash, hash)).limit(1);
    if (stillReferenced.length > 0) continue;
    const overlaysUsing = await db.select().from(schema.overlays)
      .where(eq(schema.overlays.component, `custom.${hash}`)).limit(1);
    if (overlaysUsing.length > 0) continue;
    try { await removeCustomComponent(hash); }
    catch (e) { console.warn(`[styleguides] on-disk cleanup failed for ${hash}:`, e); }
  }

  return c.json({ success: true });
});

// ===== Brand asset upload + linking =====

app.post("/styleguides/:id/assets", async (c) => {
  const styleguideId = c.req.param("id");
  const [sg] = await db.select().from(schema.styleguides).where(eq(schema.styleguides.id, styleguideId));
  if (!sg) return c.json({ error: "Styleguide not found" }, 404);

  const formData = await c.req.formData();
  const file = formData.get("file") as File | null;
  const role = (formData.get("role") as string) || "reference";
  const label = (formData.get("label") as string) || "";
  if (!file) return c.json({ error: "No file provided" }, 400);

  const id = newId();
  const ext = safeExtension(file.name);
  const storedName = `sg-${id}.${ext}`;
  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  await writeFile(resolve(ensureUploadsDir(), storedName), buffer);

  await db.insert(schema.styleguideAssets).values({
    id,
    styleguideId,
    filePath: storedName,
    fileName: file.name,
    mimeType: mimeFromExt(ext),
    fileSize: buffer.length,
    role,
    label,
    order: 0,
    createdAt: new Date().toISOString(),
  });

  // Bump styleguide updatedAt
  await db.update(schema.styleguides)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(schema.styleguides.id, styleguideId));

  const [row] = await db.select().from(schema.styleguideAssets).where(eq(schema.styleguideAssets.id, id));
  return c.json(row, 201);
});

app.patch("/styleguides/:id/assets/:assetId", async (c) => {
  const styleguideId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const body = await c.req.json();
  const updates: Record<string, unknown> = {};
  if (body.role !== undefined) updates.role = body.role;
  if (body.label !== undefined) updates.label = body.label;
  if (body.order !== undefined) updates.order = body.order;
  await db.update(schema.styleguideAssets).set(updates).where(and(
    eq(schema.styleguideAssets.id, assetId),
    eq(schema.styleguideAssets.styleguideId, styleguideId),
  ));
  const [row] = await db.select().from(schema.styleguideAssets).where(eq(schema.styleguideAssets.id, assetId));
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(row);
});

app.delete("/styleguides/:id/assets/:assetId", async (c) => {
  const styleguideId = c.req.param("id");
  const assetId = c.req.param("assetId");
  const [row] = await db.select().from(schema.styleguideAssets).where(and(
    eq(schema.styleguideAssets.id, assetId),
    eq(schema.styleguideAssets.styleguideId, styleguideId),
  ));
  if (!row) return c.json({ error: "Not found" }, 404);
  try { await unlink(resolve(ensureUploadsDir(), row.filePath)); } catch { /* ignore */ }
  await db.delete(schema.styleguideAssets).where(eq(schema.styleguideAssets.id, assetId));
  return c.json({ success: true });
});

// ===== Animations list/update/delete =====
// (Creation happens via the `save_animation_to_styleguide` chat tool in step 7.)

app.get("/styleguides/:id/animations", async (c) => {
  const styleguideId = c.req.param("id");
  const rows = await db.select().from(schema.styleguideAnimations)
    .where(eq(schema.styleguideAnimations.styleguideId, styleguideId))
    .orderBy(desc(schema.styleguideAnimations.createdAt));
  return c.json(rows);
});

app.patch("/styleguides/:id/animations/:animId", async (c) => {
  const styleguideId = c.req.param("id");
  const animId = c.req.param("animId");
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.name !== undefined) updates.name = body.name;
  if (body.description !== undefined) updates.description = body.description;
  if (body.slug !== undefined) updates.slug = body.slug;
  if (body.defaultDurationSeconds !== undefined) updates.defaultDurationSeconds = body.defaultDurationSeconds;
  if (body.brief !== undefined) updates.brief = body.brief;
  // componentHash rebinds this slug to a different on-disk component — the
  // editor uses this after Regenerate. Validate the shape so a malformed
  // request can't corrupt the row.
  if (body.componentHash !== undefined) {
    if (typeof body.componentHash !== "string" || !/^[a-f0-9]{8,64}$/.test(body.componentHash)) {
      return c.json({ error: "componentHash must be a hex string" }, 400);
    }
    updates.componentHash = body.componentHash;
  }
  await db.update(schema.styleguideAnimations).set(updates).where(and(
    eq(schema.styleguideAnimations.id, animId),
    eq(schema.styleguideAnimations.styleguideId, styleguideId),
  ));
  const [row] = await db.select().from(schema.styleguideAnimations).where(eq(schema.styleguideAnimations.id, animId));
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json(row);
});

app.delete("/styleguides/:id/animations/:animId", async (c) => {
  const styleguideId = c.req.param("id");
  const animId = c.req.param("animId");
  const [row] = await db.select().from(schema.styleguideAnimations).where(and(
    eq(schema.styleguideAnimations.id, animId),
    eq(schema.styleguideAnimations.styleguideId, styleguideId),
  ));
  if (!row) return c.json({ error: "Not found" }, 404);

  await db.delete(schema.styleguideAnimations).where(eq(schema.styleguideAnimations.id, animId));

  // Orphan cleanup: remove on-disk component only if nothing references its
  // hash anymore — no other styleguide animation AND no project overlay.
  const remainingAnims = await db.select().from(schema.styleguideAnimations)
    .where(eq(schema.styleguideAnimations.componentHash, row.componentHash));
  const overlaysUsingHash = await db.select().from(schema.overlays)
    .where(eq(schema.overlays.component, `custom.${row.componentHash}`));
  if (remainingAnims.length === 0 && overlaysUsingHash.length === 0) {
    try { await removeCustomComponent(row.componentHash); }
    catch (e) { console.warn(`[styleguides] on-disk cleanup failed for ${row.componentHash}:`, e); }
  }
  return c.json({ success: true });
});

// ===== Project attachment =====

app.get("/projects/:projectId/styleguides", async (c) => {
  const projectId = c.req.param("projectId");
  const rows = await db.select({
    id: schema.styleguides.id,
    name: schema.styleguides.name,
    description: schema.styleguides.description,
    updatedAt: schema.styleguides.updatedAt,
    attachedAt: schema.projectStyleguides.attachedAt,
  })
    .from(schema.projectStyleguides)
    .innerJoin(schema.styleguides, eq(schema.styleguides.id, schema.projectStyleguides.styleguideId))
    .where(eq(schema.projectStyleguides.projectId, projectId))
    .orderBy(desc(schema.projectStyleguides.attachedAt));
  return c.json(rows);
});

app.post("/projects/:projectId/styleguides", async (c) => {
  const projectId = c.req.param("projectId");
  const body = await c.req.json();
  const styleguideId = body.styleguideId as string;
  if (!styleguideId) return c.json({ error: "styleguideId required" }, 400);

  // Verify both exist
  const [proj] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!proj) return c.json({ error: "Project not found" }, 404);
  const [sg] = await db.select().from(schema.styleguides).where(eq(schema.styleguides.id, styleguideId));
  if (!sg) return c.json({ error: "Styleguide not found" }, 404);

  // Idempotent: swallow ONLY the duplicate-key violation (already attached).
  // Any other failure (FK/DB error) must surface, not masquerade as success.
  try {
    await db.insert(schema.projectStyleguides).values({
      projectId,
      styleguideId,
      attachedAt: new Date().toISOString(),
    });
  } catch (err) {
    const code = String((err as { code?: string }).code ?? "");
    const msg = String((err as Error).message ?? "");
    const isDuplicate = code.startsWith("SQLITE_CONSTRAINT") || /constraint failed/i.test(msg);
    if (!isDuplicate) {
      console.error("[styleguides] attach failed:", err);
      return c.json({ error: "Failed to attach styleguide" }, 500);
    }
  }
  return c.json({ success: true });
});

app.delete("/projects/:projectId/styleguides/:styleguideId", async (c) => {
  const projectId = c.req.param("projectId");
  const styleguideId = c.req.param("styleguideId");
  await db.delete(schema.projectStyleguides).where(and(
    eq(schema.projectStyleguides.projectId, projectId),
    eq(schema.projectStyleguides.styleguideId, styleguideId),
  ));
  return c.json({ success: true });
});

// ===== Styleguide chat =====

app.get("/styleguides/:id/messages", async (c) => {
  const styleguideId = c.req.param("id");
  const rows = await db.select().from(schema.styleguideChatMessages)
    .where(eq(schema.styleguideChatMessages.styleguideId, styleguideId))
    .orderBy(asc(schema.styleguideChatMessages.createdAt));
  return c.json(rows.map((r: typeof schema.styleguideChatMessages.$inferSelect) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    thinking: r.thinking,
    toolCalls: r.toolCalls ? JSON.parse(r.toolCalls) : undefined,
    segments: r.segments ? JSON.parse(r.segments) : undefined,
    createdAt: r.createdAt,
  })));
});

app.post("/styleguides/:id/messages", async (c) => {
  const styleguideId = c.req.param("id");
  const body = await c.req.json();
  if (!isValidChatMessageRole(body.role)) {
    return c.json({ error: "invalid role" }, 400);
  }
  const id = newId();
  await db.insert(schema.styleguideChatMessages).values({
    id,
    styleguideId,
    role: body.role,
    content: body.content ?? "",
    thinking: body.thinking ?? null,
    toolCalls: body.toolCalls ? JSON.stringify(body.toolCalls) : null,
    segments: body.segments ? JSON.stringify(body.segments) : null,
    createdAt: new Date().toISOString(),
  });
  return c.json({ id });
});

app.delete("/styleguides/:id/messages", async (c) => {
  const styleguideId = c.req.param("id");
  await db.delete(schema.styleguideChatMessages)
    .where(eq(schema.styleguideChatMessages.styleguideId, styleguideId));
  return c.json({ success: true });
});

app.post("/styleguides/:id/chat", async (c) => {
  const styleguideId = c.req.param("id");
  const body = await c.req.json();
  const clientMessages: Array<{ role: string; content: string; attachments?: { url: string; name: string; type: string }[] }> = body.messages ?? [];

  const [sg] = await db.select().from(schema.styleguides).where(eq(schema.styleguides.id, styleguideId));
  if (!sg) return c.json({ error: "Styleguide not found" }, 404);

  const systemPrompt = await getStyleguideSystemPrompt(styleguideId);
  const tools = getStyleguideToolDefinitions();

  // Resolve image attachments just like project chat so the LLM can see logos etc.
  const processedMessages = (
    await Promise.all(clientMessages.map(processAttachments))
  ).filter((m: { role: string; content: unknown }) => {
    if (m.role !== "assistant") return true;
    if (Array.isArray(m.content)) return m.content.length > 0;
    return typeof m.content === "string" && m.content.trim().length > 0;
  });

  const conversation: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
    reasoning_content?: string;
  }> = [
    { role: "system", content: systemPrompt },
    ...processedMessages,
  ];

  return createAgenticSSEResponse(
    c.req.raw.signal,
    async (sse) => {
      sse.send("assistant_msg_id", { id: newId() });
      await runAgenticLoop(sse, {
        conversation,
        tools,
        callLLM: (conv, t) => streamChat(conv as never, t as never),
        executeTool: (name, args) => executeStyleguideToolCall(name, args, styleguideId),
      });
      sse.send("done", {});
    },
    (message) => console.error("[styleguide-chat] Stream error:", message),
  );
});

export default app;

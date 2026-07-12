/**
 * Routes for LLM-authored `custom.<hash>` components:
 *   - GET  /custom-components/:hash/preview       smoke-rendered poster PNG
 *   - GET  /custom-components/:hash/meta          { brief, createdAt, hash }
 *   - GET  /custom-components/:hash/source        raw TSX + meta
 *   - PUT  /custom-components/:hash/source        write edited source in place
 *   - POST /custom-components/:hash/smoke-render  re-run smoke render
 *   - POST /custom-components/:hash/fork          duplicate component for one overlay
 *   - POST /custom-components/regenerate          { overlayId, brief } → new component
 *   - PATCH /custom-components/:hash/source/element  surgical style edit by source loc
 *
 * The preview file is produced by server/lib/codegen/smokeRender.ts during
 * the authoring loop; the other endpoints back the properties panel and the
 * Remotion code editor so users can read/edit/fork the source directly.
 */

import { Hono } from "hono";
import { resolve } from "path";
import { existsSync, statSync, createReadStream } from "fs";
import { readFile, writeFile } from "fs/promises";
import { Readable } from "stream";
import { randomUUID } from "crypto";
import { asc, eq } from "drizzle-orm";
import { getUploadsDir } from "../lib/config";
import {
  infographicsDir,
  rewriteCustomRegistry,
  compileCustomComponent,
} from "../lib/codegen/compile";
import { authorCustomComponent } from "../lib/codegen/loop";
import { validateComponentSource } from "../lib/codegen/validate";
import { smokeRenderCustomComponent } from "../lib/codegen/smokeRender";
import { invalidateBundle } from "../lib/remotionBundle";
import { applyElementStylePatch } from "../lib/codegen/elementPatch";
import { streamChat } from "../lib/llm";
import { getComponentSystemPrompt } from "../lib/componentSystemPrompt";
import { getComponentToolDefinitions, executeComponentToolCall } from "../lib/tools/componentOps";
import { processAttachments } from "../lib/chatHelpers";
import { newId } from "../lib/nanoid";
import { isValidChatMessageRole } from "../lib/uploadPaths";
import { createAgenticSSEResponse, runAgenticLoop } from "../lib/agenticSSE";
import { db, schema } from "../db/client";

const app = new Hono();

const HASH_RE = /^[a-f0-9]{8,64}$/;

app.get("/custom-components/:hash/preview", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) {
    return c.json({ error: "invalid hash" }, 400);
  }

  const path = resolve(
    getUploadsDir(),
    ".remotion-cache",
    "_smoke",
    `custom.${hash}.png`,
  );
  if (!existsSync(path)) return c.json({ error: "preview not found" }, 404);

  // Smoke posters are mutable — they're rewritten on every save/patch/regenerate.
  // Tag with a content-version ETag (mtime+size) so browsers can revalidate
  // cheaply with If-None-Match instead of either re-downloading every time
  // (no-store) or holding a stale year-long cache (the previous bug).
  const stat = statSync(path);
  const etag = `"sm-${Math.floor(stat.mtimeMs)}-${stat.size}"`;
  const lastModified = new Date(stat.mtimeMs).toUTCString();

  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": "no-cache" },
    });
  }

  const stream = Readable.toWeb(createReadStream(path)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(stat.size),
      "Cache-Control": "no-cache",
      ETag: etag,
      "Last-Modified": lastModified,
    },
  });
});

app.get("/custom-components/:hash/meta", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) {
    return c.json({ error: "invalid hash" }, 400);
  }
  const metaPath = resolve(infographicsDir(), "custom", hash, "meta.json");
  if (!existsSync(metaPath)) return c.json({ error: "meta not found" }, 404);
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    return c.json(meta);
  } catch (err) {
    return c.json({ error: `meta unreadable: ${(err as Error).message}` }, 500);
  }
});

/**
 * Compile a custom.<hash> TSX file to ESM on demand. The browser dynamic-
 * imports the result so newly-authored components play live without a Vite
 * rebuild — works in packaged Electron where the client bundle is frozen.
 *
 * `react`, `react/jsx-runtime`, and `remotion` are kept as externals; the
 * client's importmap routes those bare specifiers to bridge .mjs files in
 * /_modules/ which read from window.__APP_BRIDGES__ (populated at boot
 * from the main bundle's already-loaded singletons). This avoids the
 * multi-React-instance hooks-fail trap that "just bundle React in" causes.
 */
app.get("/custom-components/:hash/module.js", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);

  const indexPath = resolve(infographicsDir(), "custom", hash, "index.tsx");
  if (!existsSync(indexPath)) return c.json({ error: "component not found" }, 404);

  // Content-version ETag so the browser can revalidate cheaply. Bumps
  // whenever the source on disk changes (every save / patch / regenerate).
  const stat = statSync(indexPath);
  const etag = `"mod-${Math.floor(stat.mtimeMs)}-${stat.size}"`;
  if (c.req.header("if-none-match") === etag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": "no-cache" },
    });
  }

  try {
    const esbuild = await import("esbuild");
    const result = await esbuild.build({
      entryPoints: [indexPath],
      bundle: true,
      format: "esm",
      target: "es2020",
      jsx: "automatic",
      jsxDev: false,
      write: false,
      // External so the importmap can route these to bridge modules that
      // re-export from the main bundle's loaded React/Remotion. Bundling
      // them would mount a second React copy and break hooks.
      external: ["react", "react/jsx-runtime", "react-dom", "remotion"],
      logLevel: "silent",
      // The custom file may use TypeScript-only syntax even though it lives
      // outside any tsconfig project root.
      loader: { ".tsx": "tsx", ".ts": "ts" },
    });
    const code = result.outputFiles[0].text;
    return new Response(code, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(code, "utf8")),
        "Cache-Control": "no-cache",
        ETag: etag,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[custom-component-module] compile failed for ${hash}:`, message);
    return c.json({ error: "compile failed", message }, 422);
  }
});

app.get("/custom-components/:hash/source", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);

  const dir = resolve(infographicsDir(), "custom", hash);
  const indexPath = resolve(dir, "index.tsx");
  const metaPath = resolve(dir, "meta.json");
  if (!existsSync(indexPath)) return c.json({ error: "source not found" }, 404);

  const source = await readFile(indexPath, "utf8");
  let brief = "";
  let createdAt = "";
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      brief = typeof meta.brief === "string" ? meta.brief : "";
      createdAt = typeof meta.createdAt === "string" ? meta.createdAt : "";
    } catch {
      /* leave brief/createdAt empty on parse failure */
    }
  }
  return c.json({ source, brief, createdAt, hash });
});

app.put("/custom-components/:hash/source", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);

  const body = await c.req.json().catch(() => ({}));
  const source = typeof body.source === "string" ? body.source : "";
  const newBrief = typeof body.brief === "string" ? body.brief : undefined;
  if (!source) return c.json({ error: "source required" }, 400);

  const dir = resolve(infographicsDir(), "custom", hash);
  const indexPath = resolve(dir, "index.tsx");
  const metaPath = resolve(dir, "meta.json");
  if (!existsSync(indexPath)) return c.json({ error: "component not found" }, 404);

  const v = await validateComponentSource(source);
  if (!v.ok) return c.json({ ok: false, errors: v.errors }, 422);

  await writeFile(indexPath, source, "utf8");
  if (newBrief !== undefined && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, "utf8"));
      await writeFile(
        metaPath,
        JSON.stringify({ ...meta, brief: newBrief }, null, 2),
        "utf8",
      );
    } catch {
      /* a meta with broken JSON shouldn't block a source save */
    }
  }

  // Idempotent — but bumps the registry file's mtime so Vite HMR picks up
  // the on-disk change. Without this the client preview can stay stale.
  await rewriteCustomRegistry();
  invalidateBundle();

  return c.json({ ok: true, errors: [] });
});

app.post("/custom-components/:hash/smoke-render", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);
  const result = await smokeRenderCustomComponent(`custom.${hash}`);
  return c.json(result);
});

app.post("/custom-components/:hash/fork", async (c) => {
  const sourceHash = c.req.param("hash");
  if (!HASH_RE.test(sourceHash)) return c.json({ error: "invalid hash" }, 400);

  const body = await c.req.json().catch(() => ({}));
  const overlayId = typeof body.overlayId === "string" ? body.overlayId : "";
  if (!overlayId) return c.json({ error: "overlayId required" }, 400);

  const dir = resolve(infographicsDir(), "custom", sourceHash);
  const indexPath = resolve(dir, "index.tsx");
  const metaPath = resolve(dir, "meta.json");
  if (!existsSync(indexPath)) return c.json({ error: "source not found" }, 404);

  // Salt the source so the new content hash differs even if the user
  // hasn't typed anything yet — otherwise compileCustomComponent collides
  // back into the original directory.
  const original = await readFile(indexPath, "utf8");
  const salted = `${original}\n// fork of ${sourceHash} @ ${new Date().toISOString()} ${randomUUID()}\n`;

  let brief = "";
  if (existsSync(metaPath)) {
    try {
      const m = JSON.parse(await readFile(metaPath, "utf8"));
      brief = typeof m.brief === "string" ? m.brief : "";
    } catch {
      /* no-op */
    }
  }

  const compiled = await compileCustomComponent(salted, {
    brief,
    createdAt: new Date().toISOString(),
  });

  const now = new Date().toISOString();
  await db
    .update(schema.overlays)
    .set({ component: compiled.componentId, updatedAt: now })
    .where(eq(schema.overlays.id, overlayId));

  return c.json({ newHash: compiled.hash, componentId: compiled.componentId });
});

app.patch("/custom-components/:hash/source/element", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);

  const body = await c.req.json().catch(() => ({}));
  const loc = body.loc;
  const styleUpdates = body.styleUpdates;
  if (
    !Array.isArray(loc) ||
    loc.length !== 4 ||
    !loc.every((n) => Number.isFinite(n))
  ) {
    return c.json({ error: "loc must be [startLine, startCol, endLine, endCol]" }, 400);
  }
  if (!styleUpdates || typeof styleUpdates !== "object") {
    return c.json({ error: "styleUpdates required" }, 400);
  }

  const indexPath = resolve(infographicsDir(), "custom", hash, "index.tsx");
  if (!existsSync(indexPath)) return c.json({ error: "component not found" }, 404);

  const current = await readFile(indexPath, "utf8");
  let next: string;
  try {
    next = applyElementStylePatch(current, loc as [number, number, number, number], styleUpdates);
  } catch (err) {
    return c.json({ ok: false, errors: [(err as Error).message] }, 422);
  }

  const v = await validateComponentSource(next);
  if (!v.ok) return c.json({ ok: false, errors: v.errors }, 422);

  await writeFile(indexPath, next, "utf8");
  await rewriteCustomRegistry();
  invalidateBundle();

  return c.json({ ok: true, errors: [], source: next });
});

/**
 * Scope-agnostic regenerate by hash. Runs the LLM authoring loop for a brief
 * and returns the new componentId. Does NOT update any binding — the client
 * (which knows whether it's editing an overlay or a styleguide animation)
 * patches the right row afterward.
 */
app.post("/custom-components/:hash/regenerate", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);

  const body = await c.req.json().catch(() => ({}));
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  const styleHints =
    typeof body.styleHints === "string" ? body.styleHints : undefined;
  const useVisionReview = body.useVisionReview === true;
  // Caller knows the duration — for an overlay it's endTime-startTime, for a
  // styleguide animation it's defaultDurationSeconds. Default to 3s on miss.
  const durationSeconds =
    typeof body.durationSeconds === "number" && body.durationSeconds > 0
      ? body.durationSeconds
      : 3;

  if (!brief) return c.json({ error: "brief required" }, 400);

  const authored = await authorCustomComponent({
    brief,
    durationSeconds,
    styleHints,
    useVisionReview,
  });

  if (!authored.ok || !authored.componentId) {
    return c.json(
      {
        error: "authoring failed",
        lastErrors: authored.lastErrors,
        attempts: authored.attempts.length,
      },
      422,
    );
  }

  const newHash = authored.componentId.replace(/^custom\./, "");
  return c.json({ newHash, componentId: authored.componentId });
});

app.post("/custom-components/regenerate", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const overlayId = typeof body.overlayId === "string" ? body.overlayId : "";
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  const styleHints =
    typeof body.styleHints === "string" ? body.styleHints : undefined;
  const useVisionReview = body.useVisionReview === true;

  if (!overlayId) return c.json({ error: "overlayId required" }, 400);
  if (!brief) return c.json({ error: "brief required" }, 400);

  const [overlay] = await db
    .select()
    .from(schema.overlays)
    .where(eq(schema.overlays.id, overlayId));
  if (!overlay) return c.json({ error: "overlay not found" }, 404);

  const durationSeconds = Math.max(0.5, overlay.endTime - overlay.startTime);
  const authored = await authorCustomComponent({
    brief,
    durationSeconds,
    styleHints,
    useVisionReview,
  });
  if (!authored.ok || !authored.componentId) {
    return c.json(
      {
        error: "authoring failed",
        lastErrors: authored.lastErrors,
        attempts: authored.attempts.length,
      },
      422,
    );
  }

  const now = new Date().toISOString();
  await db
    .update(schema.overlays)
    .set({
      component: authored.componentId,
      properties: JSON.stringify({ brief }),
      updatedAt: now,
    })
    .where(eq(schema.overlays.id, overlayId));

  const [updated] = await db
    .select()
    .from(schema.overlays)
    .where(eq(schema.overlays.id, overlayId));
  return c.json({ overlay: updated, componentId: authored.componentId });
});

// ===== Per-component scoped chat (focused codegen toolset) =====

app.get("/custom-components/:hash/messages", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);
  const rows = await db.select().from(schema.componentChatMessages)
    .where(eq(schema.componentChatMessages.componentHash, hash))
    .orderBy(asc(schema.componentChatMessages.createdAt));
  return c.json(rows.map((r: typeof schema.componentChatMessages.$inferSelect) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    thinking: r.thinking,
    toolCalls: r.toolCalls ? JSON.parse(r.toolCalls) : undefined,
    segments: r.segments ? JSON.parse(r.segments) : undefined,
    createdAt: r.createdAt,
  })));
});

app.post("/custom-components/:hash/messages", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);
  const body = await c.req.json();
  if (!isValidChatMessageRole(body.role)) return c.json({ error: "invalid role" }, 400);
  const id = body.id ?? newId();
  await db.insert(schema.componentChatMessages).values({
    id,
    componentHash: hash,
    role: body.role,
    content: body.content ?? "",
    thinking: body.thinking ?? null,
    toolCalls: body.toolCalls ? JSON.stringify(body.toolCalls) : null,
    segments: body.segments ? JSON.stringify(body.segments) : null,
    createdAt: body.createdAt ?? new Date().toISOString(),
  });
  return c.json({ id });
});

app.delete("/custom-components/:hash/messages", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);
  await db.delete(schema.componentChatMessages)
    .where(eq(schema.componentChatMessages.componentHash, hash));
  return c.json({ success: true });
});

app.post("/custom-components/:hash/chat", async (c) => {
  const hash = c.req.param("hash");
  if (!HASH_RE.test(hash)) return c.json({ error: "invalid hash" }, 400);
  if (!existsSync(resolve(infographicsDir(), "custom", hash, "index.tsx"))) {
    return c.json({ error: "component not found" }, 404);
  }

  const body = await c.req.json();
  const clientMessages: Array<{ role: string; content: string; attachments?: { url: string; name: string; type: string }[] }> = body.messages ?? [];

  const systemPrompt = await getComponentSystemPrompt(hash);
  const tools = getComponentToolDefinitions();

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
        executeTool: (name, args) => executeComponentToolCall(name, args, hash),
      });
      sse.send("done", {});
    },
    (message) => console.error("[component-chat] Stream error:", message),
  );
});

export default app;

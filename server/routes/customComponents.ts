/**
 * Routes for LLM-authored `custom.<hash>` components:
 *   - GET  /custom-components/:hash/preview   smoke-rendered poster PNG
 *   - GET  /custom-components/:hash/meta      { brief, createdAt, hash }
 *   - POST /custom-components/regenerate      { overlayId, brief } → new component
 *
 * The preview file is produced by server/lib/codegen/smokeRender.ts during
 * the authoring loop; the other endpoints back the properties panel so users
 * can see/edit the original brief and re-run generation when a result misses.
 */

import { Hono } from "hono";
import { resolve } from "path";
import { existsSync, statSync, createReadStream } from "fs";
import { readFile } from "fs/promises";
import { Readable } from "stream";
import { eq } from "drizzle-orm";
import { getUploadsDir } from "../lib/config";
import { infographicsDir } from "../lib/codegen/compile";
import { authorCustomComponent } from "../lib/codegen/loop";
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

  const size = statSync(path).size;
  const stream = Readable.toWeb(createReadStream(path)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Content-Length": String(size),
      "Cache-Control": "public, max-age=31536000, immutable",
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

export default app;

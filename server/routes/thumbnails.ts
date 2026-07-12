import { Hono } from "hono";
import { resolve, basename } from "path";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { eq } from "drizzle-orm";
import { getUploadsDir } from "../lib/config";
import { resolveWithin } from "../lib/uploadPaths";
import { ensureOverlayThumbs } from "../lib/overlayThumbnails";
import { db, schema } from "../db/client";

const app = new Hono();

app.get("/thumbnails/:clipId/:filename", async (c) => {
  const clipId = c.req.param("clipId");
  const filename = c.req.param("filename");
  const thumbRoot = resolve(getUploadsDir(), ".thumbnails");

  // Primary: the clip has its own thumb dir keyed by its own id (the common
  // case for clips created via direct upload or cloneProject). Both params are
  // caller-supplied, so containment under thumbRoot is enforced.
  let filePath = resolveWithin(thumbRoot, clipId, filename);

  // Fallback: split/duplicate ops create new clipIds but propagate the parent
  // clip's `thumbnailsPath` instead of generating fresh thumbs — the dir on
  // disk is still keyed by the *original* clip id. Reconstruct under the
  // current uploads root using the stored path's basename so a moved data dir
  // still resolves.
  if (!filePath || !existsSync(filePath)) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (clip?.thumbnailsPath) {
      const sourceClipDirName = basename(clip.thumbnailsPath);
      if (sourceClipDirName && sourceClipDirName !== clipId) {
        filePath = resolveWithin(thumbRoot, sourceClipDirName, filename);
      }
    }
  }

  if (!filePath || !existsSync(filePath)) return c.json({ error: "Thumbnail not found" }, 404);

  const data = await readFile(filePath);
  return new Response(data, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000",
    },
  });
});

// Overlay filmstrip thumbnails. URL includes a `?v=<overlay.updatedAt>` from
// the client so edits bust the browser cache without changing the path.
app.get("/overlay-thumbnails/:overlayId/:filename", async (c) => {
  const overlayId = c.req.param("overlayId");
  const filename = c.req.param("filename");

  let result;
  try {
    result = await ensureOverlayThumbs(overlayId);
  } catch (err) {
    console.warn(`[overlay-thumbs] render failed id=${overlayId}:`, err);
    return c.json({ error: "Thumbnail generation failed" }, 500);
  }
  if (!result) return c.json({ error: "Overlay not renderable" }, 404);

  const filePath = resolveWithin(result.dir, filename);
  if (!filePath || !existsSync(filePath)) return c.json({ error: "Thumbnail not found" }, 404);

  const data = await readFile(filePath);
  return new Response(data, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000",
    },
  });
});

export default app;

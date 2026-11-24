import { Hono } from "hono";
import { existsSync, statSync, createReadStream } from "fs";
import { readFile } from "fs/promises";
import { Readable } from "stream";
import { describeImageCached } from "../lib/vision";
import { resolveUploadPath, saveUploadBuffer } from "../lib/uploadPaths";
import { registerUploadAsset } from "../lib/assetRegistry";

const mimeTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  svg: "image/svg+xml", pdf: "application/pdf", txt: "text/plain", json: "application/json",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska",
  wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac",
};

const app = new Hono();

app.post("/uploads", async (c) => {
  const formData = await c.req.formData();
  const file = formData.get("file") as File;
  if (!file) return c.json({ error: "No file provided" }, 400);

  const arrayBuffer = await file.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  const { storedName } = await saveUploadBuffer(buffer, file.name);

  // Track as an asset if projectId is provided
  const projectId = formData.get("projectId") as string | null;
  if (projectId) {
    await registerUploadAsset({ projectId, storedName, fileName: file.name, fileSize: buffer.length });
  }

  return c.json({ url: `/api/uploads/${storedName}`, name: file.name });
});

/**
 * Triggered by the chat input as soon as a user attaches an image. Runs the
 * vision describe and caches the result so the chat request itself doesn't
 * have to block on it. Safe to call multiple times - the underlying cache
 * dedupes concurrent and repeat calls.
 */
app.post("/uploads/:filename/describe", async (c) => {
  const filename = c.req.param("filename");
  if (!/\.(png|jpg|jpeg|gif|webp|bmp|tiff)$/i.test(filename)) {
    return c.json({ error: "Not an image" }, 400);
  }
  const filePath = resolveUploadPath(filename);
  if (!filePath || !existsSync(filePath)) return c.json({ error: "File not found" }, 404);

  const body = await c.req.json().catch(() => ({}));
  const displayName = typeof body?.name === "string" && body.name.trim() ? body.name : filename;

  try {
    const description = await describeImageCached(filePath, filename, displayName);
    return c.json({ description });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

app.get("/uploads/:filename", async (c) => {
  const filename = c.req.param("filename");
  const filePath = resolveUploadPath(filename);

  if (!filePath || !existsSync(filePath)) return c.json({ error: "File not found" }, 404);

  const stat = statSync(filePath);
  const fileSize = stat.size;
  const ext = filename.split(".").pop()?.toLowerCase() || "";
  const contentType = mimeTypes[ext] || "application/octet-stream";

  // Handle Range requests for video/audio seeking
  const rangeHeader = c.req.header("range");
  if (rangeHeader) {
    const parts = rangeHeader.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
    const chunkSize = end - start + 1;

    const stream = createReadStream(filePath, { start, end });
    const webStream = Readable.toWeb(stream as unknown as Readable) as ReadableStream;

    return new Response(webStream, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Accept-Ranges": "bytes",
        "Content-Length": chunkSize.toString(),
        "Content-Type": contentType,
      },
    });
  }

  // Non-range request: return full file with Accept-Ranges header
  const data = await readFile(filePath);
  return new Response(data, {
    headers: {
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Content-Length": fileSize.toString(),
    },
  });
});

export default app;

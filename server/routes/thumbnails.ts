import { Hono } from "hono";
import { resolve } from "path";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { getUploadsDir } from "../lib/config";

const app = new Hono();

app.get("/thumbnails/:clipId/:filename", async (c) => {
  const clipId = c.req.param("clipId");
  const filename = c.req.param("filename");
  const filePath = resolve(getUploadsDir(), ".thumbnails", clipId, filename);

  if (!existsSync(filePath)) return c.json({ error: "Thumbnail not found" }, 404);

  const data = await readFile(filePath);
  return new Response(data, {
    headers: {
      "Content-Type": "image/jpeg",
      "Cache-Control": "public, max-age=31536000",
    },
  });
});

export default app;

import { Hono } from "hono";
import { bakeExists, bakeStoredName, isValidBakeKey, storeBake } from "../lib/effectBakes";

/**
 * Effect bake storage. The client renders a clip's GPU effects and posts the
 * H.264 stream here; export then reads the remuxed MP4 in place of the source.
 * See client/src/lib/effects/bake.ts for the producer.
 */
const app = new Hono();

app.get("/bakes/:key", (c) => {
  const key = c.req.param("key");
  if (!isValidBakeKey(key)) return c.json({ error: "Invalid bake key" }, 400);
  const exists = bakeExists(key);
  return c.json(exists ? { exists, storedName: bakeStoredName(key) } : { exists });
});

app.post("/bakes/:key", async (c) => {
  const key = c.req.param("key");
  if (!isValidBakeKey(key)) return c.json({ error: "Invalid bake key" }, 400);
  const frameRate = Number(c.req.query("frameRate"));
  if (!Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 240) {
    return c.json({ error: "frameRate query parameter is required" }, 400);
  }
  const body = Buffer.from(await c.req.arrayBuffer());
  if (body.length === 0) return c.json({ error: "Empty bake body" }, 400);

  const result = await storeBake(key, body, frameRate);
  if (result.error) {
    console.error("[bakes] remux failed:", result.error.slice(-2000));
    return c.json({ error: "Could not remux baked stream" }, 500);
  }
  return c.json({ storedName: result.storedName });
});

export default app;

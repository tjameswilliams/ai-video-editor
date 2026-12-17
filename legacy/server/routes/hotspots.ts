import { Hono } from "hono";
import { listHotspots, createHotspot, updateHotspot, deleteHotspot } from "../lib/hotspotService";

const app = new Hono();

app.get("/clips/:clipId/hotspots", async (c) => {
  const clipId = c.req.param("clipId");
  const rows = await listHotspots(clipId);
  return c.json(rows);
});

app.post("/clips/:clipId/hotspots", async (c) => {
  const clipId = c.req.param("clipId");
  const body = await c.req.json().catch(() => ({}));

  if (typeof body.time !== "number" || typeof body.targetX !== "number" || typeof body.targetY !== "number") {
    return c.json({ error: "time, targetX, targetY are required numbers" }, 400);
  }

  const result = await createHotspot(clipId, body);
  if ("error" in result) return c.json({ error: result.error }, 400);
  return c.json(result.row, 201);
});

app.put("/hotspots/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const result = await updateHotspot(id, body);
  if ("error" in result) {
    const status = result.error === "hotspot not found" ? 404 : 400;
    return c.json({ error: result.error }, status);
  }
  return c.json(result.row);
});

app.delete("/hotspots/:id", async (c) => {
  const id = c.req.param("id");
  const result = await deleteHotspot(id);
  if ("error" in result) return c.json({ error: result.error }, 404);
  return c.json({ success: true });
});

export default app;

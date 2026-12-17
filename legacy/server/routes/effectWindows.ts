import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import {
  createEffectWindow, listEffectWindows, validateEffectWindow, type WindowOwner,
} from "../lib/effectWindowOps";
import { isEffectWindowEasing } from "../../infographics/effectWindows";

/**
 * Effect window CRUD. Windows belong to a clip (clip-output seconds) or a
 * track (timeline seconds). See infographics/effectWindows.ts.
 */
const app = new Hono();

async function ownerExists(owner: WindowOwner): Promise<boolean> {
  if ("clipId" in owner) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, owner.clipId));
    return !!clip;
  }
  const [track] = await db.select().from(schema.tracks).where(eq(schema.tracks.id, owner.trackId));
  return !!track;
}

for (const kind of ["clips", "tracks"] as const) {
  const param = kind === "clips" ? "clipId" : "trackId";
  const ownerOf = (id: string): WindowOwner => (kind === "clips" ? { clipId: id } : { trackId: id });

  app.get(`/${kind}/:${param}/effect-windows`, async (c) => {
    return c.json(await listEffectWindows(ownerOf(c.req.param(param))));
  });

  app.post(`/${kind}/:${param}/effect-windows`, async (c) => {
    const owner = ownerOf(c.req.param(param));
    if (!(await ownerExists(owner))) return c.json({ error: "Not found" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const parsed = validateEffectWindow(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    return c.json(await createEffectWindow(owner, parsed.value), 201);
  });
}

app.put("/effect-windows/:id", async (c) => {
  const id = c.req.param("id");
  const [row] = await db.select().from(schema.effectWindows).where(eq(schema.effectWindows.id, id));
  if (!row) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const merged = {
    effect: row.effect,
    startTime: body.startTime ?? row.startTime,
    endTime: body.endTime ?? row.endTime,
    transitionIn: body.transitionIn ?? row.transitionIn ?? undefined,
    transitionOut: body.transitionOut ?? row.transitionOut ?? undefined,
    easing: body.easing ?? row.easing ?? undefined,
  };
  if (merged.easing !== undefined && !isEffectWindowEasing(merged.easing)) return c.json({ error: "Invalid easing" }, 400);
  const parsed = validateEffectWindow(merged);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  await db.update(schema.effectWindows)
    .set({ ...parsed.value, updatedAt: new Date().toISOString() })
    .where(eq(schema.effectWindows.id, id));
  const [updated] = await db.select().from(schema.effectWindows).where(eq(schema.effectWindows.id, id));
  return c.json(updated);
});

app.delete("/effect-windows/:id", async (c) => {
  await db.delete(schema.effectWindows).where(eq(schema.effectWindows.id, c.req.param("id")));
  return c.json({ success: true });
});

export default app;

import { Hono } from "hono";
import { db, schema } from "../db/client";

const app = new Hono();

/**
 * Secret values never leave the server in readable form. Any settings key
 * containing "apikey" (apiKey, sttApiKey, braveSearchApiKey, genPromptApiKey,
 * …) is masked in GET responses; the client shows the mask in its password
 * fields, and PUT ignores values that are exactly the mask so an untouched
 * field can never clobber the stored secret. This matters because the API
 * listens on a localhost port - without masking, any local process or web
 * page could read every credential with one unauthenticated GET.
 */
const SECRET_KEY_RE = /apikey/i;
const MASK = "••••••••";

function masked(rows: Array<{ key: string; value: string }>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.key] = SECRET_KEY_RE.test(row.key) && row.value ? MASK : row.value;
  }
  return result;
}

app.get("/settings", async (c) => {
  const rows = await db.select().from(schema.settings);
  return c.json(masked(rows));
});

app.put("/settings", async (c) => {
  const body = await c.req.json();
  for (const [key, value] of Object.entries(body)) {
    if (typeof value !== "string") continue;
    if (value === MASK) continue; // untouched masked secret - keep stored value
    await db
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
  }
  const rows = await db.select().from(schema.settings);
  return c.json(masked(rows));
});

export default app;

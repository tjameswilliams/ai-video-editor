import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getApiOrigin } from "../lib/config";

const app = new Hono();

const MODES = ["tools", "agent", "both"] as const;
type ConnectionMode = (typeof MODES)[number];
type ConnectionRow = typeof schema.externalAgentConnections.$inferSelect;

// Full tokens never ride on GET responses: GETs bypass the x-ave-token
// middleware (see server/index.ts), so listing masks them and the reveal
// endpoint is a POST. Same rationale as the apikey masking in settings.ts.
function maskToken(token: string): string {
  return `ave_...${token.slice(-4)}`;
}

function makeToken(): string {
  return `ave_${randomBytes(24).toString("hex")}`;
}

async function getLanEnabled(): Promise<boolean> {
  const [row] = await db
    .select()
    .from(schema.settings)
    .where(eq(schema.settings.key, "externalAgentsLanEnabled"));
  return row?.value === "true";
}

function getLanAddresses(): string[] {
  const addrs: string[] = [];
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === "IPv4" && !iface.internal) addrs.push(iface.address);
    }
  }
  return addrs;
}

function getPort(): number {
  const origin = getApiOrigin();
  if (!origin) return 3084;
  return Number(new URL(origin).port) || 3084;
}

function buildSnippets(token: string, port: number, lanAddresses: string[]) {
  const urls = [`http://127.0.0.1:${port}/mcp`, ...lanAddresses.map((a) => `http://${a}:${port}/mcp`)];
  const url = urls[0];
  const claudeCode = `claude mcp add --transport http ai-video-editor ${url} --header "Authorization: Bearer ${token}"`;
  // mcp-remote mishandles spaces inside --header values, so the header rides
  // in an env var per its documented workaround.
  const claudeDesktop = JSON.stringify(
    {
      mcpServers: {
        "ai-video-editor": {
          command: "npx",
          args: ["-y", "mcp-remote", url, "--header", "Authorization:${AUTH_HEADER}"],
          env: { AUTH_HEADER: `Bearer ${token}` },
        },
      },
    },
    null,
    2
  );
  const cursor = JSON.stringify(
    {
      mcpServers: {
        "ai-video-editor": {
          url,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2
  );
  const genericHttp = `POST ${url} with header "Authorization: Bearer ${token}" (MCP Streamable HTTP transport)`;
  return { urls, claudeCode, claudeDesktop, cursor, genericHttp };
}

app.get("/external-agents", async (c) => {
  const rows = await db.select().from(schema.externalAgentConnections);
  return c.json(rows.map((r: ConnectionRow) => ({ ...r, token: maskToken(r.token) })));
});

app.get("/external-agents/info", async (c) => {
  const lanEnabled = await getLanEnabled();
  const port = getPort();
  return c.json({
    port,
    origin: getApiOrigin() || `http://127.0.0.1:${port}`,
    lanEnabled,
    lanAddresses: lanEnabled ? getLanAddresses() : [],
  });
});

app.post("/external-agents", async (c) => {
  const body = await c.req.json();
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const mode = body.mode as ConnectionMode;
  if (!name) return c.json({ error: "Name is required" }, 400);
  if (!MODES.includes(mode)) return c.json({ error: `Mode must be one of: ${MODES.join(", ")}` }, 400);
  const now = new Date().toISOString();
  const row = {
    id: newId(),
    name,
    token: makeToken(),
    mode,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: null as string | null,
  };
  await db.insert(schema.externalAgentConnections).values(row);
  // The full token is returned once here (POST, so token-guarded in Electron);
  // afterwards it is only available via the reveal endpoint.
  return c.json(row);
});

app.patch("/external-agents/:id", async (c) => {
  const { id } = c.req.param();
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (body.name !== undefined) updates.name = String(body.name).trim();
  if (body.mode !== undefined) {
    if (!MODES.includes(body.mode)) return c.json({ error: `Mode must be one of: ${MODES.join(", ")}` }, 400);
    updates.mode = body.mode;
  }
  if (body.enabled !== undefined) updates.enabled = !!body.enabled;
  await db.update(schema.externalAgentConnections).set(updates).where(eq(schema.externalAgentConnections.id, id));
  const [row] = await db.select().from(schema.externalAgentConnections).where(eq(schema.externalAgentConnections.id, id));
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json({ ...row, token: maskToken(row.token) });
});

app.delete("/external-agents/:id", async (c) => {
  const { id } = c.req.param();
  await db.delete(schema.externalAgentConnections).where(eq(schema.externalAgentConnections.id, id));
  return c.json({ ok: true });
});

app.post("/external-agents/:id/reveal", async (c) => {
  const { id } = c.req.param();
  const [row] = await db.select().from(schema.externalAgentConnections).where(eq(schema.externalAgentConnections.id, id));
  if (!row) return c.json({ error: "Not found" }, 404);
  const lanEnabled = await getLanEnabled();
  const port = getPort();
  const lanAddresses = lanEnabled ? getLanAddresses() : [];
  const snippets = buildSnippets(row.token, port, lanAddresses);
  return c.json({
    token: row.token,
    url: snippets.urls[0],
    urls: snippets.urls,
    snippets,
  });
});

export default app;

import type { Context, Next } from "hono";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";

/**
 * When LAN exposure is enabled the server binds 0.0.0.0, but only two
 * surfaces are meant for remote callers: /mcp (which enforces its own Bearer
 * auth on every request) and GET /api/uploads/* (media delivery for the
 * http_url values the MCP tools return). Everything else - settings, API
 * keys, project mutation routes - stays loopback-only, guarded here.
 */

let lanEnabled = false;

export function isLanEnabled(): boolean {
  return lanEnabled;
}

/** Read the persisted toggle and prime the in-memory flag. Called at boot;
 *  changing the setting requires an app restart to rebind anyway. */
export async function loadLanEnabled(): Promise<boolean> {
  try {
    const [row] = await db
      .select()
      .from(schema.settings)
      .where(eq(schema.settings.key, "externalAgentsLanEnabled"));
    lanEnabled = row?.value === "true";
  } catch {
    lanEnabled = false;
  }
  return lanEnabled;
}

type ConnInfoFn = (c: Context) => { remote?: { address?: string } };
let connInfoFn: ConnInfoFn | null = null;

async function getRemoteAddress(c: Context): Promise<string | null> {
  if (!connInfoFn) {
    const isBun = typeof (globalThis as Record<string, unknown>).Bun !== "undefined";
    try {
      if (isBun) {
        const mod = await import("hono/bun");
        connInfoFn = mod.getConnInfo as ConnInfoFn;
      } else {
        const mod = await import("@hono/node-server/conninfo");
        connInfoFn = mod.getConnInfo as ConnInfoFn;
      }
    } catch {
      return null;
    }
  }
  try {
    return connInfoFn(c).remote?.address ?? null;
  } catch {
    return null;
  }
}

function isLoopback(address: string): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    address.startsWith("127.")
  );
}

export async function remoteGuard(c: Context, next: Next): Promise<Response | void> {
  if (!lanEnabled) return next();

  const address = await getRemoteAddress(c);
  // Unknown address: fail closed for anything but the always-authed /mcp.
  if (address && isLoopback(address)) return next();

  const path = new URL(c.req.url).pathname;
  if (path === "/mcp") return next();
  if (address && c.req.method === "GET" && path.startsWith("/api/uploads/")) return next();

  return c.json({ error: "Forbidden: this endpoint is only available on localhost" }, 403);
}

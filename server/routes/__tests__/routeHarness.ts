import type { Hono } from "hono";

/**
 * Tiny test client for a Hono sub-app: builds a Request, calls
 * `app.fetch()`, and returns parsed JSON + status. Routes are registered
 * without the `/api` prefix the main server adds, so paths here are written
 * as the route file declares them (e.g. `/projects/:id/overlays`).
 */
export async function call<T = unknown>(
  app: Hono,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const res = await app.fetch(new Request(`http://test${path}`, init));
  const text = await res.text();
  let json: T;
  try { json = text ? (JSON.parse(text) as T) : (null as unknown as T); }
  catch { json = text as unknown as T; }
  return { status: res.status, json };
}

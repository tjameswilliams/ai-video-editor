import { Hono } from "hono";
import { cors } from "hono/cors";
import projects from "./routes/projects";
import tracks from "./routes/tracks";
import messages from "./routes/messages";
import settingsRoutes from "./routes/settings";
import chat from "./routes/chat";
import uploads from "./routes/uploads";
import mcpServerRoutes from "./routes/mcpServers";
import undo from "./routes/undo";
import markers from "./routes/markers";
import thumbnails from "./routes/thumbnails";
import overlayRoutes from "./routes/overlays";
import transitionRoutes from "./routes/transitions";
import clipZoomRoutes from "./routes/clipZooms";
import hotspotRoutes from "./routes/hotspots";
import exportRoute from "./routes/exportRoute";
import comfyuiRoutes from "./routes/comfyui";
import workflowMappingRoutes from "./routes/workflowMapping";
import planRoutes from "./routes/plans";
import folderRoutes from "./routes/folders";
import assetRoutes from "./routes/assets";
import customComponentRoutes from "./routes/customComponents";
import styleguideRoutes from "./routes/styleguides";
import runRoutes from "./routes/runs";
import preflightRoutes from "./routes/preflight";
import updateCheckRoutes from "./routes/updateCheck";
import { mcpClientManager } from "./lib/mcp/clientManager";
import { backfillOverlayComponents } from "./lib/overlayMigration";
import { reconcileInterruptedRuns } from "./lib/agentRuns";
import { reconcileStreamingMessages } from "./lib/chatPersistence";

const app = new Hono();

backfillOverlayComponents()
  .then(({ scanned, updated }) => {
    if (scanned > 0) {
      console.log(`[overlay-migration] scanned=${scanned} updated=${updated}`);
    }
  })
  .catch((err) => console.error("[overlay-migration] Backfill failed:", err));

// On boot there are no in-memory runs, so any DB row still marked "running" (or
// message still "streaming") was orphaned by a restart - mark them terminal so
// the UI doesn't show phantom in-flight work.
Promise.all([reconcileInterruptedRuns(), reconcileStreamingMessages()])
  .then(([runs, msgs]) => {
    if (runs > 0 || msgs > 0) {
      console.log(`[runs] reconciled ${runs} interrupted run(s), ${msgs} streaming message(s)`);
    }
  })
  .catch((err) => console.error("[runs] reconcile failed:", err));

// Same-origin only. The client is served from this same server (Electron)
// or proxied through Vite (dev), so no cross-origin access is needed - and a
// wildcard here would let any web page the user visits read responses off
// the local port. cors() with no origin config echoes nothing permissive.
app.use("/api/*", cors({ origin: [] }));

// When an API token is configured (Electron sets one at startup), every
// mutating request must carry it in x-ave-token. GETs are exempt because
// media loads (<img>/<video>, Remotion's Chromium fetching /api/uploads/…,
// download links) can't attach headers - cross-origin *reading* of GETs is
// already blocked by the same-origin CORS policy above, and secrets in GET
// bodies are masked at the route level (see routes/settings.ts).
app.use("/api/*", async (c, next) => {
  const { getApiToken } = await import("./lib/config");
  const token = getApiToken();
  if (!token || c.req.method === "GET" || c.req.method === "HEAD" || c.req.method === "OPTIONS") {
    return next();
  }
  if (c.req.header("x-ave-token") === token) return next();
  return c.json({ error: "Unauthorized - missing or invalid x-ave-token header" }, 401);
});

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api/projects", projects);
app.route("/api", tracks);
app.route("/api", messages);
app.route("/api", settingsRoutes);
app.route("/api", chat);
app.route("/api", uploads);
app.route("/api", mcpServerRoutes);
app.route("/api", undo);
app.route("/api", markers);
app.route("/api", thumbnails);
app.route("/api", overlayRoutes);
app.route("/api", transitionRoutes);
app.route("/api", clipZoomRoutes);
app.route("/api", hotspotRoutes);
app.route("/api", exportRoute);
app.route("/api", comfyuiRoutes);
app.route("/api", workflowMappingRoutes);
app.route("/api", planRoutes);
app.route("/api", folderRoutes);
app.route("/api", assetRoutes);
app.route("/api", customComponentRoutes);
app.route("/api", styleguideRoutes);
app.route("/api", runRoutes);
app.route("/api", preflightRoutes);
app.route("/api", updateCheckRoutes);

// Init external MCP connections on startup
mcpClientManager.initAll().catch((err) =>
  console.error("[mcp-client] Init failed:", err)
);

const port = 3084;

const isBun = typeof globalThis.Bun !== "undefined";
const isElectron = typeof process !== "undefined" && process.versions && !!process.versions.electron;

if (!isBun && !isElectron) {
  const { serve } = await import("@hono/node-server");
  const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
  console.log(`[server] Listening on http://localhost:${port}`);
  (globalThis as Record<string, unknown>).__honoServer = server;
  const { setApiPort } = await import("./lib/config");
  setApiPort(port);
}

if (isBun) {
  // Bun's `export default { port, fetch }` server is bound by the runtime
  // before this module finishes evaluating, so by the time anything calls
  // getApiOrigin() the port has already been claimed.
  const { setApiPort } = await import("./lib/config");
  setApiPort(port);
}

export { app, port };

export default {
  port,
  // Loopback only - this server carries API keys and spawns local tools;
  // it must never be reachable from the network.
  hostname: "127.0.0.1",
  fetch: app.fetch,
  idleTimeout: 0,
  maxRequestBodySize: 1024 * 1024 * 500,
};

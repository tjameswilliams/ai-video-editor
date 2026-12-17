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
import bakeRoutes from "./routes/bakes";
import effectWindowRoutes from "./routes/effectWindows";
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
import externalAgentRoutes from "./routes/externalAgents";
import eventRoutes from "./routes/events";
import { mcpClientManager } from "./lib/mcp/clientManager";
import { ensureComfyMcpServer } from "./lib/mcp/comfyMcp";
import { handleMcpRequest } from "./lib/mcp/httpServer";
import { remoteGuard, loadLanEnabled } from "./lib/remoteGuard";
import { backfillOverlayComponents } from "./lib/overlayMigration";
import { reconcileInterruptedRuns } from "./lib/agentRuns";
import { reconcileStreamingMessages } from "./lib/chatPersistence";
import { scheduleRemotionCachePrune } from "./lib/remotionCachePrune";

const app = new Hono();

// When LAN exposure is on, non-loopback clients may only reach /mcp and
// GET /api/uploads/* - everything else is loopback-only (see remoteGuard).
app.use("*", remoteGuard);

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
app.route("/api", bakeRoutes);
app.route("/api", effectWindowRoutes);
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
app.route("/api", eventRoutes);
app.route("/api", externalAgentRoutes);

// MCP over Streamable HTTP for external agents. Mounted at the root, outside
// the /api CORS and x-ave-token middleware: it carries its own Bearer auth
// (per-connection tokens from Settings, External Agents) on every request.
app.all("/mcp", (c) => handleMcpRequest(c.req.raw));

// Init external MCP connections on startup
// The first-party ComfyUI MCP row is created (disabled) before init so the
// settings UI always has one to show.
ensureComfyMcpServer()
  .catch((err) => console.error("[mcp-client] ComfyUI MCP setup failed:", err))
  .then(() => mcpClientManager.initAll())
  .catch((err) => console.error("[mcp-client] Init failed:", err));

// Trim the overlay render cache back under its size cap.
scheduleRemotionCachePrune();

const port = Number(process.env.AVE_PORT) || 3084;

const isBun = typeof globalThis.Bun !== "undefined";
const isElectron = typeof process !== "undefined" && process.versions && !!process.versions.electron;

// LAN exposure (Settings, External Agents) rebinds to 0.0.0.0. Restart
// required: the flag is read once at boot.
const lanEnabled = await loadLanEnabled().catch(() => false);
const hostname = lanEnabled ? "0.0.0.0" : "127.0.0.1";

if (!isBun && !isElectron) {
  const { serve } = await import("@hono/node-server");
  const server = serve({ fetch: app.fetch, port, hostname });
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
  // Loopback by default - this server carries API keys and spawns local
  // tools. With the LAN toggle on it binds 0.0.0.0, and remoteGuard limits
  // non-loopback clients to /mcp (Bearer-authed) and uploads GETs.
  hostname,
  fetch: app.fetch,
  idleTimeout: 0,
  maxRequestBodySize: 1024 * 1024 * 500,
};

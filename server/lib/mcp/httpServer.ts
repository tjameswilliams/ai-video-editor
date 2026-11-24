import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { getApiOrigin, getAppVersion } from "../config";
import { DIRECT_TOOL_SCHEMAS, callDirectTool, type McpToolSession } from "./directTools";
import { AGENT_TOOL_SCHEMAS, callAgentTool } from "./agentTools";

// MCP over Streamable HTTP for external agents (Claude Code, Cursor, custom
// clients). Mounted at /mcp in server/index.ts, outside the /api middleware:
// this endpoint has its own Bearer auth against external_agent_connections
// and enforces it on every request, GETs included.

type ConnectionRow = typeof schema.externalAgentConnections.$inferSelect;

interface HttpMcpSession {
  transport: WebStandardStreamableHTTPServerTransport;
  server: Server;
  connectionId: string;
  toolSession: McpToolSession;
  origin: string;
  lastActivity: number;
}

const sessions = new Map<string, HttpMcpSession>();

const SESSION_IDLE_MS = 30 * 60 * 1000;
let gcTimer: ReturnType<typeof setInterval> | null = null;

function ensureGc() {
  if (gcTimer) return;
  gcTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [sid, s] of sessions) {
      if (s.lastActivity < cutoff) {
        sessions.delete(sid);
        s.transport.close().catch(() => {});
      }
    }
    if (sessions.size === 0 && gcTimer) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
  }, 60 * 1000);
  // Do not hold the process open just for session GC.
  (gcTimer as { unref?: () => void }).unref?.();
}

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

const lastUsedWrites = new Map<string, number>();

function touchLastUsed(connectionId: string) {
  const now = Date.now();
  const prev = lastUsedWrites.get(connectionId) || 0;
  if (now - prev < 60 * 1000) return;
  lastUsedWrites.set(connectionId, now);
  db.update(schema.externalAgentConnections)
    .set({ lastUsedAt: new Date().toISOString() })
    .where(eq(schema.externalAgentConnections.id, connectionId))
    .catch?.(() => {});
}

async function authenticate(req: Request): Promise<ConnectionRow | null> {
  const header = req.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  const [row] = await db
    .select()
    .from(schema.externalAgentConnections)
    .where(eq(schema.externalAgentConnections.token, token));
  if (!row || !row.enabled) return null;
  return row;
}

function requestOrigin(req: Request): string {
  const host = req.headers.get("host");
  if (host) return `http://${host}`;
  return getApiOrigin() || "http://127.0.0.1:3084";
}

function buildServerForConnection(conn: ConnectionRow, toolSession: McpToolSession, getOrigin: () => string): Server {
  const server = new Server(
    { name: "ai-video-editor", version: getAppVersion() },
    { capabilities: { tools: {} } }
  );

  const includeDirect = conn.mode === "tools" || conn.mode === "both";
  const includeAgent = conn.mode === "agent" || conn.mode === "both";

  const schemas: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {};
  if (includeDirect) Object.assign(schemas, DIRECT_TOOL_SCHEMAS);
  if (includeAgent) {
    // Agent mode still needs project discovery/creation/selection; these live
    // in the direct schema map and are session-scoped, not editor mutations.
    schemas.list_projects = DIRECT_TOOL_SCHEMAS.list_projects;
    schemas.create_project = DIRECT_TOOL_SCHEMAS.create_project;
    schemas.clone_project = DIRECT_TOOL_SCHEMAS.clone_project;
    schemas.set_active_project = DIRECT_TOOL_SCHEMAS.set_active_project;
    Object.assign(schemas, AGENT_TOOL_SCHEMAS);
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(schemas).map(([name, def]) => ({
      name,
      description: def.description,
      inputSchema: def.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (!(name in schemas)) {
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
    const toolArgs = args as Record<string, unknown>;
    if (includeAgent && name in AGENT_TOOL_SCHEMAS) {
      return callAgentTool(name, toolArgs, toolSession, getOrigin());
    }
    return callDirectTool(name, toolArgs, toolSession);
  });

  return server;
}

export async function handleMcpRequest(req: Request): Promise<Response> {
  // DNS rebinding defense: browsers always send Origin on cross-origin
  // requests; a non-local Origin means a web page is probing the port.
  // Non-browser MCP clients send no Origin header at all.
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      const hostname = new URL(origin).hostname;
      if (hostname !== "localhost" && hostname !== "127.0.0.1" && hostname !== "[::1]") {
        return jsonRpcError(403, -32000, "Forbidden origin");
      }
    } catch {
      return jsonRpcError(403, -32000, "Forbidden origin");
    }
  }

  const conn = await authenticate(req);
  if (!conn) {
    return jsonRpcError(401, -32000, "Unauthorized: missing or invalid Bearer token. Create a connection in Settings, External Agents.");
  }
  touchLastUsed(conn.id);

  const sessionId = req.headers.get("mcp-session-id");
  if (sessionId) {
    const session = sessions.get(sessionId);
    if (!session) {
      // Transport-level 404 makes well-behaved clients re-initialize.
      return jsonRpcError(404, -32001, "Session not found");
    }
    if (session.connectionId !== conn.id) {
      return jsonRpcError(403, -32000, "Session belongs to a different connection");
    }
    session.lastActivity = Date.now();
    session.origin = requestOrigin(req);
    return session.transport.handleRequest(req);
  }

  // No session header: this should be an initialize request. The transport
  // itself rejects non-initialize requests without a session.
  const toolSession: McpToolSession = { activeProjectId: null };
  let sessionRef: HttpMcpSession | null = null;
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (sid) => {
      if (sessionRef) {
        sessions.set(sid, sessionRef);
        ensureGc();
      }
    },
    onsessionclosed: (sid) => {
      sessions.delete(sid);
    },
  });
  const server = buildServerForConnection(conn, toolSession, () => sessionRef?.origin || requestOrigin(req));
  sessionRef = {
    transport,
    server,
    connectionId: conn.id,
    toolSession,
    origin: requestOrigin(req),
    lastActivity: Date.now(),
  };
  await server.connect(transport);
  return transport.handleRequest(req);
}

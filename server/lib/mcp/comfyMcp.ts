/**
 * First-party ComfyUI MCP server (ported from ai-image-chat).
 *
 * Comfy's official MCP server (Comfy-Org/comfy-mcp) is a stdio process that
 * drives one ComfyUI. It runs on THIS machine and is pointed at the configured
 * ComfyUI (which may be remote) with COMFYUI_URL. It lives as an ordinary
 * mcp_servers row tagged role = "comfyui", so the user can edit its command
 * (e.g. `ssh gpu-box comfy-mcp` to run it on the GPU machine itself), turn it
 * off, or reconnect it. Its tools are NOT flattened into the agent's tool
 * list; the agent reaches them through comfy_mcp_list_tools /
 * comfy_mcp_tool_schema / comfy_mcp_call (see tools/comfyDirect.ts).
 *
 * With COMFYUI_URL set, comfy-mcp remotes its submit/job/upload tools to that
 * machine; its discovery tools (templates, node and model search) still read
 * the local comfy-cli install. The agent's own comfy_* tools query the server
 * directly, which is why both exist.
 */

import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { newId } from "../nanoid";
import { getComfyConfig } from "../comfyuiClient";
import { mcpClientManager, type McpConnectionStatus } from "./clientManager";

export const COMFY_MCP_ROLE = "comfyui";
const DEFAULT_NAME = "comfyui";
const DEFAULT_COMMAND = "uvx";
const DEFAULT_ARGS = ["--with", "comfy-cli>=1.14.0", "comfy-mcp"];
const DEFAULT_COMFY_URL = "http://localhost:8188";

/**
 * Tools on the ComfyUI MCP that install software, restart or update ComfyUI,
 * download models, or spend partner-API credits. A chat about editing a video
 * should never trigger those on its own, so they are hidden unless the user
 * opts in (settings key comfyMcpAllowAdminTools = "true").
 */
export const COMFY_MCP_ADMIN_TOOLS = new Set([
  "launch_comfyui", "stop_comfyui", "restart_comfyui", "update_comfyui", "switch_comfyui_version",
  "install_node", "download_model", "download", "auth_login", "partner_generate",
]);

export async function comfyMcpAdminAllowed(): Promise<boolean> {
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, "comfyMcpAllowAdminTools"));
  return row?.value === "true";
}

export type ComfyMcpRow = typeof schema.mcpServers.$inferSelect;

export async function getComfyMcpRow(): Promise<ComfyMcpRow | null> {
  const [row] = await db.select().from(schema.mcpServers).where(eq(schema.mcpServers.role, COMFY_MCP_ROLE));
  return row ?? null;
}

async function comfyUrl(): Promise<string> {
  return (await getComfyConfig()).baseUrl || DEFAULT_COMFY_URL;
}

/**
 * Make sure the ComfyUI MCP row exists. A new row starts DISABLED: enabling it
 * makes this app download and run the comfy-mcp package, which is the user's
 * call to make.
 */
export async function ensureComfyMcpServer(): Promise<ComfyMcpRow> {
  const existing = await getComfyMcpRow();
  if (existing) return existing;
  const now = new Date().toISOString();
  const row = {
    id: newId(), name: DEFAULT_NAME, command: DEFAULT_COMMAND,
    args: JSON.stringify(DEFAULT_ARGS),
    env: JSON.stringify({ COMFYUI_URL: await comfyUrl() }),
    enabled: false, role: COMFY_MCP_ROLE, createdAt: now, updatedAt: now,
  };
  await db.insert(schema.mcpServers).values(row);
  return row;
}

/** Keep the row's COMFYUI_URL in step with the ComfyUI URL setting. */
export async function syncComfyMcpUrl(): Promise<void> {
  const row = await getComfyMcpRow();
  if (!row) return;
  let env: Record<string, string> = {};
  try { env = JSON.parse(row.env || "{}"); } catch { /* reset below */ }
  const url = await comfyUrl();
  // Only rewrite a URL we manage: a user who removed COMFYUI_URL (e.g. to run
  // comfy-mcp over ssh on the GPU box) has opted out of the sync.
  if (!("COMFYUI_URL" in env) || env.COMFYUI_URL === url) return;
  env.COMFYUI_URL = url;
  await db.update(schema.mcpServers)
    .set({ env: JSON.stringify(env), updatedAt: new Date().toISOString() })
    .where(eq(schema.mcpServers.id, row.id));
  if (row.enabled) void mcpClientManager.refreshServer(row.id);
}

export interface ComfyMcpState extends McpConnectionStatus {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  allowAdminTools: boolean;
}

export async function getComfyMcpState(): Promise<ComfyMcpState> {
  const row = await ensureComfyMcpServer();
  let args: string[] = [];
  let env: Record<string, string> = {};
  try { args = JSON.parse(row.args || "[]"); } catch { /* keep empty */ }
  try { env = JSON.parse(row.env || "{}"); } catch { /* keep empty */ }
  return {
    id: row.id, name: row.name, enabled: row.enabled, command: row.command, args, env,
    allowAdminTools: await comfyMcpAdminAllowed(),
    ...mcpClientManager.getStatus(row.id, row.enabled),
  };
}

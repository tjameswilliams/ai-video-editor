import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";

interface ManagedServer {
  id: string;
  name: string;
  role: string | null;
  client: Client;
  transport: StdioClientTransport;
  tools: Array<{ name: string; description?: string; inputSchema: unknown }>;
}

interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: unknown;
  };
}

export interface McpConnectionStatus {
  status: "connecting" | "connected" | "error" | "disabled";
  error?: string;
  toolCount: number;
}

/** ComfyUI jobs run for minutes; the SDK's 60s default would abandon them. */
const LONG_CALL_TIMEOUT_MS = 30 * 60 * 1000;

class McpClientManager {
  private servers = new Map<string, ManagedServer>();
  // Last connect failure per server id, and the ids with a connect in flight,
  // so the settings UI and the agent can say WHY a server is not available.
  private errors = new Map<string, string>();
  private connecting = new Map<string, Promise<void>>();

  async initAll(): Promise<void> {
    const configs = await db
      .select()
      .from(schema.mcpServers)
      .where(eq(schema.mcpServers.enabled, true));

    for (const config of configs) {
      // The ComfyUI MCP starts through uvx, which downloads the package on
      // first run. That can take a minute and must not hold up the others.
      if (config.role === "comfyui") {
        void this.refreshServer(config.id);
        continue;
      }
      try {
        await this.connectServer(config);
        console.log(`[mcp-client] Connected to "${config.name}" (${config.id})`);
      } catch (err) {
        console.error(
          `[mcp-client] Failed to connect to "${config.name}":`,
          (err as Error).message
        );
      }
    }
  }

  async connectServer(config: {
    id: string;
    name: string;
    command: string;
    args: string | null;
    env: string | null;
    role?: string | null;
  }): Promise<void> {
    if (this.servers.has(config.id)) {
      await this.disconnectServer(config.id);
    }

    const args = JSON.parse(config.args || "[]") as string[];
    const env = JSON.parse(config.env || "{}") as Record<string, string>;

    const transport = new StdioClientTransport({
      command: config.command,
      args,
      env: { ...process.env, ...env } as Record<string, string>,
    });

    const client = new Client({
      name: "ai-video-editor",
      version: "1.0.0",
    });

    await client.connect(transport);

    const toolsResult = await client.listTools();
    const tools = toolsResult.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));

    this.servers.set(config.id, {
      id: config.id,
      name: config.name,
      role: config.role ?? null,
      client,
      transport,
      tools,
    });
  }

  async disconnectServer(id: string): Promise<void> {
    const server = this.servers.get(id);
    if (!server) return;
    try { await server.client.close(); } catch {}
    this.servers.delete(id);
  }

  async disconnectAll(): Promise<void> {
    for (const id of this.servers.keys()) {
      await this.disconnectServer(id);
    }
  }

  async refreshServer(id: string): Promise<void> {
    const [config] = await db
      .select()
      .from(schema.mcpServers)
      .where(eq(schema.mcpServers.id, id));
    this.errors.delete(id);
    if (!config || !config.enabled) {
      await this.disconnectServer(id);
      return;
    }
    const attempt = this.connectServer(config).catch((err) => {
      this.errors.set(id, (err as Error).message);
      console.error(`[mcp-client] Failed to connect to "${config.name}":`, (err as Error).message);
    }).finally(() => {
      if (this.connecting.get(id) === attempt) this.connecting.delete(id);
    });
    this.connecting.set(id, attempt);
    await attempt;
  }

  /** Live state of one configured server, for the settings UI and the agent. */
  getStatus(id: string, enabled: boolean): McpConnectionStatus {
    const server = this.servers.get(id);
    if (server) return { status: "connected", toolCount: server.tools.length };
    if (this.connecting.has(id)) return { status: "connecting", toolCount: 0 };
    if (!enabled) return { status: "disabled", toolCount: 0 };
    const error = this.errors.get(id);
    return error ? { status: "error", error, toolCount: 0 } : { status: "connecting", toolCount: 0 };
  }

  /** Wait for an in-flight connect (e.g. the first uvx download) to settle. */
  async whenSettled(id: string): Promise<void> {
    await this.connecting.get(id);
  }

  getServerToolSchemas(id: string): Array<{ name: string; description?: string; inputSchema: unknown }> | null {
    return this.servers.get(id)?.tools ?? null;
  }

  /**
   * Call a tool on a server addressed by id, with a long timeout and optional
   * cancellation. Used by the comfy_mcp_* meta-tools, whose server is not
   * flattened into the agent's tool list.
   */
  async callServerTool(
    id: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; result: unknown }> {
    const target = this.servers.get(id);
    if (!target) return { success: false, result: `MCP server is not connected${this.errors.get(id) ? `: ${this.errors.get(id)}` : ""}` };
    if (!target.tools.some((t) => t.name === toolName)) {
      return { success: false, result: `"${target.name}" has no tool "${toolName}". List its tools first.` };
    }
    try {
      const result = await target.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout: LONG_CALL_TIMEOUT_MS, signal },
      );
      const content = result.content;
      if (Array.isArray(content)) {
        const textParts = content
          .filter((c: { type: string }) => c.type === "text")
          .map((c: { type: string; text?: string }) => c.text)
          .join("\n");
        return { success: !result.isError, result: textParts || content };
      }
      return { success: !result.isError, result: result.structuredContent ?? content };
    } catch (err) {
      return { success: false, result: `Error calling ${toolName} on "${target.name}": ${(err as Error).message}` };
    }
  }

  getAllToolDefinitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const server of this.servers.values()) {
      // The ComfyUI MCP publishes ~40 tools; flattening them into every
      // request would crowd the context. It is reached via comfy_mcp_* instead.
      if (server.role === "comfyui") continue;
      for (const tool of server.tools) {
        defs.push({
          type: "function",
          function: {
            name: `mcp__${server.name}__${tool.name}`,
            description: tool.description || "",
            parameters: tool.inputSchema || { type: "object", properties: {} },
          },
        });
      }
    }
    return defs;
  }

  async callTool(
    namespacedName: string,
    args: Record<string, unknown>
  ): Promise<{ success: boolean; result: unknown }> {
    const parts = namespacedName.split("__");
    if (parts.length < 3 || parts[0] !== "mcp") {
      return { success: false, result: `Invalid external tool name: ${namespacedName}` };
    }

    const serverName = parts[1];
    const toolName = parts.slice(2).join("__");

    let target: ManagedServer | undefined;
    for (const server of this.servers.values()) {
      if (server.name === serverName) {
        target = server;
        break;
      }
    }

    if (!target) {
      return { success: false, result: `MCP server "${serverName}" is not connected` };
    }

    try {
      const result = await target.client.callTool({ name: toolName, arguments: args });
      const content = result.content;
      if (Array.isArray(content)) {
        const textParts = content
          .filter((c: { type: string }) => c.type === "text")
          .map((c: { type: string; text?: string }) => c.text)
          .join("\n");
        return { success: !result.isError, result: textParts || content };
      }
      return { success: !result.isError, result: content };
    } catch (err) {
      return {
        success: false,
        result: `Error calling ${toolName} on "${serverName}": ${(err as Error).message}`,
      };
    }
  }

  isExternalTool(name: string): boolean {
    return name.startsWith("mcp__");
  }

  getConnectedServerIds(): string[] {
    return Array.from(this.servers.keys());
  }

  getServerTools(id: string): Array<{ name: string; description?: string }> | null {
    const server = this.servers.get(id);
    if (!server) return null;
    return server.tools.map((t) => ({ name: t.name, description: t.description }));
  }
}

export const mcpClientManager = new McpClientManager();

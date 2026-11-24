import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, and } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { parseInputMap, validateInputMap } from "../lib/workflowInputMap";
import {
  getComfyConfig,
  setComfyConfig,
  analyzeWorkflow,
  testConnection,
  getComfyDisabledWorkflowIds,
  setComfyDisabledWorkflowIds,
} from "../lib/comfyuiClient";
import { startSkillBuild, getSkillBuildState } from "../lib/skillAgent";
import { syncComfyMcpUrl, getComfyMcpState, ensureComfyMcpServer } from "../lib/mcp/comfyMcp";
import { mcpClientManager } from "../lib/mcp/clientManager";

const app = new Hono();

// Get ComfyUI plugin config
app.get("/plugins/comfyui/config", async (c) => {
  const config = await getComfyConfig();
  return c.json(config);
});

// Update ComfyUI plugin config
app.put("/plugins/comfyui/config", async (c) => {
  const body = await c.req.json();
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === "string") {
      await setComfyConfig(key, value);
    }
  }
  // The ComfyUI MCP server is pointed at this URL; keep it in step.
  if (typeof body.baseUrl === "string") await syncComfyMcpUrl();
  const config = await getComfyConfig();
  return c.json(config);
});

// Test ComfyUI connection
app.post("/plugins/comfyui/test", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const config = await getComfyConfig();
  const url = (body.baseUrl as string) || config.baseUrl || "http://localhost:8188";
  const ok = await testConnection(url);
  return c.json({ success: ok, url });
});

// Analyze a workflow JSON
app.post("/plugins/comfyui/analyze-workflow", async (c) => {
  const body = await c.req.json();
  const workflowJson = body.workflowJson as string;
  if (!workflowJson) return c.json({ error: "No workflowJson provided" }, 400);
  const analysis = analyzeWorkflow(workflowJson);
  return c.json(analysis);
});

// List saved workflows
app.get("/plugins/comfyui/workflows", async (c) => {
  const disabledIds = await getComfyDisabledWorkflowIds();
  const rows = await db.select().from(schema.workflows)
    .where(eq(schema.workflows.pluginId, "comfyui"));
  return c.json(rows.map((r) => ({
    ...r,
    enabled: !disabledIds.has(r.id),
    workflowJson: undefined, // Don't send full JSON in list
  })));
});

// Get a specific workflow (with JSON)
app.get("/plugins/comfyui/workflows/:id", async (c) => {
  const id = c.req.param("id");
  const disabledIds = await getComfyDisabledWorkflowIds();
  const [row] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, id));
  if (!row) return c.json({ error: "Not found" }, 404);
  return c.json({ ...row, enabled: !disabledIds.has(row.id) });
});

// Create workflow
app.post("/plugins/comfyui/workflows", async (c) => {
  const body = await c.req.json();
  const now = new Date().toISOString();

  // Auto-analyze if workflowJson provided
  let analysis: ReturnType<typeof analyzeWorkflow> | null = null;
  if (body.workflowJson) {
    analysis = analyzeWorkflow(body.workflowJson);
  }

  const id = newId();
  await db.insert(schema.workflows).values({
    id,
    pluginId: "comfyui",
    name: body.name || "Untitled Workflow",
    description: body.description || "",
    workflowType: body.workflowType || analysis?.suggestedType || "t2i",
    workflowJson: body.workflowJson || null,
    promptNodeId: body.promptNodeId || analysis?.promptNodeId || null,
    outputNodeId: body.outputNodeId || analysis?.outputNodeId || null,
    imageInputNodeId: body.imageInputNodeId || analysis?.imageInputNodeId || null,
    endImageInputNodeId: body.endImageInputNodeId || analysis?.endImageInputNodeId || null,
    audioInputNodeId: body.audioInputNodeId || analysis?.audioInputNodeId || null,
    voiceInputNodeId: body.voiceInputNodeId || analysis?.voiceInputNodeId || null,
    defaultVoiceFile: body.defaultVoiceFile || null,
    defaultCfg: body.defaultCfg ?? analysis?.cfg ?? null,
    postfix: body.postfix || "",
    overrideBaseUrl: body.overrideBaseUrl || null,
    trimEndFrames: body.trimEndFrames ?? 0,
    isDefault: body.isDefault ? 1 : 0,
    createdAt: now,
    updatedAt: now,
  });

  const [created] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, id));
  return c.json({ ...created, enabled: true }, 201);
});

// Update workflow
app.put("/plugins/comfyui/workflows/:id", async (c) => {
  const id = c.req.param("id");
  const body = await c.req.json();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };

  for (const key of ["name", "description", "workflowType", "workflowJson", "promptNodeId", "outputNodeId",
    "imageInputNodeId", "endImageInputNodeId", "audioInputNodeId", "voiceInputNodeId", "defaultVoiceFile", "defaultCfg", "postfix", "overrideBaseUrl", "trimEndFrames", "usageNotes", "promptGuide"]) {
    if (body[key] !== undefined) updates[key] = body[key];
  }
  // A hand-written skill counts as a skill.
  if (typeof body.promptGuide === "string") {
    updates.skillStatus = body.promptGuide.trim() ? "ready" : "none";
    updates.skillUpdatedAt = updates.updatedAt;
    updates.skillError = null;
  }

  // Replacing the JSON can strand a confirmed map on node ids that no longer
  // exist. applyInputMap skips missing nodes silently, so leaving the map
  // "confirmed" would reintroduce exactly the quiet no-op this feature exists
  // to eliminate. Re-validate and demote to draft on any error, which makes
  // prepareWorkflow ignore it and the UI show it as needing a re-map.
  let mapDemoted = false;
  if (typeof body.workflowJson === "string") {
    const [current] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, id));
    const map = current?.mapStatus === "confirmed" ? parseInputMap(current.inputMap) : null;
    if (map) {
      const { issues } = validateInputMap(map, body.workflowJson);
      if (issues.some((i) => i.severity === "error")) {
        updates.mapStatus = "draft";
        mapDemoted = true;
        console.warn(`[comfyui] Workflow ${id}: replaced JSON invalidated its input map - demoted to draft.`);
      }
    }
  }
  if (body.isDefault !== undefined) updates.isDefault = body.isDefault ? 1 : 0;

  await db.update(schema.workflows).set(updates).where(eq(schema.workflows.id, id));
  if (body.enabled !== undefined) {
    const disabledIds = await getComfyDisabledWorkflowIds();
    if (body.enabled) disabledIds.delete(id);
    else disabledIds.add(id);
    await setComfyDisabledWorkflowIds(Array.from(disabledIds));
  }
  const [row] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, id));
  const disabledIds = await getComfyDisabledWorkflowIds();
  return c.json({ ...row, enabled: !disabledIds.has(id), mapDemoted });
});

// --- Workflow skills (prompting guides researched by the skill agent) ---

/** (Re)build the workflow's skill: researches current prompting guidance for its models. */
app.post("/plugins/comfyui/workflows/:id/skill/build", async (c) => {
  const [wf] = await db.select({ id: schema.workflows.id, workflowJson: schema.workflows.workflowJson })
    .from(schema.workflows).where(eq(schema.workflows.id, c.req.param("id")));
  if (!wf) return c.json({ error: "Not found" }, 404);
  if (!wf.workflowJson) return c.json({ error: "Workflow has no JSON to research" }, 400);
  const started = startSkillBuild(wf.id);
  return c.json({ started, state: getSkillBuildState(wf.id) });
});

app.get("/plugins/comfyui/workflows/:id/skill", async (c) => {
  const [wf] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, c.req.param("id")));
  if (!wf) return c.json({ error: "Not found" }, 404);
  const build = getSkillBuildState(wf.id);
  let sources: Array<{ title: string; url: string }> = [];
  try { sources = wf.skillSources ? JSON.parse(wf.skillSources) : []; } catch { /* keep empty */ }
  return c.json({
    // A "building" row with no live build was interrupted by a restart.
    status: wf.skillStatus === "building" && build?.status !== "building" ? "error" : wf.skillStatus,
    whenToUse: wf.usageNotes ?? "",
    skill: wf.promptGuide ?? "",
    sources,
    error: wf.skillStatus === "building" && build?.status !== "building"
      ? wf.skillError ?? "The research was interrupted (the app restarted). Run it again."
      : wf.skillError,
    updatedAt: wf.skillUpdatedAt,
    log: build?.log ?? [],
  });
});

// --- First-party ComfyUI MCP server ---

app.get("/plugins/comfyui/mcp", async (c) => c.json(await getComfyMcpState()));

app.put("/plugins/comfyui/mcp", async (c) => {
  const body = await c.req.json<{
    enabled?: boolean; command?: string; args?: string[]; env?: Record<string, string>; allowAdminTools?: boolean;
  }>();
  const row = await ensureComfyMcpServer();
  const updates: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (typeof body.enabled === "boolean") updates.enabled = body.enabled;
  if (typeof body.command === "string" && body.command.trim()) updates.command = body.command.trim();
  if (Array.isArray(body.args)) updates.args = JSON.stringify(body.args.filter((a) => typeof a === "string"));
  if (body.env && typeof body.env === "object") updates.env = JSON.stringify(body.env);
  await db.update(schema.mcpServers).set(updates).where(eq(schema.mcpServers.id, row.id));
  if (typeof body.allowAdminTools === "boolean") {
    const value = body.allowAdminTools ? "true" : "false";
    const [existing] = await db.select().from(schema.settings).where(eq(schema.settings.key, "comfyMcpAllowAdminTools"));
    if (existing) await db.update(schema.settings).set({ value }).where(eq(schema.settings.key, "comfyMcpAllowAdminTools"));
    else await db.insert(schema.settings).values({ key: "comfyMcpAllowAdminTools", value });
  }
  const connectionChanged = ["enabled", "command", "args", "env"].some((k) => k in updates);
  // Connecting can take a minute on the first uvx download; report
  // "connecting" now and let the UI poll.
  if (connectionChanged) void mcpClientManager.refreshServer(row.id);
  return c.json(await getComfyMcpState());
});

app.post("/plugins/comfyui/mcp/reconnect", async (c) => {
  const row = await ensureComfyMcpServer();
  void mcpClientManager.refreshServer(row.id);
  return c.json(await getComfyMcpState());
});

// Delete workflow
app.delete("/plugins/comfyui/workflows/:id", async (c) => {
  const id = c.req.param("id");
  await db.delete(schema.workflows).where(eq(schema.workflows.id, id));
  const disabledIds = await getComfyDisabledWorkflowIds();
  if (disabledIds.delete(id)) {
    await setComfyDisabledWorkflowIds(Array.from(disabledIds));
  }
  return c.json({ success: true });
});

export default app;

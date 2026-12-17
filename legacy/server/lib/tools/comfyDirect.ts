/**
 * Workflow skills + direct ComfyUI access (ported from ai-image-chat).
 *
 * load_workflow_skill hands the agent a workflow's researched prompting guide.
 * The comfy_* tools let it work with ComfyUI beyond the registered workflows:
 * inspect what is installed, take a registered workflow's graph, modify it
 * (add a LoRA, swap a checkpoint, add an upscale pass) and run the result as a
 * one-off. The comfy_mcp_* tools reach ComfyUI's own MCP server
 * (lib/mcp/comfyMcp.ts) without flattening its ~40 tools into every request.
 */

import { resolve, basename, extname, sep } from "path";
import { existsSync, mkdirSync, writeFileSync, copyFileSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { eq, and } from "drizzle-orm";
import { db, schema } from "../../db/client";
import type { ToolHandler } from "../types";
import { getDataDir, getUploadsDir } from "../config";
import { newId } from "../nanoid";
import { getFilePath, getMediaInfo } from "../video";
import { resolveWithin } from "../uploadPaths";
import { assetTypeForFileName } from "../assetRegistry";
import {
  getComfyConfig, getComfyDisabledWorkflowIds, getConfirmedMap, normalizeBaseUrl,
  uploadImage, uploadAudio, uploadVideo, queueWorkflow, pollForCompletion, downloadResult, cancelComfyPrompt,
} from "../comfyuiClient";
import { getToolSignal, ToolCancelledError } from "../toolCancellation";
import { renderMapForAgent } from "../workflowInputMap";
import { WORKFLOW_TYPE_LABELS, WORKFLOW_TYPE_AGENT_NOTE, type WorkflowType } from "../workflowTypes";
import { NO_SKILL_FALLBACK } from "../skillAgent";
import { mcpClientManager } from "../mcp/clientManager";
import { getComfyMcpRow, COMFY_MCP_ADMIN_TOOLS, comfyMcpAdminAllowed } from "../mcp/comfyMcp";
import { trackAsset } from "./generation";

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const DEFAULT_COMFY_URL = "http://localhost:8188";

function scratchDir(): string {
  const dir = resolve(getDataDir(), "scratch");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

type WorkflowRow = typeof schema.workflows.$inferSelect;

async function listEnabledWorkflows(): Promise<WorkflowRow[]> {
  const disabled = await getComfyDisabledWorkflowIds();
  const rows: WorkflowRow[] = await db.select().from(schema.workflows);
  return rows.filter((w) => !disabled.has(w.id));
}

async function findEnabledWorkflow(ref: string | undefined) {
  if (!ref) return undefined;
  const needle = ref.toLowerCase();
  return (await listEnabledWorkflows()).find((w) => w.id === ref || w.name.toLowerCase() === needle);
}

/**
 * The ComfyUI server a direct call lands on: the workflow's override URL when
 * the agent names one (its graph only runs where its nodes are installed),
 * otherwise the global setting.
 */
async function resolveBaseUrl(workflowRef?: unknown): Promise<{ baseUrl: string; error?: string }> {
  const config = await getComfyConfig();
  const fallback = normalizeBaseUrl(config.baseUrl || DEFAULT_COMFY_URL);
  const ref = str(workflowRef);
  if (!ref) return { baseUrl: fallback };
  const wf = await findEnabledWorkflow(ref);
  if (!wf) return { baseUrl: fallback, error: `No enabled workflow "${ref}".` };
  return { baseUrl: wf.overrideBaseUrl ? normalizeBaseUrl(wf.overrideBaseUrl) : fallback };
}

// object_info is large (every node class and every model combo) and only
// changes when the user installs something; a short cache keeps search and
// schema lookups from refetching it on every call.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const objectInfoCache = new Map<string, { at: number; info: Record<string, any> }>();
const OBJECT_INFO_TTL_MS = 2 * 60 * 1000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getObjectInfo(baseUrl: string): Promise<Record<string, any>> {
  const hit = objectInfoCache.get(baseUrl);
  if (hit && Date.now() - hit.at < OBJECT_INFO_TTL_MS) return hit.info;
  const res = await fetch(`${baseUrl}/object_info`, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`ComfyUI at ${baseUrl} answered ${res.status} for /object_info`);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const info = await res.json() as Record<string, any>;
  objectInfoCache.set(baseUrl, { at: Date.now(), info });
  return info;
}

/**
 * Resolve a media reference the agent passes to a direct ComfyUI tool: an
 * asset id in this project, a bare uploads filename, an /api/uploads/ URL, or
 * an absolute path under the uploads or scratch directory. Anything else is
 * refused so the agent cannot ship arbitrary files off this machine.
 */
async function resolveProjectMedia(projectId: string, args: Record<string, unknown>): Promise<{ path?: string; error?: string }> {
  const assetId = str(args.asset_id);
  if (assetId) {
    const [asset] = await db.select().from(schema.assets)
      .where(and(eq(schema.assets.id, assetId), eq(schema.assets.projectId, projectId)));
    if (!asset) return { error: `No asset "${assetId}" in this project. Use list_assets.` };
    return { path: asset.filePath.startsWith("/") ? asset.filePath : getFilePath(asset.filePath) };
  }
  const raw = str(args.path);
  if (!raw) return { error: "Pass asset_id or path." };
  if (raw.startsWith("/api/uploads/")) {
    const p = resolveWithin(getUploadsDir(), raw.slice("/api/uploads/".length));
    return p ? { path: p } : { error: "Invalid uploads path." };
  }
  if (!raw.startsWith("/")) {
    const p = resolveWithin(getUploadsDir(), raw);
    return p ? { path: p } : { error: "Invalid uploads path." };
  }
  if (!existsSync(raw)) return { error: `File not found: ${raw}` };
  const real = realpathSync(raw);
  const roots = [getUploadsDir(), scratchDir()].filter(existsSync).map((r) => realpathSync(r));
  if (!roots.some((root) => real === root || real.startsWith(root + sep))) {
    return { error: "Only files in this app's uploads or scratch directory can be sent to ComfyUI." };
  }
  return { path: real };
}

async function comfyMcpTarget(): Promise<{ id?: string; name?: string; error?: string }> {
  const row = await getComfyMcpRow();
  if (!row || !row.enabled) {
    return { error: "The ComfyUI MCP server is turned off. Tell the user they can enable it in Settings > ComfyUI; meanwhile the comfy_* tools work without it." };
  }
  await mcpClientManager.whenSettled(row.id);
  const status = mcpClientManager.getStatus(row.id, row.enabled);
  if (status.status !== "connected") {
    return { error: `The ComfyUI MCP server is ${status.status}${status.error ? `: ${status.error}` : ""}. The comfy_* tools work without it.` };
  }
  return { id: row.id, name: row.name };
}

/** Register a file produced outside a registered workflow as a project asset. */
async function registerOutput(projectId: string, storedName: string, opts: {
  generationTool: string; prompt?: string; executedWorkflow?: Record<string, unknown>; workflowId?: string;
}) {
  const type = assetTypeForFileName(storedName);
  if (!type) return { error: `ComfyUI produced "${storedName}", which is not an image, video or audio file.` };
  let width: number | undefined;
  let height: number | undefined;
  let duration: number | undefined;
  try {
    const info = await getMediaInfo(getFilePath(storedName));
    width = info.width; height = info.height;
    duration = type === "image" ? undefined : info.duration || undefined;
  } catch { /* metadata is best-effort */ }
  const assetId = await trackAsset(projectId, {
    type, filePath: storedName, generationTool: opts.generationTool, prompt: opts.prompt,
    executedWorkflow: opts.executedWorkflow, workflowId: opts.workflowId, width, height, duration,
  });
  return { assetId, type, filePath: storedName, width, height, duration };
}

export const comfyDirectTools: Record<string, ToolHandler> = {
  // --- Workflow skills ---

  load_workflow_skill: async (args) => {
    const wf = await findEnabledWorkflow(str(args.workflow_id));
    if (!wf) return { success: false, result: `No enabled workflow "${args.workflow_id ?? ""}". Use an ID from the workflow list in your context.` };
    const type = wf.workflowType as WorkflowType;
    const map = getConfirmedMap(wf);
    return {
      success: true,
      result: {
        workflow_id: wf.id,
        name: wf.name,
        type: WORKFLOW_TYPE_LABELS[type] ?? type,
        when_to_use: wf.usageNotes || wf.description || "",
        type_rules: WORKFLOW_TYPE_AGENT_NOTE[type] ?? undefined,
        skill: wf.promptGuide?.trim() || NO_SKILL_FALLBACK,
        prompt_postfix: wf.postfix ? `"${wf.postfix}" is appended to every prompt automatically; do not repeat it.` : undefined,
        workflow_inputs: map
          ? renderMapForAgent(map)
          : "This workflow's inputs are not mapped: only the standard generate_* arguments apply (by heuristics).",
      },
    };
  },

  // --- Direct ComfyUI access ---

  comfy_search_nodes: async (args) => {
    const { baseUrl, error } = await resolveBaseUrl(args.workflow_id);
    if (error) return { success: false, result: error };
    const terms = (str(args.query) ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const limit = Math.min(num(args.limit) ?? 30, 80);
    const info = await getObjectInfo(baseUrl);
    const matches = Object.entries(info)
      .filter(([cls, spec]) => {
        const hay = `${cls} ${spec?.display_name ?? ""} ${spec?.category ?? ""} ${spec?.description ?? ""}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      })
      .slice(0, limit)
      .map(([cls, spec]) => ({ class_type: cls, name: spec?.display_name, category: spec?.category }));
    return { success: true, result: { server: baseUrl, total_nodes: Object.keys(info).length, matches } };
  },

  comfy_node_info: async (args) => {
    const { baseUrl, error } = await resolveBaseUrl(args.workflow_id);
    if (error) return { success: false, result: error };
    const cls = str(args.class_type);
    if (!cls) return { success: false, result: "class_type is required." };
    const spec = (await getObjectInfo(baseUrl))[cls];
    if (!spec) return { success: false, result: `"${cls}" is not installed on ${baseUrl}. Use comfy_search_nodes.` };
    // Model combos can list thousands of files; keep the schema readable.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const trim = (group: Record<string, any> | undefined) => Object.fromEntries(Object.entries(group ?? {}).map(([k, v]) => {
      if (Array.isArray(v?.[0]) && v[0].length > 40) return [k, [[...v[0].slice(0, 40), `... ${v[0].length - 40} more (use comfy_list_models)`], v[1]]];
      return [k, v];
    }));
    return {
      success: true,
      result: {
        class_type: cls, name: spec.display_name, category: spec.category, description: spec.description,
        input: { required: trim(spec.input?.required), optional: trim(spec.input?.optional) },
        output: spec.output, output_name: spec.output_name, output_node: spec.output_node,
      },
    };
  },

  comfy_list_models: async (args) => {
    const { baseUrl, error } = await resolveBaseUrl(args.workflow_id);
    if (error) return { success: false, result: error };
    const folder = str(args.folder);
    const filter = (str(args.filter) ?? "").toLowerCase();
    const url = `${baseUrl}/models${folder ? `/${encodeURIComponent(folder)}` : ""}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { success: false, result: `ComfyUI answered ${res.status} for ${url}` };
    let list = await res.json() as string[];
    if (filter) list = list.filter((m) => m.toLowerCase().includes(filter));
    return {
      success: true,
      result: folder
        ? { folder, count: list.length, models: list.slice(0, 300) }
        : { folders: list, hint: "Pass folder (e.g. checkpoints, diffusion_models, loras, vae, text_encoders, upscale_models) to list files." },
    };
  },

  comfy_get_workflow_graph: async (args) => {
    const wf = await findEnabledWorkflow(str(args.workflow_id));
    if (!wf?.workflowJson) return { success: false, result: `No enabled workflow "${args.workflow_id ?? ""}" with a graph.` };
    let graph: unknown;
    try { graph = JSON.parse(wf.workflowJson); } catch { return { success: false, result: "The workflow's stored JSON is not valid." }; }
    return {
      success: true,
      result: {
        workflow_id: wf.id, name: wf.name, type: wf.workflowType,
        output_node_id: wf.outputNodeId ?? undefined,
        prompt_node_id: wf.promptNodeId ?? undefined,
        note: "This is the stored graph with the prompt and media baked in at export. Edit the prompt text and LoadImage/LoadVideo/LoadAudio filenames yourself before comfy_run_graph. Pass this workflow_id to comfy_run_graph so it runs on the same server.",
        graph,
      },
    };
  },

  comfy_upload_media: async (args, projectId) => {
    const { baseUrl, error } = await resolveBaseUrl(args.workflow_id);
    if (error) return { success: false, result: error };
    const media = await resolveProjectMedia(projectId, args);
    if (!media.path) return { success: false, result: media.error };
    if (!existsSync(media.path)) return { success: false, result: `File not found: ${media.path}` };
    const kind = assetTypeForFileName(media.path);
    if (!kind) return { success: false, result: "Only image, video and audio files can be uploaded." };
    const upload = kind === "video" ? uploadVideo : kind === "audio" ? uploadAudio : uploadImage;
    const filename = await upload(baseUrl, media.path);
    const loader = kind === "image" ? "LoadImage" : kind === "video" ? "LoadVideo" : "LoadAudio";
    return { success: true, result: { filename, note: `Use "${filename}" as the file input of a ${loader} node. It exists only on ${baseUrl}.` } };
  },

  comfy_run_graph: async (args, projectId) => {
    const { baseUrl, error } = await resolveBaseUrl(args.workflow_id);
    if (error) return { success: false, result: error };
    let graph = args.workflow as unknown;
    if (typeof graph === "string") {
      try { graph = JSON.parse(graph); } catch { return { success: false, result: "workflow is not valid JSON." }; }
    }
    if (!graph || typeof graph !== "object" || Array.isArray(graph)) {
      return { success: false, result: "workflow must be a ComfyUI API-format graph: { \"<node id>\": { class_type, inputs } }." };
    }
    if ("nodes" in (graph as object) && "links" in (graph as object)) {
      return { success: false, result: "That is the UI (canvas) format. comfy_run_graph needs the API format: { \"<node id>\": { class_type, inputs } }." };
    }
    const signal = getToolSignal();
    let promptId: string | null = null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      promptId = await queueWorkflow(baseUrl, graph as Record<string, any>);
      const output = await pollForCompletion(baseUrl, promptId, str(args.output_node_id), undefined, signal);
      const storedName = await downloadResult(baseUrl, output);
      const wf = await findEnabledWorkflow(str(args.workflow_id));
      const asset = await registerOutput(projectId, storedName, {
        generationTool: "comfy_run_graph",
        prompt: str(args.label),
        executedWorkflow: graph as Record<string, unknown>,
        workflowId: wf?.id,
      });
      if ("error" in asset) return { success: false, result: asset.error };
      return { success: true, result: { ...asset, note: "Added to the asset library. Place it with add_clip if it belongs on the timeline." } };
    } catch (e) {
      if (e instanceof ToolCancelledError || signal?.aborted) {
        if (promptId) void cancelComfyPrompt(baseUrl, promptId);
        return { success: false, result: "Cancelled by the user. Do not retry unless they ask." };
      }
      const { diagnoseConnectionError } = await import("../connectionDiagnostics");
      return { success: false, result: diagnoseConnectionError(e, baseUrl) };
    }
  },

  // --- ComfyUI MCP ---

  comfy_mcp_list_tools: async (args) => {
    const target = await comfyMcpTarget();
    if (!target.id) return { success: false, result: target.error };
    const admin = await comfyMcpAdminAllowed();
    const full = args.full === true;
    const tools = (mcpClientManager.getServerToolSchemas(target.id) ?? [])
      .filter((t) => admin || !COMFY_MCP_ADMIN_TOOLS.has(t.name))
      .map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, full ? 600 : 160) }));
    return { success: true, result: { server: target.name, tools } };
  },

  comfy_mcp_tool_schema: async (args) => {
    const target = await comfyMcpTarget();
    if (!target.id) return { success: false, result: target.error };
    const name = str(args.tool);
    const tool = (mcpClientManager.getServerToolSchemas(target.id) ?? []).find((t) => t.name === name);
    if (!tool) return { success: false, result: `Unknown tool "${name ?? ""}". Call comfy_mcp_list_tools.` };
    return { success: true, result: tool };
  },

  comfy_mcp_call: async (args) => {
    const tool = str(args.tool);
    if (!tool) return { success: false, result: "tool is required." };
    if (COMFY_MCP_ADMIN_TOOLS.has(tool) && !(await comfyMcpAdminAllowed())) {
      return { success: false, result: `"${tool}" changes the ComfyUI installation or spends credits, so it is turned off. Tell the user what you wanted to do; they can do it themselves or allow admin MCP tools in Settings > ComfyUI.` };
    }
    const target = await comfyMcpTarget();
    if (!target.id) return { success: false, result: target.error };
    let toolArgs: Record<string, unknown> = {};
    if (args.arguments && typeof args.arguments === "object") toolArgs = args.arguments as Record<string, unknown>;
    else if (typeof args.arguments === "string") {
      try { toolArgs = JSON.parse(args.arguments); } catch { return { success: false, result: "arguments is not valid JSON." }; }
    }
    return mcpClientManager.callServerTool(target.id, tool, toolArgs, getToolSignal());
  },

  // --- Files (bridge between MCP tools, which speak paths, and assets) ---

  write_scratch_file: async (args) => {
    const name = basename(str(args.name) ?? `file-${newId()}.json`);
    const content = typeof args.content === "string" ? args.content : JSON.stringify(args.content, null, 2);
    const path = resolve(scratchDir(), name);
    writeFileSync(path, content);
    return { success: true, result: { path, bytes: content.length, directory: scratchDir() } };
  },

  import_scratch_file: async (args, projectId) => {
    const raw = str(args.path);
    if (!raw) return { success: false, result: "path is required." };
    if (!existsSync(raw)) return { success: false, result: `File not found: ${raw}` };
    // Only files this app (or an MCP tool writing to its scratch/temp dir)
    // produced: the agent must not be able to pull arbitrary files off disk.
    const real = realpathSync(raw);
    const roots = [realpathSync(scratchDir()), realpathSync(tmpdir())];
    if (!roots.some((root) => real === root || real.startsWith(root + sep))) {
      return { success: false, result: `Only files under ${scratchDir()} or the system temp directory can be imported. Have the tool write its output there.` };
    }
    const ext = extname(real).toLowerCase();
    if (!assetTypeForFileName(real)) return { success: false, result: `Unsupported media type "${ext}".` };
    const storedName = `${newId()}${ext}`;
    copyFileSync(real, resolve(getUploadsDir(), storedName));
    const asset = await registerOutput(projectId, storedName, { generationTool: "comfy_mcp", prompt: str(args.label) });
    if ("error" in asset) return { success: false, result: asset.error };
    return { success: true, result: asset };
  },
};

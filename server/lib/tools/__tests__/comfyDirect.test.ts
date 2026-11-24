import { describe, test, expect, beforeAll } from "bun:test";
import { createTestProject, db, schema, eq } from "../../../__tests__/testHelper";
import { comfyDirectTools } from "../comfyDirect";
import { extractModelIdentity } from "../../skillAgent";
import { getSystemPrompt } from "../../systemPrompt";
import { getToolDefinitions } from "../../llm";
import { getRegisteredToolNames } from "../index";
import { TOOL_BUCKETS } from "../../toolBuckets";
import { ensureComfyMcpServer, getComfyMcpRow } from "../../mcp/comfyMcp";
import { mcpClientManager } from "../../mcp/clientManager";

const GRAPH = JSON.stringify({
  "1": { class_type: "UNETLoader", inputs: { unet_name: "wan2.2_i2v_high_noise_14B_fp8.safetensors" } },
  "2": { class_type: "LoraLoaderModelOnly", inputs: { lora_name: "lightx2v_4step.safetensors", strength_model: 1, model: ["1", 0] } },
  "3": { class_type: "CLIPTextEncode", inputs: { text: "A slow dolly shot across a rain-soaked neon street at night, reflections rippling" } },
  "4": { class_type: "ConditioningZeroOut", inputs: {} },
  "5": { class_type: "KSampler", inputs: { cfg: 1, steps: 4 } },
});

let projectId: string;
let workflowId: string;

beforeAll(async () => {
  projectId = await createTestProject("Comfy direct");
  workflowId = `wf_${Date.now()}`;
  const now = new Date().toISOString();
  await db.insert(schema.workflows).values({
    id: workflowId, pluginId: "comfyui", name: "Wan i2v", workflowType: "i2v",
    workflowJson: GRAPH, usageNotes: "Image to video for cinematic motion.",
    promptGuide: "## How to prompt it\nDescribe camera motion first.", skillStatus: "ready",
    createdAt: now, updatedAt: now,
  });
});

describe("extractModelIdentity", () => {
  test("separates models from LoRAs and reads structural facts", () => {
    const id = extractModelIdentity(GRAPH)!;
    expect(id.models.map((m) => m.file)).toEqual(["wan2.2_i2v_high_noise_14B_fp8.safetensors"]);
    expect(id.loras).toEqual([{ file: "lightx2v_4step.safetensors", strength: 1 }]);
    expect(id.facts.some((f) => f.includes("negative prompts have no effect"))).toBe(true);
    expect(id.facts.some((f) => f.includes("CFG-distilled"))).toBe(true);
    expect(id.bakedPrompts[0].text).toContain("dolly shot");
  });

  test("returns null for invalid JSON", () => {
    expect(extractModelIdentity("{not json")).toBeNull();
  });
});

describe("load_workflow_skill", () => {
  test("returns the stored guide and usage note", async () => {
    const res = await comfyDirectTools.load_workflow_skill({ workflow_id: workflowId }, projectId);
    expect(res.success).toBe(true);
    const r = res.result as Record<string, string>;
    expect(r.skill).toContain("Describe camera motion first");
    expect(r.when_to_use).toBe("Image to video for cinematic motion.");
  });

  test("falls back to a nudge when no skill exists", async () => {
    await db.update(schema.workflows).set({ promptGuide: null }).where(eq(schema.workflows.id, workflowId));
    const res = await comfyDirectTools.load_workflow_skill({ workflow_id: "wan i2v" }, projectId);
    expect((res.result as Record<string, string>).skill).toContain("No skill has been researched");
    await db.update(schema.workflows).set({ promptGuide: "## How to prompt it\nDescribe camera motion first." }).where(eq(schema.workflows.id, workflowId));
  });

  test("rejects an unknown workflow", async () => {
    const res = await comfyDirectTools.load_workflow_skill({ workflow_id: "nope" }, projectId);
    expect(res.success).toBe(false);
  });
});

describe("comfy_get_workflow_graph", () => {
  test("returns the parsed graph", async () => {
    const res = await comfyDirectTools.comfy_get_workflow_graph({ workflow_id: workflowId }, projectId);
    expect(res.success).toBe(true);
    expect((res.result as { graph: Record<string, unknown> }).graph["2"]).toBeDefined();
  });
});

describe("comfy_run_graph validation", () => {
  test("rejects the UI canvas format", async () => {
    const res = await comfyDirectTools.comfy_run_graph({ workflow: { nodes: [], links: [] } }, projectId);
    expect(res.success).toBe(false);
    expect(String(res.result)).toContain("API format");
  });
});

describe("ComfyUI MCP", () => {
  test("the first-party row is created disabled and kept out of flattened tools", async () => {
    await ensureComfyMcpServer();
    const row = await getComfyMcpRow();
    expect(row?.enabled).toBe(false);
    expect(row?.command).toBe("uvx");
    expect(mcpClientManager.getAllToolDefinitions().some((t) => t.function.name.startsWith(`mcp__${row!.name}__`))).toBe(false);
  });

  test("comfy_mcp_call explains how to enable the server while it is off", async () => {
    const res = await comfyDirectTools.comfy_mcp_call({ tool: "search_models" }, projectId);
    expect(res.success).toBe(false);
    expect(String(res.result)).toContain("Settings > ComfyUI");
  });

  test("admin tools are blocked unless allowed", async () => {
    const res = await comfyDirectTools.comfy_mcp_call({ tool: "install_node" }, projectId);
    expect(res.success).toBe(false);
    expect(String(res.result)).toContain("changes the ComfyUI installation");
  });
});

describe("wiring", () => {
  test("every new tool has a handler, a definition and a bucket", () => {
    const registered = new Set(getRegisteredToolNames());
    const defined = new Set(getToolDefinitions().map((t) => t.function.name));
    const bucketed = new Set(TOOL_BUCKETS.flatMap((b) => b.toolNames));
    for (const name of Object.keys(comfyDirectTools)) {
      expect(registered.has(name)).toBe(true);
      expect(defined.has(name)).toBe(true);
      expect(bucketed.has(name)).toBe(true);
    }
  });

  test("system prompt flags workflows with a skill and tells the agent to load it", () => {
    const prompt = getSystemPrompt({
      availableWorkflows: [{ id: "w1", name: "Wan", type: "i2v", isDefault: true, usageNotes: "Cinematic motion.", hasSkill: true }],
    });
    expect(prompt).toContain("has prompting skill");
    expect(prompt).toContain("USE: Cinematic motion.");
    expect(prompt).toContain("load_workflow_skill");
  });

  test("system prompt describes direct ComfyUI access only when enabled", () => {
    expect(getSystemPrompt({})).not.toContain("DIRECT COMFYUI ACCESS");
    const prompt = getSystemPrompt({ comfyDirect: { mcp: { status: "connected", toolCount: 38 } } });
    expect(prompt).toContain("DIRECT COMFYUI ACCESS");
    expect(prompt).toContain("38 tools");
  });
});

/**
 * Tool definitions for workflow skills and direct ComfyUI access. Handlers
 * live in comfyDirect.ts; kept import-free so llm.ts can spread them into
 * getToolDefinitions without pulling in the handler module.
 */

const fn = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({
  type: "function" as const,
  function: { name, description, parameters: { type: "object", properties, ...(required.length ? { required } : {}) } },
});

const WORKFLOW_SERVER = {
  type: "string",
  description: "Optional registered workflow ID. The call goes to the ComfyUI server that workflow runs on (its override URL); omit for the global ComfyUI server.",
};

export const WORKFLOW_SKILL_TOOL_DEFINITIONS = [
  fn("load_workflow_skill",
    "Load a registered workflow's SKILL: how its model must be prompted (researched from current guidance for that exact model), its type rules, and the extra inputs it accepts via workflow_inputs. Call this before the first time you write a prompt for a workflow in a conversation, then write the prompt the way the skill says.",
    { workflow_id: { type: "string", description: "Workflow ID (or exact name) from the workflow list in your context." } },
    ["workflow_id"]),
];

export const COMFY_DIRECT_TOOL_DEFINITIONS = [
  fn("comfy_search_nodes", "Search the node classes installed on the ComfyUI server.",
    { query: { type: "string", description: "Words that must all appear in the class, name, category or description (e.g. \"lora loader\")." }, limit: { type: "number" }, workflow_id: WORKFLOW_SERVER },
    ["query"]),
  fn("comfy_node_info", "Full input/output schema of one node class on the ComfyUI server (types, defaults, ranges, enum options).",
    { class_type: { type: "string" }, workflow_id: WORKFLOW_SERVER },
    ["class_type"]),
  fn("comfy_list_models", "List the ComfyUI server's model folders, or the files in one folder (e.g. the installed LoRAs).",
    {
      folder: { type: "string", description: "e.g. checkpoints, diffusion_models, loras, vae, text_encoders, upscale_models. Omit to list folders." },
      filter: { type: "string", description: "Substring to match file names." },
      workflow_id: WORKFLOW_SERVER,
    }),
  fn("comfy_get_workflow_graph", "Get a registered workflow's full API-format graph, as the starting point for a modified one-off run with comfy_run_graph (e.g. adding a LoRA, swapping a model, adding an upscale pass). Does not change the registered workflow.",
    { workflow_id: { type: "string" } }, ["workflow_id"]),
  fn("comfy_upload_media", "Upload a project image, video or audio file to the ComfyUI server's input folder so a custom graph's LoadImage/LoadVideo/LoadAudio node can read it. Returns the filename to put in the graph.",
    {
      asset_id: { type: "string", description: "Asset ID from the asset library." },
      path: { type: "string", description: "Instead of asset_id: a bare uploads filename, an /api/uploads/ URL, or a scratch-file path." },
      workflow_id: WORKFLOW_SERVER,
    }),
  fn("comfy_run_graph",
    "Queue an arbitrary API-format ComfyUI graph, wait for it, and add its output to the asset library. For things no registered workflow does as-is: a workflow with an extra LoRA, upscaling, depth maps, background removal, a one-off node chain. Every class_type and model file must exist on the server: verify with comfy_node_info / comfy_list_models first.",
    {
      workflow: { type: "object", description: "API-format graph: { \"<node id>\": { \"class_type\": \"...\", \"inputs\": { ... } } }. Links are [\"<node id>\", <output index>]." },
      output_node_id: { type: "string", description: "Node id whose output to collect, when the graph has several output nodes." },
      label: { type: "string", description: "Short description of what this produced (stored as the asset's prompt)." },
      workflow_id: { type: "string", description: "The registered workflow this graph was derived from, if any. Runs on that workflow's server and records it on the asset." },
    }, ["workflow"]),
  fn("comfy_mcp_list_tools", "List the tools of ComfyUI's own MCP server (templates, model and node search, workflow validation, job control). Pass full: true for longer descriptions.",
    { full: { type: "boolean" } }),
  fn("comfy_mcp_tool_schema", "Get one ComfyUI MCP tool's full input schema before calling it.",
    { tool: { type: "string" } }, ["tool"]),
  fn("comfy_mcp_call", "Call a tool on ComfyUI's MCP server.",
    { tool: { type: "string" }, arguments: { type: "object" } }, ["tool"]),
  fn("write_scratch_file", "Write a file (e.g. a workflow JSON) to this app's scratch directory and get its absolute path, for ComfyUI MCP tools that take a file path.",
    { name: { type: "string" }, content: { type: "string" } }, ["name", "content"]),
  fn("import_scratch_file", "Add a media file a ComfyUI MCP tool wrote (under the scratch or system temp directory) to the project's asset library.",
    { path: { type: "string" }, label: { type: "string", description: "What this is / the prompt that made it." } }, ["path"]),
];

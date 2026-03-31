import { resolve } from "path";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { getUploadsDir } from "./config";
import { newId } from "./nanoid";
import { db, schema } from "../db/client";
import { eq, and } from "drizzle-orm";

// --- Node type detection sets ---

const PROMPT_NODE_TYPES = new Set([
  "CLIPTextEncode", "CLIPTextEncodeSDXL", "CLIPTextEncodeSD3",
  "CLIPTextEncodeFlux", "BNK_CLIPTextEncodeAdvanced",
]);

const OUTPUT_NODE_TYPES_IMAGE = new Set([
  "SaveImage", "PreviewImage", "Image Save",
]);

const OUTPUT_NODE_TYPES_VIDEO = new Set([
  "SaveAnimatedWEBP", "SaveAnimatedPNG", "VHS_VideoCombine", "SaveVideo",
]);

const IMAGE_INPUT_NODE_TYPES = new Set([
  "LoadImage", "LoadImageMask", "ImageReceiver", "LoadImageFromUrl",
]);

const SAMPLER_NODE_TYPES = new Set([
  "KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced",
]);

const LATENT_IMAGE_NODE_TYPES = new Set([
  "EmptyLatentImage", "EmptySD3LatentImage", "EmptySDXLLatentImage",
]);

const FRAME_COUNT_KEYS = new Set([
  "num_frames", "frames", "frame_count", "video_frames", "length",
  "num_video_frames", "frames_number",
]);

const VIDEO_LATENT_NODE_TYPES = new Set([
  "EmptyLTXVLatentVideo", "EmptyMochiLatentVideo", "EmptyHunyuanLatentVideo",
  "EmptyCosmosLatentVideo", "EmptyWanLatentVideo",
]);

const AUDIO_PROMPT_NODE_TYPES = new Set([
  "TextEncodeAceStepAudio1.5", "TextEncodeAceStepAudio",
]);

const AUDIO_LATENT_NODE_TYPES = new Set([
  "EmptyAceStep1.5LatentAudio", "EmptyAceStepLatentAudio",
]);

const OUTPUT_NODE_TYPES_AUDIO = new Set([
  "SaveAudioMP3", "SaveAudio", "SaveAudioWAV", "PreviewAudio",
]);

const AUDIO_DURATION_KEYS = new Set([
  "seconds", "duration",
]);

// --- Config helpers ---

export async function getComfyConfig(): Promise<Record<string, string>> {
  const rows = await db.select().from(schema.pluginConfigs)
    .where(eq(schema.pluginConfigs.pluginId, "comfyui"));
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  return map;
}

export async function setComfyConfig(key: string, value: string) {
  const now = new Date().toISOString();
  const existing = await db.select().from(schema.pluginConfigs)
    .where(and(eq(schema.pluginConfigs.pluginId, "comfyui"), eq(schema.pluginConfigs.key, key)));
  if (existing.length > 0) {
    await db.update(schema.pluginConfigs).set({ value, updatedAt: now })
      .where(eq(schema.pluginConfigs.id, existing[0].id));
  } else {
    await db.insert(schema.pluginConfigs).values({
      id: newId(), pluginId: "comfyui", key, value, updatedAt: now,
    });
  }
}

// --- Workflow analysis ---

export interface WorkflowAnalysis {
  promptNodeId: string | null;
  outputNodeId: string | null;
  imageInputNodeId: string | null;
  suggestedType: "t2v" | "i2v" | "t2i" | "i2i" | "t2m";
  width: number | null;
  height: number | null;
  cfg: number | null;
  frames: number | null;
  details: string[];
}

export function analyzeWorkflow(workflowJson: string): WorkflowAnalysis {
  const details: string[] = [];
  let promptNodeId: string | null = null;
  let outputNodeId: string | null = null;
  let imageInputNodeId: string | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let cfg: number | null = null;
  let frames: number | null = null;
  let hasVideoOutput = false;
  let hasImageInput = false;
  let hasAudioOutput = false;
  let hasAudioPromptNode = false;

  let workflow: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;
  try { workflow = JSON.parse(workflowJson); } catch {
    return { promptNodeId, outputNodeId, imageInputNodeId, suggestedType: "t2i", width, height, cfg, frames, details: ["Invalid JSON"] };
  }

  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node.class_type) continue;

    // Audio prompt nodes (e.g. TextEncodeAceStepAudio1.5 with tags + lyrics)
    if (AUDIO_PROMPT_NODE_TYPES.has(node.class_type) && !promptNodeId) {
      promptNodeId = nodeId;
      hasAudioPromptNode = true;
      details.push(`Audio prompt: ${node.class_type} (node ${nodeId})`);
    }

    // Standard prompt nodes (only if no audio prompt found)
    if (PROMPT_NODE_TYPES.has(node.class_type) && !promptNodeId) {
      promptNodeId = nodeId;
      details.push(`Prompt: ${node.class_type} (node ${nodeId})`);
    }

    // Audio output nodes
    if (OUTPUT_NODE_TYPES_AUDIO.has(node.class_type)) {
      if (!outputNodeId) outputNodeId = nodeId;
      hasAudioOutput = true;
      details.push(`Audio output: ${node.class_type} (node ${nodeId})`);
    }

    // Image/video output nodes
    if (OUTPUT_NODE_TYPES_IMAGE.has(node.class_type) || OUTPUT_NODE_TYPES_VIDEO.has(node.class_type)) {
      if (!outputNodeId) outputNodeId = nodeId;
      if (OUTPUT_NODE_TYPES_VIDEO.has(node.class_type)) hasVideoOutput = true;
      details.push(`Output: ${node.class_type} (node ${nodeId})`);
    }

    // Image input nodes
    if (IMAGE_INPUT_NODE_TYPES.has(node.class_type)) {
      if (!imageInputNodeId) imageInputNodeId = nodeId;
      hasImageInput = true;
      details.push(`Image input: ${node.class_type} (node ${nodeId})`);
    }

    // Sampler → CFG
    if (SAMPLER_NODE_TYPES.has(node.class_type) && node.inputs && typeof node.inputs.cfg === "number") {
      cfg = node.inputs.cfg as number;
    }

    // Latent image → resolution
    if (LATENT_IMAGE_NODE_TYPES.has(node.class_type) && node.inputs) {
      if (typeof node.inputs.width === "number") width = node.inputs.width as number;
      if (typeof node.inputs.height === "number") height = node.inputs.height as number;
    }
  }

  // Detect frames
  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node.inputs) continue;
    for (const key of Object.keys(node.inputs)) {
      const baseName = key.includes(".") ? key.split(".").pop()! : key;
      if (FRAME_COUNT_KEYS.has(baseName) && typeof node.inputs[key] === "number" && (node.inputs[key] as number) > 1) {
        frames = node.inputs[key] as number;
        break;
      }
    }
    if (frames) break;
  }

  // Also check resolution on non-latent nodes (for video workflows)
  if (!width || !height) {
    for (const [, node] of Object.entries(workflow)) {
      if (!node.inputs) continue;
      if (typeof node.inputs.width === "number" && typeof node.inputs.height === "number") {
        width = node.inputs.width as number;
        height = node.inputs.height as number;
        break;
      }
    }
  }

  const suggestedType = (hasAudioOutput || hasAudioPromptNode)
    ? "t2m"
    : hasVideoOutput
      ? (hasImageInput ? "i2v" : "t2v")
      : (hasImageInput ? "i2i" : "t2i");

  return { promptNodeId, outputNodeId, imageInputNodeId, suggestedType, width, height, cfg, frames, details };
}

// --- Workflow preparation ---

export interface GenerationParams {
  prompt: string;
  width?: number;
  height?: number;
  frames?: number;
  sourceImagePath?: string;
  cfg?: number;
  steps?: number;
  seed?: number;
  // Audio/music-specific
  tags?: string;
  lyrics?: string;
  duration?: number;
}

export async function prepareWorkflow(
  workflowJson: string,
  params: GenerationParams,
  workflowRow: { promptNodeId?: string | null; outputNodeId?: string | null; imageInputNodeId?: string | null; postfix?: string | null; defaultCfg?: number | null },
  baseUrl: string,
): Promise<Record<string, any>> {
  const wf = JSON.parse(workflowJson);
  const promptNodeId = workflowRow.promptNodeId;

  // Inject prompt
  if (promptNodeId && wf[promptNodeId]?.inputs) {
    const sanitized = params.prompt
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      .replace(/[\u2013\u2014]/g, "-");
    const postfix = workflowRow.postfix || "";
    const fullPrompt = postfix ? `${sanitized}, ${postfix}` : sanitized;
    const nodeInputs = wf[promptNodeId].inputs;
    const isAudioPrompt = wf[promptNodeId].class_type && AUDIO_PROMPT_NODE_TYPES.has(wf[promptNodeId].class_type!);

    if (isAudioPrompt) {
      // Audio prompt nodes have separate tags (style) and lyrics fields
      if ("tags" in nodeInputs) {
        nodeInputs.tags = params.tags || fullPrompt;
      }
      if ("lyrics" in nodeInputs) {
        nodeInputs.lyrics = params.lyrics ?? (nodeInputs.lyrics as string) ?? "";
      }
      // Duration on the prompt node itself
      if ("duration" in nodeInputs && params.duration) {
        nodeInputs.duration = params.duration;
      }
    } else if ("text" in nodeInputs) {
      nodeInputs.text = fullPrompt;
    } else {
      for (const key of Object.keys(nodeInputs)) {
        if (typeof nodeInputs[key] === "string") {
          nodeInputs[key] = fullPrompt;
          break;
        }
      }
    }
  }

  // Override audio duration on latent audio nodes
  if (params.duration && params.duration > 0) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.class_type || !node.inputs) continue;
      if (AUDIO_LATENT_NODE_TYPES.has(node.class_type)) {
        for (const key of Object.keys(node.inputs)) {
          if (AUDIO_DURATION_KEYS.has(key) && typeof node.inputs[key] === "number") {
            node.inputs[key] = params.duration;
          }
        }
      }
    }
  }

  // Override resolution
  if (params.width || params.height) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.inputs) continue;
      if (typeof node.inputs.width === "number" && typeof node.inputs.height === "number") {
        if (params.width) node.inputs.width = params.width;
        if (params.height) node.inputs.height = params.height;
      }
    }
  }

  // Override frames
  if (params.frames && params.frames > 0) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.inputs) continue;
      for (const key of Object.keys(node.inputs)) {
        const baseName = key.includes(".") ? key.split(".").pop()! : key;
        if (FRAME_COUNT_KEYS.has(baseName) && typeof node.inputs[key] === "number") {
          node.inputs[key] = params.frames;
        }
      }
    }
    // Also check primitive node references
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.class_type || !VIDEO_LATENT_NODE_TYPES.has(node.class_type) || !node.inputs) continue;
      for (const [key, val] of Object.entries(node.inputs)) {
        const baseName = key.includes(".") ? key.split(".").pop()! : key;
        if (!FRAME_COUNT_KEYS.has(baseName)) continue;
        if (Array.isArray(val) && typeof val[0] === "string") {
          const refNode = wf[val[0]];
          if (refNode?.inputs && typeof refNode.inputs.value === "number") {
            refNode.inputs.value = params.frames;
          }
        }
      }
    }
  }

  // Override CFG
  const cfgVal = params.cfg ?? workflowRow.defaultCfg ?? null;
  if (cfgVal !== null) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (node.class_type && SAMPLER_NODE_TYPES.has(node.class_type) && node.inputs && "cfg" in node.inputs) {
        node.inputs.cfg = cfgVal;
      }
    }
  }

  // Override steps
  if (params.steps && params.steps > 0) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (node.class_type && SAMPLER_NODE_TYPES.has(node.class_type) && node.inputs && "steps" in node.inputs) {
        node.inputs.steps = params.steps;
      }
    }
  }

  // Upload source image for i2v/i2i
  if (params.sourceImagePath && workflowRow.imageInputNodeId) {
    const comfyFilename = await uploadImage(baseUrl, params.sourceImagePath);
    const imageNode = wf[workflowRow.imageInputNodeId];
    if (imageNode?.inputs) {
      imageNode.inputs.image = comfyFilename;
      console.log(`[comfyui] Injected source image "${comfyFilename}" into node ${workflowRow.imageInputNodeId}`);
    }
  }

  // Randomize seeds
  for (const [, node] of Object.entries(wf) as [string, any][]) {
    if (!node.class_type || !node.inputs) continue;
    if (SAMPLER_NODE_TYPES.has(node.class_type) || node.class_type === "RandomNoise") {
      for (const key of ["seed", "noise_seed"]) {
        if (key in node.inputs) {
          node.inputs[key] = params.seed ?? Math.floor(Math.random() * 2 ** 32);
        }
      }
    }
  }

  return wf;
}

// --- ComfyUI API functions ---

export async function uploadImage(baseUrl: string, imagePath: string): Promise<string> {
  const fileBuffer = readFileSync(imagePath);
  const filename = imagePath.split("/").pop() || "input.png";
  const blob = new Blob([fileBuffer], { type: "image/png" });
  const formData = new FormData();
  formData.append("image", blob, filename);

  const res = await fetch(`${baseUrl}/upload/image`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`ComfyUI image upload failed: ${await res.text()}`);
  const result = await res.json();
  return result.name;
}

export async function queueWorkflow(baseUrl: string, workflow: Record<string, any>): Promise<string> {
  const clientId = `videditor-${newId().slice(0, 8)}`;
  const res = await fetch(`${baseUrl}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`ComfyUI queue failed: ${errText}`);
  }

  const result = await res.json();
  return result.prompt_id;
}

export async function pollForCompletion(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  timeout: number = 300000,
): Promise<{ filename: string; subfolder: string; type: string }> {
  const startTime = Date.now();
  let pollCount = 0;

  while (Date.now() - startTime < timeout) {
    await new Promise((r) => setTimeout(r, 2000));
    pollCount++;

    if (pollCount % 5 === 1) {
      console.log(`[comfyui] Poll #${pollCount} for ${promptId} (${Math.round((Date.now() - startTime) / 1000)}s)`);
    }

    let historyRes: Response;
    try {
      historyRes = await fetch(`${baseUrl}/history/${promptId}`, { signal: AbortSignal.timeout(10000) });
    } catch { continue; }
    if (!historyRes.ok) continue;

    const history = await historyRes.json();
    const entry = history[promptId];
    if (!entry) continue;

    if (entry.status?.status_str === "error") {
      throw new Error(`ComfyUI generation failed: ${JSON.stringify(entry.status)}`);
    }

    const outputs = entry.outputs;
    if (!outputs) continue;

    // Find output with images or audio
    let outputData: any = null;
    let outputKey: "images" | "audio" = "images";
    if (outputNodeId && outputs[outputNodeId]) {
      if (outputs[outputNodeId]?.images?.length > 0) {
        outputData = outputs[outputNodeId];
        outputKey = "images";
      } else if (outputs[outputNodeId]?.audio?.length > 0) {
        outputData = outputs[outputNodeId];
        outputKey = "audio";
      }
    }
    if (!outputData) {
      for (const nodeId of Object.keys(outputs)) {
        if (outputs[nodeId]?.images?.length > 0) {
          outputData = outputs[nodeId];
          outputKey = "images";
          break;
        }
        if (outputs[nodeId]?.audio?.length > 0) {
          outputData = outputs[nodeId];
          outputKey = "audio";
          break;
        }
      }
    }

    if (!outputData?.[outputKey]?.length) continue;

    const result = outputData[outputKey][0];
    console.log(`[comfyui] Generation complete after ${Math.round((Date.now() - startTime) / 1000)}s: ${result.filename}`);
    return result;
  }

  throw new Error("ComfyUI generation timed out");
}

export async function downloadResult(
  baseUrl: string,
  imageData: { filename: string; subfolder: string; type: string },
): Promise<string> {
  const viewUrl = `${baseUrl}/view?filename=${encodeURIComponent(imageData.filename)}&subfolder=${encodeURIComponent(imageData.subfolder || "")}&type=${encodeURIComponent(imageData.type || "output")}`;

  const res = await fetch(viewUrl, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error("Failed to download from ComfyUI");

  const buffer = await res.arrayBuffer();
  const ext = imageData.filename.split(".").pop() || "png";
  const filename = `${newId()}.${ext}`;
  const filePath = resolve(getUploadsDir(), filename);

  writeFileSync(filePath, Buffer.from(buffer));
  console.log(`[comfyui] Saved: ${filename} (${buffer.byteLength} bytes)`);

  return filename; // relative to uploads dir
}

// --- Full pipeline ---

export async function executeWorkflow(
  baseUrl: string,
  workflowJson: string,
  params: GenerationParams,
  workflowRow: { promptNodeId?: string | null; outputNodeId?: string | null; imageInputNodeId?: string | null; postfix?: string | null; defaultCfg?: number | null },
): Promise<{ success: boolean; filePath?: string; error?: string }> {
  try {
    const prepared = await prepareWorkflow(workflowJson, params, workflowRow, baseUrl);
    const promptId = await queueWorkflow(baseUrl, prepared);
    console.log(`[comfyui] Queued workflow, prompt_id: ${promptId}`);

    const outputData = await pollForCompletion(baseUrl, promptId, workflowRow.outputNodeId || undefined);
    const filename = await downloadResult(baseUrl, outputData);

    return { success: true, filePath: filename };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

// --- Workflow resolution ---

export async function resolveWorkflow(
  pluginId: string,
  type: "t2v" | "i2v" | "t2i" | "i2i" | "t2m",
  workflowId?: string,
): Promise<typeof schema.workflows.$inferSelect | null> {
  if (workflowId) {
    const [row] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, workflowId));
    return row || null;
  }

  // Find default for this type
  const defaults = await db.select().from(schema.workflows)
    .where(and(eq(schema.workflows.pluginId, pluginId), eq(schema.workflows.workflowType, type)));

  const defaultRow = defaults.find((r) => r.isDefault === 1) || defaults[0];
  return defaultRow || null;
}

export async function testConnection(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

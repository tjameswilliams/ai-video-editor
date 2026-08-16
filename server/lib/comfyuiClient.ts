import { resolve } from "path";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { getUploadsDir } from "./config";
import { newId } from "./nanoid";
import { getToolSignal, ToolCancelledError } from "./toolCancellation";
import { db, schema } from "../db/client";
import { eq, and } from "drizzle-orm";
import {
  parseInputMap, isUsableMap, resolveFieldValues, applyInputMap, validateInputMap, resolveFps,
  type WorkflowInputMap, type FieldRole,
} from "./workflowInputMap";
import type { WorkflowType } from "./workflowTypes";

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

const CFG_NODE_TYPES = new Set([
  ...SAMPLER_NODE_TYPES,
  "CFGGuider", "DualCFGGuider",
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

const TTS_NODE_TYPES = new Set([
  "VibeVoiceSingleSpeakerNode", "VibeVoiceMultiSpeakerNode",
  "FishS2VoiceCloneTTS", "FishS2TTS",
]);

// String-primitive node types a workflow author may expose as the editable
// prompt entry. Some authors wire their CLIPTextEncode `text` input to one of
// these and rename the node "Prompt" so the user can edit it in one place;
// when the prompt is *not* wired through, only the title gives away intent.
const USER_PROMPT_PRIMITIVE_TYPES = new Set([
  "PrimitiveStringMultiline", "PrimitiveString",
  "StringConstantMultiline", "String", "StringFunction",
]);

// Match titles the workflow author uses to mark the editable user prompt.
// Accepts "Prompt", "User Prompt", "Positive Prompt", "Main Prompt" - but
// not "Negative Prompt", which we never want to overwrite.
const USER_PROMPT_TITLE_RE = /^\s*(?:user|positive|main)?\s*prompt\s*$/i;

// Input names that carry the prompt as a literal string ON the generating node
// itself, instead of routing it through a separate text-encode node. The newer
// all-in-one video nodes work this way (MiniMaxH3ImageToVideo, WAN/LTX combined
// nodes), so such a graph can contain no CLIPTextEncode at all and still take a
// prompt. Ordered by preference - never include a `negative_*` key here.
const INLINE_PROMPT_INPUT_KEYS = ["prompt", "positive_prompt", "text_prompt"];

// Titles workflow authors give to the duration / frame-rate primitives that
// feed a ComfyMathExpression producing the latent frame count. Compared
// case-insensitively after trimming.
const DURATION_TITLES = new Set([
  "duration", "length", "seconds", "video duration", "clip duration",
]);
const FRAME_RATE_TITLES = new Set([
  "frame rate", "framerate", "fps", "frames per second",
]);

/**
 * Parse a ComfyMathExpression of the form `a*b`, `a*b+N`, or `a*b-N` and
 * return the additive offset (so `frames = duration * fps + offset`). Returns
 * null for any expression we don't recognize - the caller falls back to
 * leaving frames unchanged rather than guessing.
 */
function parseFrameMathExpression(expr: string): { offset: number } | null {
  const stripped = expr.replace(/\s+/g, "");
  const m = stripped.match(/^a\*b([+-]\d+)?$/);
  if (!m) return null;
  return { offset: m[1] ? parseInt(m[1], 10) : 0 };
}

/**
 * Given a ComfyMathExpression node id, find which referenced primitive carries
 * the duration value and which carries the frame rate, identified by their
 * `_meta.title` (the convention workflow authors use to label these knobs).
 * Returns the current values plus the duration node id so callers can either
 * read the resolved frame count or write a new one back.
 */
function resolveMathChain(
  wf: Record<string, any>,
  mathNodeId: string,
): {
  durationNodeId: string | null;
  durationValue: number | null;
  durationKind: "float" | "int";
  fps: number | null;
  offset: number;
} | null {
  const math = wf[mathNodeId];
  if (!math?.inputs || typeof math.inputs.expression !== "string") return null;
  const parsed = parseFrameMathExpression(math.inputs.expression);
  if (!parsed) return null;

  let durationNodeId: string | null = null;
  let durationValue: number | null = null;
  let durationKind: "float" | "int" = "float";
  let fps: number | null = null;

  for (const [, val] of Object.entries(math.inputs)) {
    if (!Array.isArray(val) || typeof val[0] !== "string") continue;
    const ref = wf[val[0]];
    const title = String(ref?._meta?.title || "").toLowerCase().trim();
    if (!title) continue;
    if (DURATION_TITLES.has(title)) {
      durationNodeId = val[0];
      durationKind = ref.class_type === "PrimitiveInt" ? "int" : "float";
      if (typeof ref.inputs?.value === "number") durationValue = ref.inputs.value;
    } else if (FRAME_RATE_TITLES.has(title)) {
      if (typeof ref.inputs?.value === "number") fps = ref.inputs.value;
    }
  }

  if (!durationNodeId || fps === null) return null;
  return { durationNodeId, durationValue, durationKind, fps, offset: parsed.offset };
}

const VOICE_INPUT_NODE_TYPES = new Set([
  "LoadAudio",
]);

const AUDIO_INPUT_NODE_TYPES = new Set([
  "VHS_LoadAudioUpload", "VHS_LoadAudio", "LoadAudio",
]);

const DISABLED_WORKFLOWS_KEY = "disabledWorkflowIds";

// --- Config helpers ---

/**
 * Trim a user-entered ComfyUI base URL down to a bare origin. A trailing slash
 * is the failure this exists for: `${baseUrl}/prompt` then builds `//prompt`,
 * which aiohttp answers with a bare "405: Method Not Allowed" - no hint that
 * the URL is at fault. Also tolerates a pasted endpoint path (".../prompt").
 */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+(?:api\/)?prompt\/*$/i, "").replace(/\/+$/, "");
}

export async function getComfyConfig(): Promise<Record<string, string>> {
  const rows = await db.select().from(schema.pluginConfigs)
    .where(eq(schema.pluginConfigs.pluginId, "comfyui"));
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  if (map.baseUrl) map.baseUrl = normalizeBaseUrl(map.baseUrl);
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

export function parseWorkflowIdList(value?: string | null): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export async function getComfyDisabledWorkflowIds(): Promise<Set<string>> {
  const config = await getComfyConfig();
  return new Set(parseWorkflowIdList(config[DISABLED_WORKFLOWS_KEY]));
}

export async function setComfyDisabledWorkflowIds(workflowIds: string[]) {
  const uniqueIds = Array.from(new Set(workflowIds.filter(Boolean))).sort();
  await setComfyConfig(DISABLED_WORKFLOWS_KEY, JSON.stringify(uniqueIds));
}

// --- Workflow analysis ---

export interface WorkflowAnalysis {
  promptNodeId: string | null;
  outputNodeId: string | null;
  imageInputNodeId: string | null;
  audioInputNodeId: string | null;
  voiceInputNodeId: string | null;
  suggestedType: WorkflowType;
  endImageInputNodeId: string | null;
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
  let endImageInputNodeId: string | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let cfg: number | null = null;
  let frames: number | null = null;
  let audioInputNodeId: string | null = null;
  let voiceInputNodeId: string | null = null;
  let hasVideoOutput = false;
  let hasImageInput = false;
  let hasAudioInput = false;
  let hasAudioOutput = false;
  let hasAudioPromptNode = false;
  let hasTTSNode = false;
  // True when the graph DECODES audio and muxes it into the video - i.e. the
  // model emits its own soundtrack (MiniMax H3 and friends). Distinct from
  // hasAudioInput, which means the user supplies a track to animate to.
  let hasEmbeddedAudioOutput = false;
  // Track every image-input node we encounter so FFLF workflows (which carry
  // two LoadImage nodes - one for the first frame, one for the last) can be
  // classified by node count rather than by node-title heuristics.
  const imageInputNodeIds: string[] = [];

  let workflow: Record<string, {
    class_type?: string;
    inputs?: Record<string, unknown>;
    _meta?: { title?: string };
  }>;
  try { workflow = JSON.parse(workflowJson); } catch {
    return { promptNodeId, outputNodeId, imageInputNodeId, endImageInputNodeId, audioInputNodeId, voiceInputNodeId, suggestedType: "t2i", width, height, cfg, frames, details: ["Invalid JSON"] };
  }

  // Highest-priority prompt signal: a string-primitive node whose title the
  // author set to "Prompt" (or "User Prompt", "Positive Prompt", etc.). When
  // present, these are the workflow's intended user-facing prompt slot - the
  // CLIPTextEncode `text` inputs are usually hardcoded scaffolding the author
  // doesn't expect callers to edit, so we want to inject the user's prompt
  // here even when the primitive isn't wired into a CLIP encoder in the JSON
  // (orphaned-but-titled primitives are a common ComfyUI authoring pattern).
  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node.class_type || !USER_PROMPT_PRIMITIVE_TYPES.has(node.class_type)) continue;
    const title = node._meta?.title;
    if (typeof title !== "string" || !USER_PROMPT_TITLE_RE.test(title)) continue;
    promptNodeId = nodeId;
    details.push(`Prompt (user-titled primitive "${title}"): ${node.class_type} (node ${nodeId})`);
    break;
  }

  // Collect CFG values across all sampler/guider nodes so we can detect
  // multi-stage pipelines (base + refiner, etc.) and avoid auto-populating
  // a single defaultCfg that would later clobber per-stage values.
  const cfgValues: number[] = [];

  // First pass: trace connections to identify which prompt nodes feed into "positive" vs "negative" inputs.
  // This prevents picking the negative prompt node when multiple CLIPTextEncode nodes exist.
  const positivePromptNodeIds = new Set<string>();
  const negativePromptNodeIds = new Set<string>();
  for (const [, node] of Object.entries(workflow)) {
    if (!node.inputs) continue;
    for (const [inputName, inputVal] of Object.entries(node.inputs)) {
      if (!Array.isArray(inputVal) || typeof inputVal[0] !== "string") continue;
      const refNodeId = inputVal[0];
      const refNode = workflow[refNodeId];
      if (!refNode?.class_type || !PROMPT_NODE_TYPES.has(refNode.class_type)) continue;
      if (inputName === "positive") positivePromptNodeIds.add(refNodeId);
      if (inputName === "negative") negativePromptNodeIds.add(refNodeId);
    }
  }

  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!node.class_type) continue;

    // Audio decoded inside the graph and muxed into the video output.
    if (node.class_type === "VAEDecodeAudio") hasEmbeddedAudioOutput = true;
    if (node.class_type === "CreateVideo" && Array.isArray(node.inputs?.audio)) {
      hasEmbeddedAudioOutput = true;
    }

    // Audio prompt nodes (e.g. TextEncodeAceStepAudio1.5 with tags + lyrics)
    if (AUDIO_PROMPT_NODE_TYPES.has(node.class_type) && !promptNodeId) {
      promptNodeId = nodeId;
      hasAudioPromptNode = true;
      details.push(`Audio prompt: ${node.class_type} (node ${nodeId})`);
    }

    // Standard prompt nodes - prefer nodes connected to a "positive" input,
    // skip nodes connected only to a "negative" input
    if (PROMPT_NODE_TYPES.has(node.class_type) && !promptNodeId) {
      if (!negativePromptNodeIds.has(nodeId) || positivePromptNodeIds.has(nodeId)) {
        promptNodeId = nodeId;
        details.push(`Prompt: ${node.class_type} (node ${nodeId})`);
      }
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

    // TTS nodes (VibeVoice, Fish S2, etc.) - these have a text field, not a CLIP
    // prompt. Mark the workflow as TTS whenever such a node is present, even if
    // the prompt slot was already resolved via a titled "Prompt" primitive
    // (a common authoring pattern where the text is wired in from a separate
    // node). Only claim the node itself as the prompt slot when none was found.
    if (TTS_NODE_TYPES.has(node.class_type)) {
      hasTTSNode = true;
      if (!promptNodeId) {
        promptNodeId = nodeId;
        details.push(`TTS: ${node.class_type} (node ${nodeId})`);
      }
    }

    // Voice input nodes (LoadAudio used as voice clone source)
    if (VOICE_INPUT_NODE_TYPES.has(node.class_type) && !voiceInputNodeId) {
      // Check if this LoadAudio is referenced as a voice_to_clone input
      voiceInputNodeId = nodeId;
      details.push(`Voice input: ${node.class_type} (node ${nodeId})`);
    }

    // Audio input nodes (VHS_LoadAudioUpload etc. for IA2V workflows)
    if (AUDIO_INPUT_NODE_TYPES.has(node.class_type) && !audioInputNodeId) {
      audioInputNodeId = nodeId;
      hasAudioInput = true;
      details.push(`Audio input: ${node.class_type} (node ${nodeId})`);
    }

    // Image input nodes
    if (IMAGE_INPUT_NODE_TYPES.has(node.class_type)) {
      if (!imageInputNodeId) imageInputNodeId = nodeId;
      else if (!endImageInputNodeId) endImageInputNodeId = nodeId;
      imageInputNodeIds.push(nodeId);
      hasImageInput = true;
      details.push(`Image input: ${node.class_type} (node ${nodeId})`);
    }

    // Sampler / CFGGuider → CFG. Collect all values; resolve after the loop.
    if (CFG_NODE_TYPES.has(node.class_type) && node.inputs && typeof node.inputs.cfg === "number") {
      cfgValues.push(node.inputs.cfg as number);
    }

    // Latent image → resolution
    if (LATENT_IMAGE_NODE_TYPES.has(node.class_type) && node.inputs) {
      if (typeof node.inputs.width === "number") width = node.inputs.width as number;
      if (typeof node.inputs.height === "number") height = node.inputs.height as number;
    }
  }

  // Fallback: if we have a known positive prompt from connection tracing but
  // it wasn't picked above (e.g. the negative node came first and was skipped,
  // but the positive node was also somehow missed), use it directly.
  if (!promptNodeId && positivePromptNodeIds.size > 0) {
    promptNodeId = positivePromptNodeIds.values().next().value!;
    details.push(`Prompt (from connection trace): node ${promptNodeId}`);
  }

  // Resolve CFG. A defaultCfg is only safe when every sampler in the workflow
  // already uses the same value; otherwise `overrideSamplerParams` would force
  // every stage to a single cfg and break multi-stage pipelines (e.g. CHROMA
  // base at cfg=4 + ZIT refiner at cfg=1). Leave null in that case.
  if (cfgValues.length === 1) {
    cfg = cfgValues[0];
  } else if (cfgValues.length > 1) {
    const unique = Array.from(new Set(cfgValues));
    if (unique.length === 1) {
      cfg = unique[0];
    } else {
      details.push(`Multi-sampler workflow with differing CFG values [${cfgValues.join(", ")}] - leaving defaultCfg unset`);
    }
  }

  // Detect frames
  for (const [, node] of Object.entries(workflow)) {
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

  // Frames fallback: some workflows (LTX with audio) compute frame count via
  // a ComfyMathExpression node like `a * b + 1` where `a` = Duration and
  // `b` = Frame Rate primitives. The first pass sees only the array ref and
  // gives up; walk one level deeper to read the resolved count from the
  // chain so the UI shows the right default.
  if (!frames) {
    for (const [, node] of Object.entries(workflow)) {
      if (!node.inputs) continue;
      for (const [key, val] of Object.entries(node.inputs)) {
        const baseName = key.includes(".") ? key.split(".").pop()! : key;
        if (!FRAME_COUNT_KEYS.has(baseName)) continue;
        if (!Array.isArray(val) || typeof val[0] !== "string") continue;
        const resolved = resolveMathChain(workflow as Record<string, any>, val[0]);
        if (!resolved || resolved.durationValue === null) continue;
        const computed = resolved.durationValue * resolved.fps! + resolved.offset;
        if (computed > 1) {
          frames = Math.round(computed);
          details.push(`Frames (math chain): ${resolved.durationValue}s × ${resolved.fps} + ${resolved.offset} = ${frames}`);
          break;
        }
      }
      if (frames) break;
    }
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

  // Prompt fallback: all-in-one nodes take the prompt as a literal string input
  // on the generating node itself, so a graph can reach here with no prompt slot
  // resolved despite clearly accepting one. Without this, prepareWorkflow's
  // `if (promptNodeId)` guard silently skips injection and every render reuses
  // whatever prompt was baked into the workflow when it was exported.
  if (!promptNodeId) {
    for (const [nodeId, node] of Object.entries(workflow)) {
      if (!node.inputs) continue;
      const inputs = node.inputs;
      const key = INLINE_PROMPT_INPUT_KEYS.find((k) => typeof inputs[k] === "string");
      if (!key) continue;
      promptNodeId = nodeId;
      details.push(`Prompt (inline "${key}" input): ${node.class_type} (node ${nodeId})`);
      break;
    }
  }

  // Reference-group heuristic, checked BEFORE fflf. A node whose inputs include
  // a numbered dotted group (`ref_images.ref_image_0`, `ref_images.ref_image_1`,
  // …) takes a SET of references, and a MiniMax-style export wires four
  // LoadImage nodes into one - which the fflf rule below would otherwise read as
  // "two image inputs, must be first-frame/last-frame" and mistype outright.
  let referenceGroupNodeId: string | null = null;
  for (const [nodeId, node] of Object.entries(workflow)) {
    const groups = new Map<string, number>();
    for (const inputName of Object.keys(node?.inputs ?? {})) {
      const match = /^([a-z_]+)\.[a-z_]+_\d+$/.exec(inputName);
      if (match) groups.set(match[1], (groups.get(match[1]) ?? 0) + 1);
    }
    // One slot is just an optional input; a numbered group of two or more is a
    // deliberate multi-reference surface.
    const imageGroup = [...groups.entries()].find(([name, count]) => count >= 2 && /image|ref/.test(name));
    if (imageGroup) {
      referenceGroupNodeId = nodeId;
      details.push(`Reference group: node ${nodeId} (${node.class_type}) takes ${imageGroup[1]} "${imageGroup[0]}" slots - reference-to-video (r2v)`);
      break;
    }
  }
  const isR2V = hasVideoOutput && !!referenceGroupNodeId;

  // FFLF heuristic: a video workflow with two distinct image-input nodes is
  // almost always a first-frame/last-frame setup. We treat the second
  // image-input as the end-frame slot. Users can still override the type in
  // Settings if a particular workflow uses the second LoadImage for something
  // else (e.g. a control map).
  const isFFLF = hasVideoOutput && !isR2V && imageInputNodeIds.length >= 2;

  // A graph that decodes its own audio into the video is a *VA workflow: the
  // soundtrack comes out of the model, not from a supplied track. When the
  // graph ALSO has an audio input node the intent is genuinely ambiguous (that
  // input may be an optional voice reference, as in MiniMax H3 R2V), so we stay
  // on ia2v and leave the call to the mapping session.
  const isEmbeddedAudio = hasVideoOutput && hasEmbeddedAudioOutput && !hasAudioInput;
  if (isEmbeddedAudio) {
    details.push(`Embedded audio: the graph decodes audio into its video output (${hasImageInput ? "i2va" : "t2va"})`);
  }

  const suggestedType: WorkflowType = hasTTSNode
    ? "tts"
    : (hasAudioOutput || hasAudioPromptNode) && !hasVideoOutput
      ? "t2m"
      : hasVideoOutput
        ? (isR2V
            ? "r2v"
            : isFFLF
            ? "fflf"
            : isEmbeddedAudio
              ? (hasImageInput ? "i2va" : "t2va")
              : hasImageInput && hasAudioInput ? "ia2v" : hasImageInput ? "i2v" : "t2v")
        : (hasImageInput ? "i2i" : "t2i");

  return { promptNodeId, outputNodeId, imageInputNodeId, endImageInputNodeId, audioInputNodeId, voiceInputNodeId, suggestedType, width, height, cfg, frames, details };
}

// --- Workflow preparation helpers ---

export interface GenerationParams {
  prompt: string;
  negativePrompt?: string;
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
  // TTS-specific
  voiceFilePath?: string;
  /** Clip length in SECONDS. Converted to frames when the workflow wants frames. */
  durationSeconds?: number;
  fps?: number;
  // IA2V-specific
  sourceAudioPath?: string;
  // FFLF-specific: last-frame image fed to the second LoadImage node
  endImagePath?: string;
  /**
   * r2v-specific: the ordered reference sets. These fill a variadic slot group
   * (see InputSlot) rather than a single named input, and their ORDER is part
   * of the request - the model addresses them as <Picture 1>, <Audio 1> from
   * the prompt. Slots left over after the list is exhausted are pruned out of
   * the graph, not left at their exported values.
   */
  referenceImagePaths?: string[];
  referenceAudioPaths?: string[];
  /** Ordered <Video N> references - motion/camera anchors, e.g. the tail slice
   *  of the previous shot for seamless continuation. */
  referenceVideoPaths?: string[];
  /**
   * Values for a mapped workflow's declared fields, keyed by field key. This is
   * how the agent reaches workflow-specific knobs that have no named parameter
   * (a reference-audio slot, a megapixel budget, a model-specific enum).
   * Ignored by unmapped workflows.
   */
  workflowInputs?: Record<string, unknown>;
}

/** Thrown when a mapped workflow is missing a value its map marks "always". */
export class MissingRequiredInputError extends Error {
  constructor(public fields: Array<{ key: string; guidance: string }>) {
    super(
      `This workflow requires ${fields.map((f) => `"${f.key}"`).join(", ")}, which ` +
      `${fields.length === 1 ? "was" : "were"} not provided. ` +
      fields.map((f) => `${f.key}: ${f.guidance}`).join(" | "),
    );
    this.name = "MissingRequiredInputError";
  }
}

/**
 * Replace smart quotes and dashes with their ASCII equivalents.
 */
export function sanitizePromptText(text: string): string {
  return text
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u2013\u2014]/g, "-");
}

/**
 * Inject the user prompt into the designated prompt node. Mutates wf in place.
 */
export function injectPrompt(
  wf: Record<string, any>,
  promptNodeId: string,
  prompt: string,
  postfix: string,
  isAudioPrompt: boolean,
  audioParams?: { tags?: string; lyrics?: string; duration?: number },
): void {
  if (!wf[promptNodeId]?.inputs) return;

  const sanitized = sanitizePromptText(prompt);
  const fullPrompt = postfix ? `${sanitized}, ${postfix}` : sanitized;
  const nodeInputs = wf[promptNodeId].inputs;

  if (isAudioPrompt) {
    // Audio prompt nodes have separate tags (style) and lyrics fields
    if ("tags" in nodeInputs) {
      nodeInputs.tags = audioParams?.tags || fullPrompt;
    }
    if ("lyrics" in nodeInputs) {
      nodeInputs.lyrics = audioParams?.lyrics ?? (nodeInputs.lyrics as string) ?? "";
    }
    // Duration on the prompt node itself
    if ("duration" in nodeInputs && audioParams?.duration) {
      nodeInputs.duration = audioParams.duration;
    }
  } else if ("text" in nodeInputs) {
    nodeInputs.text = fullPrompt;
  } else {
    // All-in-one generating nodes name the slot `prompt` (etc.) and often carry
    // a sibling `negative_prompt`. Match the known keys by name first - falling
    // straight through to "first string input" can clobber the negative slot,
    // since JSON key order is the author's, not ours.
    const inlineKey = INLINE_PROMPT_INPUT_KEYS.find((k) => typeof nodeInputs[k] === "string");
    if (inlineKey) {
      nodeInputs[inlineKey] = fullPrompt;
    } else {
      for (const key of Object.keys(nodeInputs)) {
        if (typeof nodeInputs[key] === "string") {
          nodeInputs[key] = fullPrompt;
          break;
        }
      }
    }
  }
}

/**
 * Override width/height on all nodes that have both. Mutates wf in place.
 */
export function overrideResolution(
  wf: Record<string, any>,
  width?: number,
  height?: number,
): void {
  if (!width && !height) return;
  for (const [, node] of Object.entries(wf) as [string, any][]) {
    if (!node.inputs) continue;
    if (typeof node.inputs.width === "number" && typeof node.inputs.height === "number") {
      if (width) node.inputs.width = width;
      if (height) node.inputs.height = height;
    }
  }
}

/**
 * Override frame counts, including primitive node references for video latent nodes.
 * Mutates wf in place.
 */
export function overrideFrames(
  wf: Record<string, any>,
  frames: number,
): void {
  if (!frames || frames <= 0) return;

  for (const [, node] of Object.entries(wf) as [string, any][]) {
    if (!node.inputs) continue;
    for (const key of Object.keys(node.inputs)) {
      const baseName = key.includes(".") ? key.split(".").pop()! : key;
      if (FRAME_COUNT_KEYS.has(baseName) && typeof node.inputs[key] === "number") {
        node.inputs[key] = frames;
      }
    }
  }
  // Also check primitive node references. Two shapes:
  //   (a) Direct primitive: latent.length → PrimitiveInt.value - set value.
  //   (b) Math chain: latent.length → ComfyMathExpression(a*b[+N])
  //       where a = Duration primitive, b = Frame Rate primitive. Invert the
  //       expression and set Duration so both video and audio latents
  //       sharing the same math node stay in sync.
  // We collect math-node ids and dedupe so we only invert each chain once.
  const seenMathNodes = new Set<string>();
  for (const [, node] of Object.entries(wf) as [string, any][]) {
    if (!node.inputs) continue;
    const isVideoLatent = node.class_type && VIDEO_LATENT_NODE_TYPES.has(node.class_type);
    for (const [key, val] of Object.entries(node.inputs)) {
      const baseName = key.includes(".") ? key.split(".").pop()! : key;
      if (!FRAME_COUNT_KEYS.has(baseName)) continue;
      if (!Array.isArray(val) || typeof val[0] !== "string") continue;
      const refNode = wf[val[0]];
      if (!refNode) continue;

      // (a) Direct primitive - keep the original behavior (only on video-latent
      //     parents, matching the prior scope).
      if (isVideoLatent && refNode.inputs && typeof refNode.inputs.value === "number") {
        refNode.inputs.value = frames;
        continue;
      }

      // (b) Math chain - applies whether the parent is a video or audio latent.
      if (refNode.class_type === "ComfyMathExpression" && !seenMathNodes.has(val[0])) {
        const resolved = resolveMathChain(wf, val[0]);
        if (!resolved) continue;
        seenMathNodes.add(val[0]);
        const targetVal = (frames - resolved.offset) / resolved.fps!;
        const dur = wf[resolved.durationNodeId!];
        if (!dur?.inputs) continue;
        dur.inputs.value = resolved.durationKind === "int" ? Math.round(targetVal) : targetVal;
      }
    }
  }
}

/**
 * Override CFG, steps, and seed on sampler/noise nodes. Mutates wf in place.
 * Seed is randomized if not provided.
 */
export function overrideSamplerParams(
  wf: Record<string, any>,
  cfg?: number | null,
  steps?: number,
  seed?: number,
): void {
  // Override CFG (on samplers and CFGGuider nodes)
  if (cfg !== undefined && cfg !== null) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (node.class_type && CFG_NODE_TYPES.has(node.class_type) && node.inputs && "cfg" in node.inputs) {
        node.inputs.cfg = cfg;
      }
    }
  }

  // Override steps
  if (steps && steps > 0) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (node.class_type && SAMPLER_NODE_TYPES.has(node.class_type) && node.inputs && "steps" in node.inputs) {
        node.inputs.steps = steps;
      }
    }
  }

  // Randomize / set seeds
  for (const [, node] of Object.entries(wf) as [string, any][]) {
    if (!node.class_type || !node.inputs) continue;
    if (SAMPLER_NODE_TYPES.has(node.class_type) || node.class_type === "RandomNoise") {
      for (const key of ["seed", "noise_seed"]) {
        if (key in node.inputs) {
          node.inputs[key] = seed ?? Math.floor(Math.random() * 2 ** 32);
        }
      }
    }
  }
}

/**
 * Re-analyze the workflow JSON to fill in missing node IDs from the DB row.
 * Returns resolved node IDs.
 */
export function resolveNodeIds(
  workflowJson: string,
  workflowRow: { promptNodeId?: string | null; outputNodeId?: string | null; imageInputNodeId?: string | null; endImageInputNodeId?: string | null; audioInputNodeId?: string | null; voiceInputNodeId?: string | null },
): { promptNodeId: string | null; imageInputNodeId: string | null; endImageInputNodeId: string | null; audioInputNodeId: string | null; voiceInputNodeId: string | null } {
  let promptNodeId = workflowRow.promptNodeId ?? null;
  let imageInputNodeId = workflowRow.imageInputNodeId ?? null;
  let endImageInputNodeId = workflowRow.endImageInputNodeId ?? null;
  let audioInputNodeId = workflowRow.audioInputNodeId ?? null;
  let voiceInputNodeId = workflowRow.voiceInputNodeId ?? null;

  // Re-analyze to backfill ANY missing node id (stored ids always win via the
  // `if (!x)` guards below). Analysis is cheap - one JSON parse + a single pass.
  // Critically, rows added before end-frame detection (or saved partially) often
  // lack endImageInputNodeId; without this, FFLF end frames were silently
  // dropped while the first frame still injected fine.
  if (!promptNodeId || !workflowRow.outputNodeId || !imageInputNodeId ||
      !endImageInputNodeId || !audioInputNodeId || !voiceInputNodeId) {
    const analysis = analyzeWorkflow(workflowJson);
    if (!promptNodeId) promptNodeId = analysis.promptNodeId;
    if (!imageInputNodeId) imageInputNodeId = analysis.imageInputNodeId;
    if (!endImageInputNodeId) endImageInputNodeId = analysis.endImageInputNodeId;
    if (!audioInputNodeId) audioInputNodeId = analysis.audioInputNodeId;
    if (!voiceInputNodeId) voiceInputNodeId = analysis.voiceInputNodeId;
    if (promptNodeId) {
      console.log(`[comfyui] Re-analyzed workflow: promptNodeId=${promptNodeId}, type=${analysis.suggestedType}`);
    }
  }

  return { promptNodeId, imageInputNodeId, endImageInputNodeId, audioInputNodeId, voiceInputNodeId };
}

// --- Workflow preparation (orchestrator) ---

export interface WorkflowRowForPrepare {
  promptNodeId?: string | null;
  outputNodeId?: string | null;
  imageInputNodeId?: string | null;
  endImageInputNodeId?: string | null;
  audioInputNodeId?: string | null;
  voiceInputNodeId?: string | null;
  defaultVoiceFile?: string | null;
  postfix?: string | null;
  defaultCfg?: number | null;
  inputMap?: string | null;
  mapStatus?: string | null;
}

/**
 * Resolve the confirmed input map for a row, or null.
 *
 * Only "confirmed" maps count. A draft belongs to an in-progress mapping
 * session and must never affect a render - otherwise abandoning a session
 * halfway would silently change how the workflow generates.
 */
export function getConfirmedMap(workflowRow: WorkflowRowForPrepare): WorkflowInputMap | null {
  if (workflowRow.mapStatus !== "confirmed") return null;
  const map = parseInputMap(workflowRow.inputMap ?? null);
  return isUsableMap(map) ? map : null;
}

export async function prepareWorkflow(
  workflowJson: string,
  params: GenerationParams,
  workflowRow: WorkflowRowForPrepare,
  baseUrl: string,
): Promise<Record<string, any>> {
  const wf = JSON.parse(workflowJson);

  // A confirmed map is authoritative for the roles it declares. Roles it does
  // NOT declare fall through to the heuristic path below, so a partial map adds
  // precision without silently dropping behavior it never spoke to. The map is
  // applied LAST so that on any overlap it wins outright.
  const map = getConfirmedMap(workflowRow);
  const declared: Set<FieldRole> = new Set(map ? map.fields.map((f) => f.role) : []);
  const skip = (role: FieldRole) => declared.has(role);

  // Role-skipping isn't enough on its own. The heuristics happily claim ONE
  // node for two roles - a lone LoadAudio is registered as both the audio input
  // and the voice input - so a map that declares only `audio` would still let
  // the legacy voice branch write a default voice file into that same node
  // whenever the optional audio field was left unset. Guard on the concrete
  // nodes the map owns, not just the roles it names.
  // Slot loaders count as map-owned too. A list field carries no `targets`, so
  // without this the heuristic image path would happily upload the start frame
  // into the very LoadImage the reference group is about to fill - a wasted
  // upload at best, and a fight over slot 0 at worst.
  const mappedNodes = new Set<string>(
    map
      ? map.fields.flatMap((f) => [
          ...f.targets.map((t) => t.nodeId),
          ...(f.slots ?? []).map((s) => s.nodeId),
        ])
      : [],
  );
  const ownedByMap = (nodeId: string | null) => !!nodeId && mappedNodes.has(nodeId);

  let mappedValues: Record<string, unknown> = {};
  if (map) {
    // Guard against a map that no longer matches the graph. applyInputMap skips
    // a target whose node is gone, so without this a workflow edited outside the
    // PUT route (a direct DB change, a restored backup) would render with the
    // baked-in values and no indication anything was wrong.
    const { issues } = validateInputMap(map, workflowJson);
    const fatal = issues.filter((i) => i.severity === "error");
    if (fatal.length > 0) {
      throw new Error(
        `This workflow's input map no longer matches its JSON (${fatal.length} broken ` +
        `${fatal.length === 1 ? "target" : "targets"}): ${fatal.map((i) => i.message).join(" ")} ` +
        `Re-map the workflow in Settings.`,
      );
    }

    const named: Record<string, unknown> = {
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      sourceImagePath: params.sourceImagePath,
      endImagePath: params.endImagePath,
      sourceAudioPath: params.sourceAudioPath,
      referenceImagePaths: params.referenceImagePaths,
      referenceAudioPaths: params.referenceAudioPaths,
      referenceVideoPaths: params.referenceVideoPaths,
      voiceFilePath: params.voiceFilePath || workflowRow.defaultVoiceFile || undefined,
      width: params.width,
      height: params.height,
      frames: params.frames,
      duration: params.duration,
      seed: params.seed,
      steps: params.steps,
      cfg: params.cfg,
      fps: params.fps,
      durationSeconds: params.durationSeconds,
    };
    // resolveFps prefers the map's declared rate, then the fps-role field's
    // actual value in the graph, then a scan - so maps written before units
    // existed still convert correctly instead of assuming 24.
    const resolved = resolveFieldValues(map, named, params.workflowInputs, resolveFps(map, workflowJson));
    if (resolved.missingRequired.length > 0) {
      // Fail loudly. The whole point of the "always" level is that a missing
      // value can no longer fall through to whatever was baked into the JSON.
      throw new MissingRequiredInputError(
        resolved.missingRequired.map((f) => ({ key: f.key, guidance: f.guidance })),
      );
    }
    if (resolved.ignored.length > 0) {
      console.warn(`[comfyui] Ignored workflow_inputs not settable on this workflow: ${resolved.ignored.join(", ")}`);
    }
    for (const note of resolved.conversions) {
      console.log(`[comfyui] map: converted ${note}`);
    }
    mappedValues = resolved.values;

    // Prompt-role values still get the row's style postfix and smart-quote
    // sanitizing - that's a property of how this app writes prompts, not of the
    // mapping, so it must survive the switch to map-driven injection.
    for (const field of map.fields) {
      const value = mappedValues[field.key];
      if (typeof value !== "string") continue;
      if (field.role === "prompt") {
        const sanitized = sanitizePromptText(value);
        mappedValues[field.key] = workflowRow.postfix ? `${sanitized}, ${workflowRow.postfix}` : sanitized;
      } else if (field.role === "negative_prompt") {
        mappedValues[field.key] = sanitizePromptText(value);
      }
    }
  }

  // Resolve missing node IDs via re-analysis
  const { promptNodeId, imageInputNodeId, endImageInputNodeId, audioInputNodeId, voiceInputNodeId } =
    resolveNodeIds(workflowJson, workflowRow);

  console.log(`[comfyui] prepareWorkflow: ${map ? `MAPPED (${map.fields.length} fields, roles: ${[...declared].join(",")})` : "heuristic"}, promptNode=${promptNodeId}, imageNode=${imageInputNodeId}, endImageNode=${endImageInputNodeId}, audioNode=${audioInputNodeId}, hasImage=${!!params.sourceImagePath}, hasEndImage=${!!params.endImagePath}, hasAudio=${!!params.sourceAudioPath}`);

  // Inject prompt
  if (promptNodeId && !skip("prompt") && !ownedByMap(promptNodeId)) {
    const isAudioPrompt = !!(wf[promptNodeId]?.class_type && AUDIO_PROMPT_NODE_TYPES.has(wf[promptNodeId].class_type!));
    injectPrompt(wf, promptNodeId, params.prompt, workflowRow.postfix || "", isAudioPrompt, {
      tags: params.tags,
      lyrics: params.lyrics,
      duration: params.duration,
    });
  } else if (!skip("prompt")) {
    console.warn(`[comfyui] No prompt node resolved - the caller's prompt was NOT injected; this render will use the prompt baked into the workflow JSON. Map this workflow's inputs in Settings (or set promptNodeId).`);
  }

  // Inject negative prompt into all negative-connected CLIPTextEncode nodes
  if (params.negativePrompt && !skip("negative_prompt")) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.inputs) continue;
      // Find nodes that have a "negative" input referencing a prompt node
      if (Array.isArray(node.inputs.negative) && typeof node.inputs.negative[0] === "string") {
        const negNodeId = node.inputs.negative[0];
        const negNode = wf[negNodeId];
        if (negNode?.class_type && PROMPT_NODE_TYPES.has(negNode.class_type) && negNode.inputs?.text !== undefined) {
          negNode.inputs.text = sanitizePromptText(params.negativePrompt);
          console.log(`[comfyui] Injected negative prompt into node ${negNodeId}`);
        }
      }
    }
  }

  // Override audio duration on latent audio nodes
  if (params.duration && params.duration > 0 && !skip("duration")) {
    for (const [, node] of Object.entries(wf) as [string, any][]) {
      if (!node.class_type || !node.inputs) continue;
      if (AUDIO_LATENT_NODE_TYPES.has(node.class_type) || AUDIO_INPUT_NODE_TYPES.has(node.class_type)) {
        for (const key of Object.keys(node.inputs)) {
          if (AUDIO_DURATION_KEYS.has(key) && typeof node.inputs[key] === "number") {
            node.inputs[key] = params.duration;
          }
        }
      }
    }
  }

  // Override resolution
  if (!skip("width") && !skip("height")) {
    overrideResolution(wf, params.width, params.height);
  }

  // Override frames. A map that declares `duration` owns the frame count too -
  // these workflows derive frames from duration through a math node, so letting
  // the blanket frame override also run would fight the map's own value.
  if (params.frames && !skip("frames") && !skip("duration")) {
    overrideFrames(wf, params.frames);
  }

  // Override CFG, steps, and seed
  // CFG is overridden ONLY when the caller explicitly passes one (e.g. a
  // regenerate with an override field). We deliberately do NOT fall back to
  // `workflowRow.defaultCfg` here - that silent fallback would force every
  // sampler in the workflow to a single value and break multi-stage
  // pipelines whose stages run at intentionally different CFGs (e.g. CHROMA
  // base at 4 + ZIT refiner at 1). The workflow JSON's own per-sampler cfg
  // values are the source of truth on first-time runs.
  // Seed randomization always runs, even for mapped workflows: without it every
  // render of the same prompt is byte-identical. When the map declares a `seed`
  // field, applyInputMap runs afterwards and overwrites this with the caller's
  // value, so the map still wins.
  overrideSamplerParams(
    wf,
    skip("cfg") ? null : (params.cfg ?? null),
    skip("steps") ? undefined : params.steps,
    params.seed,
  );

  // Upload source image for i2v/i2i/ia2v/fflf
  if (params.sourceImagePath && imageInputNodeId && !skip("image") && !ownedByMap(imageInputNodeId)) {
    const comfyFilename = await uploadImage(baseUrl, params.sourceImagePath);
    const imageNode = wf[imageInputNodeId];
    if (imageNode?.inputs) {
      imageNode.inputs.image = comfyFilename;
      console.log(`[comfyui] Injected source image "${comfyFilename}" into node ${imageInputNodeId}`);
    }
  }

  // Upload end-frame image for fflf workflows
  if (skip("end_image")) {
    // handled by the input map
  } else if (params.endImagePath && endImageInputNodeId && !ownedByMap(endImageInputNodeId)) {
    const comfyFilename = await uploadImage(baseUrl, params.endImagePath);
    const endNode = wf[endImageInputNodeId];
    if (endNode?.inputs) {
      endNode.inputs.image = comfyFilename;
      console.log(`[comfyui] Injected end-frame image "${comfyFilename}" into node ${endImageInputNodeId}`);
    }
  } else if (params.endImagePath && !endImageInputNodeId) {
    // An end frame was requested but we couldn't find a node to hold it - the
    // video would render as plain i2v with no last-frame guidance. Surface it
    // loudly instead of producing a silently wrong result.
    console.warn(`[comfyui] end-frame image provided but no end-image input node resolved - the last frame will be IGNORED. Set the workflow's endImageInputNodeId (it should have a second LoadImage node titled e.g. "Load Last Frame").`);
  }

  // Upload source audio for ia2v workflows
  if (params.sourceAudioPath && audioInputNodeId && !skip("audio") && !ownedByMap(audioInputNodeId)) {
    const comfyFilename = await uploadAudio(baseUrl, params.sourceAudioPath);
    const audioNode = wf[audioInputNodeId];
    if (audioNode?.inputs) {
      audioNode.inputs.audio = comfyFilename;
      console.log(`[comfyui] Injected source audio "${comfyFilename}" into node ${audioInputNodeId}`);
    }
  }

  // Upload voice file for TTS workflows
  if (voiceInputNodeId && !skip("voice") && !ownedByMap(voiceInputNodeId)) {
    const voicePath = params.voiceFilePath || workflowRow.defaultVoiceFile;
    if (voicePath) {
      const comfyFilename = await uploadAudio(baseUrl, voicePath);
      const voiceNode = wf[voiceInputNodeId];
      if (voiceNode?.inputs) {
        voiceNode.inputs.audio = comfyFilename;
        console.log(`[comfyui] Injected voice file "${comfyFilename}" into node ${voiceInputNodeId}`);
      }
    }
  }

  // Apply the input map LAST so it overrides anything the heuristic path above
  // wrote for a role it also declares.
  if (map) {
    const { applied, slotPlans } = await applyInputMap(wf, map, mappedValues, {
      uploadImage: (p) => uploadImage(baseUrl, p),
      uploadAudio: (p) => uploadAudio(baseUrl, p),
      uploadVideo: (p) => uploadVideo(baseUrl, p),
    });
    for (const a of applied) {
      const shown = typeof a.value === "string" && a.value.length > 60
        ? `${a.value.slice(0, 60)}…`
        : JSON.stringify(a.value);
      console.log(`[comfyui] map: ${a.fieldKey} -> ${a.nodeId}.${a.input} = ${shown}`);
    }
    // Say what was taken OUT, not just what was put in. A reference group that
    // silently kept a stray slot is indistinguishable from a bad prompt when
    // you're looking at the result, so this line is the one that explains it.
    for (const plan of slotPlans) {
      const bits = [`filled ${plan.filled}`];
      if (plan.addedKeys.length) bits.push(`added ${plan.addedKeys.join(", ")}`);
      if (plan.prunedKeys.length) bits.push(`pruned ${plan.prunedKeys.join(", ")}`);
      if (plan.removedNodes.length) bits.push(`removed nodes ${plan.removedNodes.join(", ")}`);
      if (plan.keptNodes.length) bits.push(`kept nodes ${plan.keptNodes.join(", ")} (still referenced elsewhere)`);
      console.log(`[comfyui] map: ${plan.fieldKey} slots - ${bits.join("; ")}`);
      // The 0-indexed graph key next to the 1-indexed tag the prompt uses. If a
      // prompt ever describes the wrong reference, this line settles whether the
      // numbering or the prompt was at fault.
      for (const line of plan.promptMapping) console.log(`[comfyui] map:   ${line}`);
    }
    const unset = map.fields
      .filter((f) => f.requirement === "when_asked" && !(f.key in mappedValues))
      .map((f) => f.key);
    if (unset.length > 0) {
      console.log(`[comfyui] map: optional fields left at workflow defaults: ${unset.join(", ")}`);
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
  // A 200 with no `name` (empty/rejected file) would otherwise inject `null`
  // into the LoadImage node and fail deep in the render with an opaque message.
  if (!result?.name) {
    throw new Error(`ComfyUI accepted the upload of "${imagePath}" but returned no filename - the file may be empty or an unsupported format.`);
  }
  return result.name;
}

export async function uploadAudio(baseUrl: string, audioPath: string): Promise<string> {
  const fileBuffer = readFileSync(audioPath);
  const filename = audioPath.split("/").pop() || "input.mp3";
  const ext = filename.split(".").pop() || "mp3";
  const mimeType = ext === "wav" ? "audio/wav" : ext === "flac" ? "audio/flac" : "audio/mpeg";
  const blob = new Blob([fileBuffer], { type: mimeType });
  const formData = new FormData();
  formData.append("image", blob, filename);

  const res = await fetch(`${baseUrl}/upload/image`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`ComfyUI audio upload failed: ${await res.text()}`);
  const result = await res.json();
  if (!result?.name) {
    throw new Error(`ComfyUI accepted the upload of "${audioPath}" but returned no filename - the file may be empty or an unsupported format.`);
  }
  return result.name;
}

export async function uploadVideo(baseUrl: string, videoPath: string): Promise<string> {
  const fileBuffer = readFileSync(videoPath);
  const filename = videoPath.split("/").pop() || "input.mp4";
  const ext = filename.split(".").pop() || "mp4";
  const mimeType = ext === "webm" ? "video/webm" : ext === "mov" ? "video/quicktime" : "video/mp4";
  const blob = new Blob([fileBuffer], { type: mimeType });
  const formData = new FormData();
  // ComfyUI's input upload endpoint is shared across media kinds; the form
  // field is named "image" for everything (same as uploadAudio above).
  formData.append("image", blob, filename);

  const res = await fetch(`${baseUrl}/upload/image`, { method: "POST", body: formData });
  if (!res.ok) throw new Error(`ComfyUI video upload failed: ${await res.text()}`);
  const result = await res.json();
  if (!result?.name) {
    throw new Error(`ComfyUI accepted the upload of "${videoPath}" but returned no filename - the file may be empty or an unsupported format.`);
  }
  return result.name;
}

export async function queueWorkflow(baseUrl: string, workflow: Record<string, any>): Promise<string> {
  const clientId = `videditor-${newId().slice(0, 8)}`;
  const url = `${normalizeBaseUrl(baseUrl)}/prompt`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: clientId }),
  });

  if (!res.ok) {
    const errText = await res.text();
    // Name the URL: ComfyUI's 405/404 bodies are bare status lines that say
    // nothing about which host was called or how the path was built.
    throw new Error(`ComfyUI queue failed (POST ${url} -> ${res.status}): ${errText}`);
  }

  const result = await res.json();
  return result.prompt_id;
}

/** A 2s sleep that returns early when the signal aborts, so a cancel doesn't
 *  have to wait out the current poll interval. */
async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function pollForCompletion(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  timeout: number = 60 * 60 * 1000,
  signal?: AbortSignal,
): Promise<{ filename: string; subfolder: string; type: string }> {
  const startTime = Date.now();
  let pollCount = 0;
  // A transient network blip shouldn't kill an hour-long render, but if
  // ComfyUI stops answering entirely the old behavior was to spin silently
  // for the full timeout and then report a generic "timed out". Bail after
  // a sustained stretch of consecutive failures instead (~2 min at the 2s
  // cadence) with a message that names the actual problem.
  const MAX_CONSECUTIVE_FAILURES = 60;
  let consecutiveFailures = 0;

  while (Date.now() - startTime < timeout) {
    await abortableSleep(2000, signal);
    if (signal?.aborted) throw new ToolCancelledError("ComfyUI generation cancelled by user");
    pollCount++;

    if (pollCount % 5 === 1) {
      console.log(`[comfyui] Poll #${pollCount} for ${promptId} (${Math.round((Date.now() - startTime) / 1000)}s)`);
    }

    let historyRes: Response;
    try {
      historyRes = await fetch(`${baseUrl}/history/${promptId}`, { signal: AbortSignal.timeout(10000) });
    } catch {
      consecutiveFailures++;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw new Error(
          `Lost contact with ComfyUI at ${baseUrl} - it stopped responding mid-generation (${consecutiveFailures} failed polls over ~${Math.round((consecutiveFailures * 2) / 60)} min). Check that ComfyUI is still running.`,
        );
      }
      continue;
    }
    consecutiveFailures = 0;
    if (!historyRes.ok) continue;

    const history = await historyRes.json();
    const entry = history[promptId];
    if (!entry) continue;

    if (entry.status?.status_str === "error") {
      throw new Error(`ComfyUI generation failed: ${JSON.stringify(entry.status)}`);
    }

    const outputs = entry.outputs;
    if (!outputs) continue;

    // Find output with images, gifs, videos, or audio
    const OUTPUT_KEYS = ["images", "gifs", "videos", "audio"] as const;
    let outputData: any = null;
    let outputKey: string = "images";
    if (outputNodeId && outputs[outputNodeId]) {
      for (const key of OUTPUT_KEYS) {
        if (outputs[outputNodeId]?.[key]?.length > 0) {
          outputData = outputs[outputNodeId];
          outputKey = key;
          break;
        }
      }
    }
    if (!outputData) {
      for (const nodeId of Object.keys(outputs)) {
        for (const key of OUTPUT_KEYS) {
          if (outputs[nodeId]?.[key]?.length > 0) {
            outputData = outputs[nodeId];
            outputKey = key;
            break;
          }
        }
        if (outputData) break;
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

/**
 * Best-effort cancel of a queued or running ComfyUI prompt. A prompt still in
 * the pending queue is deleted from it; the currently executing prompt is
 * interrupted. When the queue can't be read at all, both are attempted.
 */
export async function cancelComfyPrompt(rawBaseUrl: string, promptId: string): Promise<void> {
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  let known = false;
  let running = false;
  let pending = false;
  try {
    const res = await fetch(`${baseUrl}/queue`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const q = await res.json();
      const inList = (list: unknown) =>
        Array.isArray(list) && list.some((e) => Array.isArray(e) && e[1] === promptId);
      running = inList(q?.queue_running);
      pending = inList(q?.queue_pending);
      known = true;
    }
  } catch { /* queue unreadable - fall through and try both paths */ }

  if (known && !running && !pending) {
    // Already finished (or never queued) - nothing to cancel.
    return;
  }
  if (pending || !known) {
    try {
      await fetch(`${baseUrl}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* best effort */ }
  }
  if (running || !known) {
    try {
      await fetch(`${baseUrl}/interrupt`, { method: "POST", signal: AbortSignal.timeout(5000) });
    } catch { /* best effort */ }
  }
  console.log(`[comfyui] Cancelled prompt ${promptId} (running=${running}, pending=${pending}, queueReadable=${known})`);
}

// --- Full pipeline ---

export async function executeWorkflow(
  rawBaseUrl: string,
  workflowJson: string,
  params: GenerationParams,
  workflowRow: WorkflowRowForPrepare,
): Promise<{ success: boolean; filePath?: string; error?: string; executedWorkflow?: Record<string, any> }> {
  // Normalize here rather than at each call site: this is the single choke
  // point every generation path (image/video/tts/audio) funnels through, and a
  // per-workflow overrideBaseUrl is just as likely to carry a stray slash as
  // the global setting is.
  const baseUrl = normalizeBaseUrl(rawBaseUrl);
  // User-driven cancellation arrives as ambient async context (see
  // toolCancellation.ts) rather than a parameter, because the plugin call chain
  // between the tool handler and here predates cancellation.
  const signal = getToolSignal();
  let prepared: Record<string, any> | undefined;
  let promptId: string | null = null;
  try {
    prepared = await prepareWorkflow(workflowJson, params, workflowRow, baseUrl);
    if (signal?.aborted) throw new ToolCancelledError("ComfyUI generation cancelled by user");
    promptId = await queueWorkflow(baseUrl, prepared);
    console.log(`[comfyui] Queued workflow, prompt_id: ${promptId}`);

    const outputData = await pollForCompletion(baseUrl, promptId, workflowRow.outputNodeId || undefined, undefined, signal);
    const filename = await downloadResult(baseUrl, outputData);

    return { success: true, filePath: filename, executedWorkflow: prepared };
  } catch (err) {
    if (err instanceof ToolCancelledError || signal?.aborted) {
      // Tell ComfyUI to stop burning GPU on a result nobody wants. Fire and
      // forget: the user's cancel shouldn't wait on ComfyUI's HTTP round-trip.
      if (promptId) void cancelComfyPrompt(baseUrl, promptId);
      return {
        success: false,
        error: "Generation cancelled by the user. Do not retry unless the user asks for it.",
        executedWorkflow: prepared,
      };
    }
    // Return the prepared workflow even on failure so the UI can show what we
    // tried to run when debugging quality regressions or queue rejections.
    // Connection-level failures are translated ("fetch failed" → "is ComfyUI
    // running at <url>?") so the user gets something actionable.
    const { diagnoseConnectionError } = await import("./connectionDiagnostics");
    return { success: false, error: diagnoseConnectionError(err, baseUrl), executedWorkflow: prepared };
  }
}

// --- Workflow resolution ---

export async function resolveWorkflow(
  pluginId: string,
  type: WorkflowType,
  workflowId?: string,
): Promise<typeof schema.workflows.$inferSelect | null> {
  const disabledIds = await getComfyDisabledWorkflowIds();

  if (workflowId) {
    const [row] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, workflowId));
    if (!row || row.pluginId !== pluginId || disabledIds.has(row.id)) return null;
    return row;
  }

  // Find default for this type
  const defaults = await db.select().from(schema.workflows)
    .where(and(eq(schema.workflows.pluginId, pluginId), eq(schema.workflows.workflowType, type)));

  const enabledDefaults = defaults.filter((row) => !disabledIds.has(row.id));
  const defaultRow = enabledDefaults.find((r) => r.isDefault === 1) || enabledDefaults[0];
  return defaultRow || null;
}

export async function testConnection(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${normalizeBaseUrl(baseUrl)}/system_stats`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

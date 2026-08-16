import { db, schema } from "../db/client";
import { and, eq, like } from "drizzle-orm";
import { copyFileSync, existsSync, renameSync, statSync, unlinkSync } from "fs";
import { resolve, dirname, basename } from "path";
import { pluginRegistry } from "./plugins/registry";
import { getFilePath } from "./video";
import { embedAsset } from "./assetEmbeddings";
import type { GenerationResult } from "./plugins/types";

export interface RegenerateOverrides {
  prompt?: string;
  negativePrompt?: string;
  seed?: number;
  workflowId?: string;
  /** Tool-specific overrides merged over stored generationParams. */
  params?: Record<string, unknown>;
}

export interface RegenerateOutcome {
  success: boolean;
  error?: string;
  asset?: typeof schema.assets.$inferSelect;
}

/**
 * The generation tools that support in-place regeneration. These are the
 * prompt/workflow-driven generators - `extract_last_frame` is deliberately
 * excluded: it's a clip operation, not a prompt-driven generator, so the
 * useful path is re-running the chat tool against the source clip, not
 * regenerating the asset in place.
 */
export const REGENERATABLE_TOOLS = new Set([
  "generate_video",
  "generate_image",
  "generate_tts",
  "generate_audio",
  "run_fflf_workflow",
]);

export function isRegeneratable(tool: string | null | undefined): boolean {
  return !!tool && REGENERATABLE_TOOLS.has(tool);
}

function safeJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

/** Resolve a generator-emitted path that may be absolute or uploads-relative. */
function toAbsolute(maybeRelative: string): string {
  return maybeRelative.startsWith("/") ? maybeRelative : getFilePath(maybeRelative);
}

/**
 * Move a freshly-generated file on top of the existing asset's storage path.
 * Uses rename when same-FS, falls back to copy. The destination is the asset
 * row's stored `filePath` so timeline clips and overlays referencing it pick
 * up the new bytes without any binding change.
 */
function replaceFileInPlace(newAbsPath: string, destRelative: string): { ok: boolean; error?: string; size?: number } {
  if (!existsSync(newAbsPath)) return { ok: false, error: `Generated file missing: ${newAbsPath}` };
  const destAbs = toAbsolute(destRelative);
  // Same path? Generator wrote directly over our slot - nothing to do.
  if (resolve(newAbsPath) === resolve(destAbs)) {
    try { return { ok: true, size: statSync(destAbs).size }; }
    catch { return { ok: true }; }
  }
  // Stage to <dest>.tmp on the destination filesystem, then atomic rename.
  const tmp = resolve(dirname(destAbs), `.regen_${basename(destAbs)}_${Date.now()}.tmp`);
  try {
    copyFileSync(newAbsPath, tmp);
    renameSync(tmp, destAbs);
    let size: number | undefined;
    try { size = statSync(destAbs).size; } catch { /* ignore */ }
    return { ok: true, size };
  } catch (err) {
    // Don't leave a half-written staging file behind on failure.
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best effort */ }
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * Re-run the generator that produced `assetId` with optional overrides and
 * overwrite the file on disk in place. Timeline clips and image overlays that
 * reference this asset's filePath (the implicit FK) automatically pick up the
 * new bytes; cache-busting on the client uses the bumped `updatedAt`.
 */
export async function regenerateAsset(
  projectId: string,
  assetId: string,
  overrides: RegenerateOverrides,
): Promise<RegenerateOutcome> {
  const [asset] = await db.select().from(schema.assets)
    .where(and(eq(schema.assets.id, assetId), eq(schema.assets.projectId, projectId)));
  if (!asset) return { success: false, error: "Asset not found" };
  if (!asset.generationTool) return { success: false, error: "Asset is not regenerable (no generationTool recorded)" };
  if (!isRegeneratable(asset.generationTool)) {
    return { success: false, error: `Regeneration not supported for tool: ${asset.generationTool}` };
  }

  const storedParams = safeJson<Record<string, unknown>>(asset.generationParams, {});
  const params = { ...storedParams, ...(overrides.params || {}) };
  const prompt = overrides.prompt ?? asset.prompt ?? "";
  const negativePrompt = overrides.negativePrompt ?? asset.negativePrompt ?? undefined;
  const seed = overrides.seed ?? asset.seed ?? undefined;
  const workflowId = overrides.workflowId ?? asset.workflowId ?? undefined;

  let result: GenerationResult;
  try {
    result = await dispatch(asset.generationTool, {
      prompt,
      negativePrompt,
      seed,
      workflowId,
      params,
    });
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }

  if (!result.success || !result.filePath) {
    return { success: false, error: result.error || "Generation failed without an error message" };
  }

  // Overwrite the asset's existing on-disk slot.
  const newAbsPath = toAbsolute(result.filePath);
  const replace = replaceFileInPlace(newAbsPath, asset.filePath);
  if (!replace.ok) return { success: false, error: replace.error };

  // Resolve workflowName if the workflowId changed (or wasn't cached before).
  let workflowName = asset.workflowName;
  if (workflowId && workflowId !== asset.workflowId) {
    const [wf] = await db.select({ name: schema.workflows.name }).from(schema.workflows)
      .where(eq(schema.workflows.id, workflowId));
    workflowName = wf?.name ?? null;
  }

  const now = new Date().toISOString();
  const executedWorkflow = result.metadata?.executedWorkflow as Record<string, unknown> | undefined;
  await db.update(schema.assets).set({
    prompt: prompt || null,
    negativePrompt: negativePrompt ?? null,
    seed: seed ?? null,
    workflowId: workflowId ?? null,
    workflowName,
    generationParams: Object.keys(params).length > 0 ? JSON.stringify(params) : null,
    executedWorkflowJson: executedWorkflow ? JSON.stringify(executedWorkflow) : null,
    fileSize: replace.size ?? asset.fileSize,
    updatedAt: now,
  }).where(eq(schema.assets.id, assetId));

  // Bump updatedAt on any clip/image-overlay that references this file so
  // the client's `?v=<updatedAt>` cache-bust forces a re-fetch of the
  // overwritten bytes.
  await db.update(schema.clips).set({ updatedAt: now })
    .where(eq(schema.clips.filePath, asset.filePath));
  // Image overlays store filePath inside the JSON `properties` blob - match
  // with a LIKE on the serialized JSON. False positives are harmless (we
  // just bump updatedAt; nothing semantic changes).
  await db.update(schema.overlays).set({ updatedAt: now })
    .where(and(
      eq(schema.overlays.type, "image"),
      like(schema.overlays.properties, `%${asset.filePath}%`),
    ));

  // Re-embed if prompt changed so semantic search stays accurate. Fire-and-
  // forget (search degradation isn't fatal to the regenerate), but log so a
  // silently-failing embed leaves a trace.
  if (prompt && prompt !== asset.prompt) {
    embedAsset(assetId, prompt).catch((e) => console.warn("[regenerate] re-embed failed", e));
  }

  const [updated] = await db.select().from(schema.assets).where(eq(schema.assets.id, assetId));
  return { success: true, asset: updated };
}

interface DispatchInput {
  prompt: string;
  negativePrompt?: string;
  seed?: number;
  workflowId?: string;
  params: Record<string, unknown>;
}

async function dispatch(tool: string, input: DispatchInput): Promise<GenerationResult> {
  switch (tool) {
    case "generate_video": return runVideo(input);
    case "generate_image": return runImage(input);
    case "generate_tts": return runTTS(input);
    case "generate_audio": return runAudio(input);
    case "run_fflf_workflow": return runFFLF(input);
    default:
      return { success: false, error: `Regeneration not supported for tool: ${tool}` };
  }
}

function readNumber(params: Record<string, unknown>, key: string): number | undefined {
  const v = params[key];
  return typeof v === "number" ? v : undefined;
}
function readString(params: Record<string, unknown>, key: string): string | undefined {
  const v = params[key];
  return typeof v === "string" ? v : undefined;
}
/** The stored r2v task, if it is one of the values the plugin understands. */
function readTask(params: Record<string, unknown>): "assemble" | "edit" | "continue" | undefined {
  const v = params.task;
  return v === "assemble" || v === "edit" || v === "continue" ? v : undefined;
}
/** Reference sets are stored as arrays of already-resolved absolute paths. */
function readStringList(params: Record<string, unknown>, key: string): string[] | undefined {
  const v = params[key];
  if (!Array.isArray(v)) return undefined;
  const list = v.map((x) => String(x)).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

async function runVideo({ prompt, negativePrompt, seed, workflowId, params }: DispatchInput): Promise<GenerationResult> {
  const plugin = pluginRegistry.getVideoGenerator();
  if (!plugin) return { success: false, error: "No video generation plugin configured" };
  return plugin.generateVideo({
    prompt,
    negativePrompt,
    seed,
    workflowId,
    width: readNumber(params, "width"),
    height: readNumber(params, "height"),
    frames: readNumber(params, "frames"),
    fps: readNumber(params, "fps"),
    audioDuration: readNumber(params, "audio_duration"),
    startFrame: readString(params, "start_frame"),
    endFrame: readString(params, "end_frame"),
    sourceAudio: readString(params, "source_audio"),
    // Without these a reroll of an r2v asset would lose every reference and
    // route to plain t2v - same prompt, entirely different shot.
    referenceImages: readStringList(params, "reference_images"),
    referenceAudio: readStringList(params, "reference_audio"),
    referenceVideos: readStringList(params, "reference_videos"),
    task: readTask(params),
    cfg: readNumber(params, "cfg"),
  });
}

async function runImage({ prompt, negativePrompt, seed, workflowId, params }: DispatchInput): Promise<GenerationResult> {
  const pluginId = readString(params, "plugin");
  const plugin = pluginRegistry.getImageGenerator(pluginId);
  if (!plugin) return { success: false, error: `No image generation plugin configured${pluginId ? ` (requested: ${pluginId})` : ""}` };
  return plugin.generateImage({
    prompt,
    negativePrompt,
    seed,
    workflowId,
    width: readNumber(params, "width"),
    height: readNumber(params, "height"),
    inputImage: readString(params, "input_image"),
    cfg: readNumber(params, "cfg"),
  });
}

async function runTTS({ prompt, seed, workflowId, params }: DispatchInput): Promise<GenerationResult> {
  const plugin = pluginRegistry.getTTSGenerator();
  if (!plugin) return { success: false, error: "No TTS generation plugin configured" };
  return plugin.generateTTS({
    text: prompt,
    seed,
    workflowId,
    voiceFile: readString(params, "voice_file"),
  });
}

async function runAudio({ prompt, seed, workflowId, params }: DispatchInput): Promise<GenerationResult> {
  const plugin = pluginRegistry.getAudioGenerator();
  if (!plugin) return { success: false, error: "No audio generation plugin configured" };
  return plugin.generateAudio({
    prompt,
    seed,
    workflowId,
    tags: readString(params, "tags"),
    lyrics: readString(params, "lyrics"),
    duration: readNumber(params, "duration"),
  });
}

async function runFFLF({ prompt, params }: DispatchInput): Promise<GenerationResult> {
  const plugin = pluginRegistry.getVideoGenerator();
  if (!plugin) return { success: false, error: "No video generation plugin configured" };
  return plugin.generateVideo({
    prompt,
    startFrame: readString(params, "start_frame") ?? "",
    endFrame: readString(params, "end_frame"),
    frames: readNumber(params, "frames"),
    fps: readNumber(params, "fps"),
    cfg: readNumber(params, "cfg"),
  });
}


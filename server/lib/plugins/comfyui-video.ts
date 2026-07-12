import { resolve } from "path";
import { unlinkSync } from "fs";
import type { VideoGeneratorPlugin, VideoGenerationParams, GenerationResult, ConfigSchema } from "./types";
import { getComfyConfig, resolveWorkflow, executeWorkflow } from "../comfyuiClient";
import { getUploadsDir } from "../config";
import { trimLastFrames } from "../video";
import { newId } from "../nanoid";

export class ComfyUIVideoPlugin implements VideoGeneratorPlugin {
  manifest = {
    id: "comfyui-video",
    name: "ComfyUI Video Generator",
    version: "1.0.0",
    type: "video-generator" as const,
    description: "Generate videos using ComfyUI workflows (T2V and I2V)",
  };

  private config: Record<string, unknown> = {};

  async initialize(config: Record<string, unknown>): Promise<void> {
    this.config = config;
  }

  getConfigSchema(): ConfigSchema {
    return {
      properties: {
        comfyui_url: { type: "string", description: "ComfyUI server URL", default: "http://localhost:8188" },
      },
    };
  }

  async healthCheck(): Promise<boolean> {
    const config = await getComfyConfig();
    const url = config.baseUrl || "http://localhost:8188";
    try {
      const res = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(5000) });
      return res.ok;
    } catch { return false; }
  }

  async generateVideo(params: VideoGenerationParams): Promise<GenerationResult> {
    const config = await getComfyConfig();
    const defaultBaseUrl = config.baseUrl || "http://localhost:8188";

    const hasSource = !!params.startFrame;
    const hasEnd = !!params.endFrame;
    const hasAudio = !!params.sourceAudio;
    // FFLF takes precedence when both ends are provided. If the caller asks
    // for FFLF (via run_fflf_workflow) but no fflf workflow is configured,
    // fall back to i2v with a warning rather than failing — the start frame
    // is still useful, the end frame just won't be honored.
    const preferredType = hasSource && hasEnd ? "fflf" : hasSource && hasAudio ? "ia2v" : hasSource ? "i2v" : "t2v";
    let workflow = await resolveWorkflow("comfyui", preferredType, params.workflowId);
    if (!workflow && preferredType === "fflf") {
      console.warn(`[comfyui-video] No fflf workflow configured; falling back to i2v (end frame will be ignored)`);
      workflow = await resolveWorkflow("comfyui", "i2v", params.workflowId);
    }

    if (!workflow) {
      return { success: false, error: `No ${preferredType} workflow configured. Upload a workflow in Settings.` };
    }
    if (!workflow.workflowJson) {
      return { success: false, error: "Workflow has no JSON" };
    }

    // Validate required inputs based on the resolved workflow type
    const wfType = workflow.workflowType;
    if ((wfType === "i2v" || wfType === "ia2v" || wfType === "fflf") && !params.startFrame) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type ${wfType} and requires a source image. Provide start_frame (path to an image file, e.g. from generate_image result) or source_clip_id (to extract last frame from an existing clip).`,
      };
    }
    if (wfType === "fflf" && !params.endFrame) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type fflf and requires an end frame. Provide end_frame (path to an image file) alongside start_frame.`,
      };
    }
    if (wfType === "ia2v" && !params.sourceAudio) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type ia2v and requires source audio. Provide source_audio (path to audio file, e.g. from generate_tts or generate_audio result) or source_audio_clip_id.`,
      };
    }

    const baseUrl = workflow.overrideBaseUrl || defaultBaseUrl;
    const result = await executeWorkflow(baseUrl, workflow.workflowJson, {
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      width: params.width,
      height: params.height,
      frames: params.frames,
      sourceImagePath: params.startFrame,
      endImagePath: params.endFrame,
      sourceAudioPath: params.sourceAudio,
      duration: params.audioDuration,
      seed: params.seed,
      cfg: params.cfg,
    }, workflow);

    const metadata = result.executedWorkflow
      ? { executedWorkflow: result.executedWorkflow }
      : undefined;

    if (result.success) {
      const finalFilePath = await applyTrimEndFrames(result.filePath!, workflow.trimEndFrames || 0);
      return { success: true, filePath: finalFilePath, metadata };
    }
    return { success: false, error: result.error, metadata };
  }
}

/**
 * Re-encode the downloaded video without its final `trimEndFrames` frames.
 * Returns the original filename if trimming is disabled or fails — we never
 * want a trim failure to throw away an otherwise-successful generation.
 */
async function applyTrimEndFrames(filename: string, trimEndFrames: number): Promise<string> {
  if (!trimEndFrames || trimEndFrames <= 0) return filename;

  const uploadsDir = getUploadsDir();
  const inputPath = resolve(uploadsDir, filename);
  const ext = filename.split(".").pop() || "mp4";
  const trimmedName = `${newId()}.${ext}`;
  const outputPath = resolve(uploadsDir, trimmedName);

  const trimResult = await trimLastFrames(inputPath, outputPath, trimEndFrames);
  if (!trimResult.success) {
    console.warn(`[comfyui-video] trimLastFrames failed (${trimResult.error}); returning untrimmed video`);
    return filename;
  }

  // Trim succeeded — delete the original so we don't accumulate orphaned files
  // in the uploads dir. A failure here is benign (the new file is what we
  // return), but log it so the leak is visible if it ever happens.
  try { unlinkSync(inputPath); } catch (err) {
    console.warn(`[comfyui-video] failed to unlink pre-trim file ${inputPath}:`, err);
  }
  console.log(`[comfyui-video] trimmed last ${trimEndFrames} frames: ${filename} -> ${trimmedName}`);
  return trimmedName;
}

import type { VideoGeneratorPlugin, VideoGenerationParams, GenerationResult, ConfigSchema } from "./types";
import { getComfyConfig, resolveWorkflow, executeWorkflow } from "../comfyuiClient";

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
    const baseUrl = config.baseUrl || "http://localhost:8188";

    const hasSource = !!params.startFrame;
    const workflowType = hasSource ? "i2v" : "t2v";
    const workflow = await resolveWorkflow("comfyui", workflowType, params.workflowId);

    if (!workflow) {
      return { success: false, error: `No ${workflowType} workflow configured. Upload a workflow in Settings.` };
    }
    if (!workflow.workflowJson) {
      return { success: false, error: "Workflow has no JSON" };
    }

    const result = await executeWorkflow(baseUrl, workflow.workflowJson, {
      prompt: params.prompt,
      width: params.width,
      height: params.height,
      frames: params.frames,
      sourceImagePath: params.startFrame,
      seed: params.seed,
    }, workflow);

    if (result.success) {
      return { success: true, filePath: result.filePath };
    }
    return { success: false, error: result.error };
  }
}

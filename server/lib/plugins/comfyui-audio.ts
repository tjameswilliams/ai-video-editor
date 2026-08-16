import type { AudioGeneratorPlugin, AudioGenerationParams, GenerationResult, ConfigSchema } from "./types";
import { getComfyConfig, resolveWorkflow, executeWorkflow } from "../comfyuiClient";

export class ComfyUIAudioPlugin implements AudioGeneratorPlugin {
  manifest = {
    id: "comfyui-audio",
    name: "ComfyUI Audio Generator",
    version: "1.0.0",
    type: "audio-generator" as const,
    description: "Generate music and audio using ComfyUI workflows (T2M)",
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
    } catch {
      return false;
    }
  }

  async generateAudio(params: AudioGenerationParams): Promise<GenerationResult> {
    const config = await getComfyConfig();
    const defaultBaseUrl = config.baseUrl || "http://localhost:8188";

    const workflow = await resolveWorkflow("comfyui", "t2m", params.workflowId);

    if (!workflow) {
      return { success: false, error: "No t2m (text to music) workflow configured. Upload a workflow in Settings." };
    }
    if (!workflow.workflowJson) {
      return { success: false, error: "Workflow has no JSON" };
    }

    const baseUrl = workflow.overrideBaseUrl || defaultBaseUrl;
    const result = await executeWorkflow(baseUrl, workflow.workflowJson, {
      prompt: params.prompt,
      tags: params.tags,
      lyrics: params.lyrics,
      duration: params.duration,
      seed: params.seed,
      workflowInputs: params.workflowInputs,
    }, workflow);

    // Always carry the workflow identity, even on failure - the chat UI uses it
    // to offer a re-map when the failure is a mapping problem.
    const metadata: Record<string, unknown> = {
      workflowId: workflow.id,
      workflowName: workflow.name,
      ...(result.executedWorkflow ? { executedWorkflow: result.executedWorkflow } : {}),
    };

    if (result.success) {
      return { success: true, filePath: result.filePath, metadata };
    }
    return { success: false, error: result.error, metadata };
  }
}

import type { TTSGeneratorPlugin, TTSGenerationParams, GenerationResult, ConfigSchema } from "./types";
import { getComfyConfig, resolveWorkflow, executeWorkflow } from "../comfyuiClient";
import { getFilePath } from "../video";

export class ComfyUITTSPlugin implements TTSGeneratorPlugin {
  manifest = {
    id: "comfyui-tts",
    name: "ComfyUI TTS Generator",
    version: "1.0.0",
    type: "tts-generator" as const,
    description: "Generate speech from text using ComfyUI TTS workflows with voice cloning",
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

  async generateTTS(params: TTSGenerationParams): Promise<GenerationResult> {
    const config = await getComfyConfig();
    const defaultBaseUrl = config.baseUrl || "http://localhost:8188";

    const workflow = await resolveWorkflow("comfyui", "tts", params.workflowId);

    if (!workflow) {
      return { success: false, error: "No TTS workflow configured. Upload a TTS workflow in Settings." };
    }
    if (!workflow.workflowJson) {
      return { success: false, error: "Workflow has no JSON" };
    }

    // Resolve voice file path if provided
    let voiceFilePath: string | undefined;
    if (params.voiceFile) {
      if (params.voiceFile.startsWith("/api/uploads/")) {
        voiceFilePath = getFilePath(params.voiceFile.replace("/api/uploads/", ""));
      } else if (!params.voiceFile.startsWith("/")) {
        voiceFilePath = getFilePath(params.voiceFile);
      } else {
        voiceFilePath = params.voiceFile;
      }
    }

    const baseUrl = workflow.overrideBaseUrl || defaultBaseUrl;
    const result = await executeWorkflow(baseUrl, workflow.workflowJson, {
      prompt: params.text,
      voiceFilePath,
      seed: params.seed,
      workflowInputs: params.workflowInputs,
    }, workflow);

    // Always carry the workflow identity, even on failure — the chat UI uses it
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

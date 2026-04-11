import type { ToolHandler } from "../types";
import { queryTools } from "./query";
import { clipOpsTools } from "./clipOps";
import { trackOpsTools } from "./trackOps";
import { audioSeparationTools } from "./audioSeparation";
import { generationTools } from "./generation";
import { exportTools } from "./exportTool";
import { markerTools } from "./markers";
import { overlayTools } from "./overlayOps";
import { transcriptionTools } from "./transcription";
import { transitionTools } from "./transitionOps";
import { sceneAnalysisTools } from "./sceneAnalysis";
import { planningTools } from "./planning";
import { assetTools } from "./assets";

const toolRegistry: Record<string, ToolHandler> = {
  ...queryTools,
  ...clipOpsTools,
  ...trackOpsTools,
  ...audioSeparationTools,
  ...generationTools,
  ...exportTools,
  ...markerTools,
  ...overlayTools,
  ...transcriptionTools,
  ...transitionTools,
  ...sceneAnalysisTools,
  ...planningTools,
  ...assetTools,
};

export function getRegisteredToolNames(): string[] {
  return Object.keys(toolRegistry);
}

export async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  projectId: string,
  undoContext?: { groupId: string; seq: number }
): Promise<{ success: boolean; result: unknown }> {
  try {
    const handler = toolRegistry[name];
    if (!handler) {
      return { success: false, result: `Unknown tool: ${name}` };
    }
    return await handler(args, projectId, undoContext);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { success: false, result: message };
  }
}

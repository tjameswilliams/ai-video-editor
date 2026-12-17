import type { ToolHandler } from "../types";
import { queryTools } from "./query";
import { clipOpsTools } from "./clipOps";
import { silenceOpsTools } from "./silenceOps";
import { trackOpsTools } from "./trackOps";
import { audioSeparationTools } from "./audioSeparation";
import { generationTools } from "./generation";
import { exportTools } from "./exportTool";
import { markerTools } from "./markers";
import { overlayTools } from "./overlayOps";
import { infographicTools } from "./infographicOps";
import { customComponentTools } from "./customComponentOps";
import { componentSourceProjectTools } from "./componentSourceProjectOps";
import { mediaInfographicTools } from "./mediaInfographicOps";
import { transcriptionTools } from "./transcription";
import { transitionTools } from "./transitionOps";
import { zoomTools } from "./zoomOps";
import { hotspotTools } from "./hotspotOps";
import { sceneAnalysisTools } from "./sceneAnalysis";
import { planningTools } from "./planning";
import { assetTools } from "./assets";
import { webTools } from "./web";
import { videoWebTools } from "./videoWeb";
import { viewImageTools } from "./viewImage";
import { folderTools } from "./folderOps";
import { comfyDirectTools } from "./comfyDirect";

const toolRegistry: Record<string, ToolHandler> = {
  ...queryTools,
  ...clipOpsTools,
  ...silenceOpsTools,
  ...trackOpsTools,
  ...audioSeparationTools,
  ...generationTools,
  ...exportTools,
  ...markerTools,
  ...overlayTools,
  ...infographicTools,
  ...customComponentTools,
  ...componentSourceProjectTools,
  ...mediaInfographicTools,
  ...transcriptionTools,
  ...transitionTools,
  ...zoomTools,
  ...hotspotTools,
  ...sceneAnalysisTools,
  ...planningTools,
  ...assetTools,
  ...webTools,
  ...videoWebTools,
  ...viewImageTools,
  ...folderTools,
  ...comfyDirectTools,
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

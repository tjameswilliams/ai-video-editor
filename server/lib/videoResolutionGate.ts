import { basename } from "path";
import type { WorkflowInputMap } from "./workflowInputMap";
import { analyzeWorkflow } from "./comfyuiClient";

/**
 * Pre-submit gate for oversized source/reference videos going into a ComfyUI
 * workflow. The graph ingests every frame at the video's native resolution
 * before any internal resize, so feeding a 4K phone clip into a 720p edit
 * workflow multiplies the render time for zero quality gain. The gate resolves
 * the resolution the workflow will actually render at, flags inputs that are
 * much larger, and produces the question the agent must put to the user before
 * the call proceeds (with downscale_source carrying the user's answer).
 */

export interface Resolution {
  width: number;
  height: number;
}

export interface OversizedVideo {
  path: string;
  width: number;
  height: number;
}

/** A video this many times the target's pixel area (or more) is worth asking about. */
export const DOWNSCALE_AREA_RATIO = 1.5;

function asPositiveNumber(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * The resolution the workflow will render at, best effort. Per dimension:
 * agent-supplied width/height params win, then a confirmed map's width/height
 * field (supplied workflow_inputs value, declared default, or the value baked
 * into the target node), then the graph analysis fallback. Null when neither
 * dimension can be determined - the gate then stays out of the way.
 */
export function resolveTargetResolution(opts: {
  map: WorkflowInputMap | null;
  workflowJson: string | null;
  paramWidth?: number;
  paramHeight?: number;
  workflowInputs?: Record<string, unknown>;
}): Resolution | null {
  const { map, workflowJson, workflowInputs } = opts;

  let nodes: Record<string, { inputs?: Record<string, unknown> }> | null = null;
  if (workflowJson) {
    try { nodes = JSON.parse(workflowJson); } catch { nodes = null; }
  }

  const fromMap = (role: "width" | "height"): number | null => {
    const field = map?.fields.find((f) => f.role === role && f.requirement !== "never");
    if (!field) return null;
    const supplied = asPositiveNumber(workflowInputs?.[field.key]);
    if (supplied) return supplied;
    const dflt = asPositiveNumber(field.default);
    if (dflt) return dflt;
    const target = field.targets[0];
    if (target && nodes) {
      return asPositiveNumber(nodes[target.nodeId]?.inputs?.[target.input]);
    }
    return null;
  };

  let analysis: { width: number | null; height: number | null } | null = null;
  const fromAnalysis = (role: "width" | "height"): number | null => {
    if (!workflowJson) return null;
    if (!analysis) {
      try { analysis = analyzeWorkflow(workflowJson); } catch { analysis = { width: null, height: null }; }
    }
    return asPositiveNumber(analysis[role]);
  };

  const width = asPositiveNumber(opts.paramWidth) ?? fromMap("width") ?? fromAnalysis("width");
  const height = asPositiveNumber(opts.paramHeight) ?? fromMap("height") ?? fromAnalysis("height");
  if (!width || !height) return null;
  return { width, height };
}

/** True when the video's pixel area is at least DOWNSCALE_AREA_RATIO times the target's. */
export function needsDownscale(video: Resolution, target: Resolution): boolean {
  return video.width * video.height >= DOWNSCALE_AREA_RATIO * target.width * target.height;
}

/**
 * The box an oversized video should be scaled to fit, orientation-aware: a
 * portrait source fits the target's dimensions swapped, so a 1080x1920 phone
 * clip aimed at a 1280x720 workflow scales to fit 720x1280 rather than being
 * crushed into a landscape box.
 */
export function downscaleBoxFor(video: Resolution, target: Resolution): Resolution {
  const lo = Math.min(target.width, target.height);
  const hi = Math.max(target.width, target.height);
  return video.width >= video.height ? { width: hi, height: lo } : { width: lo, height: hi };
}

/**
 * The refusal message that makes the agent put the choice to the user. It names
 * the mismatch, the cost, and the exact parameter to carry the answer back.
 */
export function buildDownscaleQuestion(
  oversized: OversizedVideo[],
  target: Resolution,
  workflowName: string,
): string {
  const list = oversized
    .map((o) => `${basename(o.path)} (${o.width}x${o.height})`)
    .join(", ");
  return (
    `Resolution check: ${list} is much larger than workflow "${workflowName}" renders at (${target.width}x${target.height}). ` +
    `Sending it at native resolution can make ComfyUI take several times longer for no quality gain. ` +
    `ASK THE USER whether to downscale the video to the workflow's resolution first - do not decide for them. ` +
    `Then call generate_video again with the SAME arguments plus downscale_source: true (downscale first, usually the right choice) ` +
    `or downscale_source: false (send at native resolution anyway).`
  );
}

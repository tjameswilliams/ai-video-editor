/**
 * Sub-agents: focused, delegatable loops the main orchestrating agent can hand
 * an attention-heavy task off to, so the main thread stays on planning and
 * coordination. Delegation is BLOCKING — the orchestrator's tool call awaits the
 * sub-agent and gets back a summary — so results (e.g. an infographic's overlay
 * id) are available inline. Parallelism across projects comes for free from the
 * detached run registry, not from within a single turn.
 *
 * Three sub-agents, gated as a group by `subAgentsEnabled` (see llm.ts):
 *   - delegate_infographic → the existing create_custom_infographic authoring
 *     loop (already runs server-side under the authoring LLM config, so it never
 *     pollutes the orchestrator's context).
 *   - delegate_generation  → expands a brief into detailed generation prompts and
 *     runs the ComfyUI generation tools under the gen-prompt sub-agent config.
 *   - delegate_analysis    → read-only scene/transcript analysis under the
 *     analysis sub-agent config, reporting a concise summary back.
 */

import { getToolDefinitions, streamChat, getSubAgentConfigOverride } from "./llm";
import { runAgenticLoop, type SSEController } from "./agenticSSE";
import { executeToolCall } from "./toolExecutor";
import { loadAttachedStyleguides, renderStyleguidesForSubAgent } from "./styleguideContext";

type UndoCtx = { groupId: string; seq: number };
interface ToolResult { success: boolean; result: unknown }

/**
 * Forwards a sub-agent's live events up to the orchestrator's run so the UI can
 * render a nested, streaming transcript of the delegated work. The orchestrator
 * wraps each payload as a `subagent_event` keyed by the delegate's tool-call id
 * (see projectAgentLoop). Live-only: these are buffered/replayed but never
 * persisted, so a reloaded conversation shows just the final summary chip.
 */
type SubAgentEmit = (payload: Record<string, unknown>) => void;

const DELEGATE_TOOL_NAMES = new Set([
  "delegate_infographic",
  "delegate_generation",
  "delegate_analysis",
]);

export function isDelegateTool(name: string): boolean {
  return DELEGATE_TOOL_NAMES.has(name);
}

/** Tool schemas for the orchestrator, added to its toolset only when enabled. */
export function getDelegateToolDefinitions() {
  return [
    {
      type: "function" as const,
      function: {
        name: "delegate_infographic",
        description:
          "Delegate authoring of ONE bespoke Remotion motion-graphic to the infographic sub-agent. It generates, validates, compiles and smoke-renders the component under its own model, then places an overlay on the timeline and reports back the overlay id. Use this instead of hand-authoring components — it keeps your context clean. Give a self-contained brief.",
        parameters: {
          type: "object",
          properties: {
            brief: { type: "string", description: "Self-contained description of the motion graphic: content, style, and animation." },
            start_time: { type: "number", description: "Overlay start time in seconds (default 0)." },
            end_time: { type: "number", description: "Overlay end time in seconds (default start+4)." },
            style_hints: { type: "string", description: "Optional palette/typography/brand hints." },
            use_vision_review: { type: "boolean", description: "Let the sub-agent view the render and self-correct once (slower, higher quality)." },
          },
          required: ["brief"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delegate_generation",
        description:
          "Delegate a media-generation task to the generation sub-agent. It expands your short brief into detailed prompt(s) and runs the appropriate ComfyUI workflow (image/video/tts/audio) under its own model, then reports the resulting asset(s). Use for prompt-heavy generation so you don't have to craft the full diffusion prompt yourself.",
        parameters: {
          type: "object",
          properties: {
            brief: { type: "string", description: "What to generate and any constraints (subject, style, mood, duration, aspect)." },
            kind: { type: "string", enum: ["image", "video", "tts", "audio"], description: "Media type to produce." },
          },
          required: ["brief"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "delegate_analysis",
        description:
          "Delegate a footage/transcript analysis task to the read-only analysis sub-agent (scene detection, frame descriptions, transcript search). It investigates under its own model and reports a concise summary, keeping the raw churn out of your context.",
        parameters: {
          type: "object",
          properties: {
            brief: { type: "string", description: "The question to answer or the analysis to perform over the project's footage/transcripts." },
          },
          required: ["brief"],
        },
      },
    },
  ];
}

// Restricted toolsets — each sub-agent sees ONLY the tools its task needs, so
// its context isn't diluted with irrelevant schemas it might mis-fire. Names
// mirror the tool-bucket groupings in toolBuckets.ts.
//
// Generation: inspect existing assets + run the media-generation workflows. No
// timeline-editing tools (the orchestrator places the returned asset) and no
// infographic tools (that's delegate_infographic's job).
const GENERATION_SUBAGENT_TOOLS = [
  "list_assets", "search_assets", "search_assets_semantic", "get_asset_info",
  "generate_image", "generate_video", "generate_tts", "generate_audio",
  "run_fflf_workflow", "extract_last_frame",
];

const ANALYSIS_SUBAGENT_TOOLS = [
  "get_project_status", "get_timeline_overview", "get_clip_info",
  "list_assets", "get_asset_info",
  "analyze_scenes", "get_scene_descriptions", "search_scenes",
  "describe_frame_at", "describe_asset_frame", "describe_last_frame", "view_image",
  "search_transcription", "search_transcript_semantic",
];

function pickTools(names: string[]) {
  const set = new Set(names);
  return getToolDefinitions().filter((t: any) => set.has(t?.function?.name));
}

/**
 * Run a focused agentic loop to completion and return its final narration as a
 * summary. A silent SSE controller captures streamed content but drops it on
 * each new tool round, so only the final turn's answer survives as the summary.
 */
async function runScopedSubAgent(opts: {
  systemPrompt: string;
  brief: string;
  toolNames: string[];
  projectId: string;
  configPrefix: string;
  undo: UndoCtx;
  label: string;
  emit?: SubAgentEmit;
}): Promise<ToolResult> {
  const tools = pickTools(opts.toolNames);
  const override = await getSubAgentConfigOverride(opts.configPrefix);

  const conversation = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: opts.brief },
  ];

  let finalText = "";
  const sse: SSEController = {
    send(event, data) {
      const text = String((data as Record<string, unknown> | undefined)?.text ?? "");
      if (event === "content") finalText += text;
      // A new tool round means the model isn't done — keep only the last turn's
      // narration as the summary handed back to the orchestrator.
      else if (event === "tool_call_result") finalText = "";
      // Mirror the sub-agent's activity up to the parent run for the live UI.
      if (opts.emit) {
        if (event === "content") opts.emit({ kind: "content", text });
        else if (event === "thinking") opts.emit({ kind: "thinking", text });
        else if (event === "tool_call_result") {
          const d = (data ?? {}) as Record<string, unknown>;
          opts.emit({ kind: "tool_call_result", toolCallId: d.toolCallId, name: d.name, args: d.args, result: d.result, success: d.success });
        }
      }
    },
    isClosed: () => false,
  };

  opts.emit?.({ kind: "start", agent: opts.label });
  let seq = opts.undo.seq;
  try {
    await runAgenticLoop(sse, {
      conversation,
      tools,
      callLLM: (conv, t) => streamChat(conv as any, t as any, override),
      executeTool: (name, args) => executeToolCall(name, args, opts.projectId, { groupId: opts.undo.groupId, seq: seq++ }),
      maxTurns: 30,
    });
  } catch (err) {
    opts.emit?.({ kind: "end", status: "error" });
    return { success: false, result: { error: `${opts.label} sub-agent failed: ${(err as Error).message}` } };
  }

  opts.emit?.({ kind: "end", status: "done" });
  return { success: true, result: { summary: finalText.trim() || `${opts.label} sub-agent finished (no summary produced).` } };
}

const GENERATION_SYSTEM = `You are a MEDIA GENERATION sub-agent for a video editor. An orchestrating agent delegated ONE generation task to you with the brief below.
- Expand the brief into a COMPLETE, detailed generation prompt (subject, composition, style, lighting, mood; for video also motion; for tts the exact text and voice).
- Pick and run the right generation tool (generate_image / generate_video / generate_tts / generate_audio / run_fflf_workflow). Inspect existing assets first if that helps.
- When done, reply with a SHORT summary: what you generated and the resulting asset id(s). Do not ask the orchestrator questions — make sensible choices from the brief.`;

const ANALYSIS_SYSTEM = `You are a READ-ONLY ANALYSIS sub-agent for a video editor. An orchestrating agent delegated an investigation to you with the brief below.
- Use the scene/transcript/asset inspection tools to answer the brief. You cannot modify the timeline.
- Be efficient: gather only what the brief needs.
- When done, reply with a CONCISE summary of your findings (timestamps, scene descriptions, or transcript matches as relevant). Do not ask the orchestrator questions.`;

/**
 * Execute a delegate_* tool. Called from the project loop's tool dispatch when
 * subAgentsEnabled. Blocking: returns the sub-agent's result to the orchestrator.
 */
export async function runDelegateTool(
  name: string,
  args: Record<string, unknown>,
  projectId: string | null,
  undo: UndoCtx,
  emit?: SubAgentEmit,
): Promise<ToolResult> {
  if (!projectId) return { success: false, result: "Delegation requires an active project." };

  if (name === "delegate_infographic") {
    const brief = (args.brief as string | undefined)?.trim();
    if (!brief) return { success: false, result: "delegate_infographic requires a 'brief'." };
    // Hand the sub-agent the project's brand styleguides. The authoring loop
    // runs in its own fresh context and would otherwise only see the brief's
    // style_hints — so merge the styleguide rules in alongside them.
    const styleContext = renderStyleguidesForSubAgent(await loadAttachedStyleguides(projectId));
    const userHints = (args.style_hints as string | undefined)?.trim();
    const mergedHints = [userHints, styleContext.trim()].filter(Boolean).join("\n\n");
    // Reuse the proven authoring path — it already runs the codegen loop under
    // the authoring LLM config and inserts the overlay — then wrap its structured
    // result in a readable summary (keeping the ids the orchestrator needs).
    const result = await executeToolCall(
      "create_custom_infographic",
      { ...args, ...(mergedHints ? { style_hints: mergedHints } : {}) },
      projectId,
      undo,
    );
    return summarizeInfographicResult(result);
  }

  if (name === "delegate_generation") {
    const brief = (args.brief as string | undefined)?.trim();
    if (!brief) return { success: false, result: "delegate_generation requires a 'brief'." };
    const kindHint = typeof args.kind === "string" ? `\n\nRequested media type: ${args.kind}.` : "";
    // Append the brand styleguides so generated media stays on-style — the
    // sub-agent can't see the orchestrator's system prompt where they live.
    const styleContext = renderStyleguidesForSubAgent(await loadAttachedStyleguides(projectId));
    return runScopedSubAgent({
      systemPrompt: GENERATION_SYSTEM + styleContext,
      brief: brief + kindHint,
      toolNames: GENERATION_SUBAGENT_TOOLS,
      projectId,
      configPrefix: "genPrompt",
      undo,
      label: "generation",
      emit,
    });
  }

  if (name === "delegate_analysis") {
    const brief = (args.brief as string | undefined)?.trim();
    if (!brief) return { success: false, result: "delegate_analysis requires a 'brief'." };
    return runScopedSubAgent({
      systemPrompt: ANALYSIS_SYSTEM,
      brief,
      toolNames: ANALYSIS_SUBAGENT_TOOLS,
      projectId,
      configPrefix: "analysis",
      undo,
      label: "analysis",
      emit,
    });
  }

  return { success: false, result: `Unknown delegate tool: ${name}` };
}

/**
 * Turn create_custom_infographic's structured return into a readable summary for
 * the orchestrator — so delegate_infographic reports "what was done" like the
 * other delegate tools do — while KEEPING the ids the orchestrator needs to
 * reference or adjust the overlay afterwards.
 */
function summarizeInfographicResult(res: ToolResult): ToolResult {
  const r = res.result as Record<string, unknown> | string | undefined;
  if (!res.success || !r || typeof r !== "object") {
    const err = typeof r === "string" ? r : "unknown error";
    return { success: false, result: { summary: `Infographic sub-agent failed: ${err}` } };
  }
  const { overlayId, trackId, componentId, attempts, rerouted } = r as {
    overlayId?: string; trackId?: string; componentId?: string; attempts?: number; rerouted?: string;
  };
  const attemptPart = typeof attempts === "number" && attempts > 1 ? ` after ${attempts} attempts` : "";
  const reroutePart = rerouted ? ` (note: ${rerouted})` : "";
  const summary =
    `Authored a custom infographic and placed it as overlay ${overlayId} on track ${trackId}${attemptPart}${reroutePart}. ` +
    `Adjust it via update_overlay / set_overlay_animation with overlayId="${overlayId}".`;
  return { success: true, result: { summary, overlayId, trackId, componentId, attempts, ...(rerouted ? { rerouted } : {}) } };
}

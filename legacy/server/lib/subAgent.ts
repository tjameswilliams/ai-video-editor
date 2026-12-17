/**
 * Sub-agents: focused, delegatable loops the main orchestrating agent can hand
 * an attention-heavy task off to, so the main thread stays on planning and
 * coordination. Delegation is BLOCKING - the orchestrator's tool call awaits the
 * sub-agent and gets back a summary - so results (e.g. an infographic's overlay
 * id) are available inline. Parallelism across projects comes for free from the
 * detached run registry, not from within a single turn.
 *
 * Four sub-agents, gated as a group by `subAgentsEnabled` (see llm.ts):
 *   - delegate_infographic → the existing create_custom_infographic authoring
 *     loop (already runs server-side under the authoring LLM config, so it never
 *     pollutes the orchestrator's context).
 *   - delegate_generation  → expands a brief into detailed generation prompts and
 *     runs the ComfyUI generation tools under the gen-prompt sub-agent config.
 *   - delegate_analysis    → read-only scene/transcript analysis under the
 *     analysis sub-agent config, reporting a concise summary back.
 *   - delegate_clip_hunt   → web-searches for footage of someone saying X, reads
 *     subtitles to locate the moment, downloads just that span, and drops
 *     candidates on a "🔎 Clip Review" track for the user to triage.
 */

import { getToolDefinitions, streamChat, getSubAgentConfigOverride, getCustomSystemPrompt } from "./llm";
import { runAgenticLoop, type SSEController } from "./agenticSSE";
import { executeToolCall } from "./toolExecutor";
import { runWithToolSignal } from "./toolCancellation";
import { loadAttachedStyleguides, renderStyleguidesForSubAgent } from "./styleguideContext";
import { getR2VCapacity, renderR2VGuide } from "./r2vPromptGuide";
import { getComfyDisabledWorkflowIds } from "./comfyuiClient";
import {
  createFailureTracker, failureScope, rememberFailures, renderKnownIssues, delegationAdvice,
} from "./delegationMemory";
import { db, schema } from "../db/client";
import { eq, and } from "drizzle-orm";
import { newId } from "./nanoid";

const REVIEW_TRACK_NAME = "🔎 Clip Review";

/**
 * Find-or-create the shared track that clip-hunt candidates land on for the user
 * to triage. Kept as a normal video track so survivors can be dragged/arranged
 * (e.g. into a quadrant) afterward. Returns the track id.
 */
async function ensureReviewTrack(projectId: string): Promise<string> {
  const existing = await db.select().from(schema.tracks).where(
    and(eq(schema.tracks.projectId, projectId), eq(schema.tracks.name, REVIEW_TRACK_NAME)),
  );
  if (existing.length > 0) return existing[0].id;
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.tracks).values({
    id,
    projectId,
    name: REVIEW_TRACK_NAME,
    type: "video",
    order: 0,
    color: "#f59e0b",
    reactionSource: 1,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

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
  "delegate_clip_hunt",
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
          "Delegate authoring of ONE bespoke Remotion motion-graphic to the infographic sub-agent. It generates, validates, compiles and smoke-renders the component under its own model, then places an overlay on the timeline and reports back the overlay id. Use this instead of hand-authoring components - it keeps your context clean. Give a self-contained brief.",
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
            brief: { type: "string", description: "What to generate and any constraints (subject, style, mood, duration, aspect). For task 'edit' or 'continue', name the clip/asset being edited or continued - the sub-agent cannot see this conversation." },
            kind: { type: "string", enum: ["image", "video", "tts", "audio"], description: "Media type to produce." },
            task: { type: "string", enum: ["assemble", "edit", "continue"], description: "Video-only r2v intent: 'edit' modifies an existing clip while keeping its performance ([video editing]), 'continue' extends one past its ending ([video continuation]), 'assemble' builds a new clip from references. The sub-agent receives only that task's prompt guidance. Omit for non-video briefs or when unsure." },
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
    {
      type: "function" as const,
      function: {
        name: "delegate_clip_hunt",
        description:
          "Delegate 'find real footage of someone saying something' to the clip-hunt sub-agent. It web-searches for videos, reads their subtitles to locate the exact moment, downloads just that span, and places the candidates on a '🔎 Clip Review' track for the user to keep or discard - reporting back what it placed. It downloads whole transcripts and video, so this keeps that churn out of your context. Call it ONCE PER SUBJECT (e.g. one call for Elon Musk, one for Dario Amodei) so each hunt stays focused.",
        parameters: {
          type: "object",
          properties: {
            subject: { type: "string", description: "The person or source to find on camera (e.g. 'Elon Musk')." },
            quote: { type: "string", description: "What they should be saying - the claim/topic to match (e.g. 'AI will end the need for software engineers'). Paraphrase is fine." },
            max_candidates: { type: "number", description: "How many clips to place for this subject (default 2)." },
            notes: { type: "string", description: "Optional extra guidance (preferred sources, recency, context to avoid, etc.)." },
          },
          required: ["subject", "quote"],
        },
      },
    },
  ];
}

// Restricted toolsets - each sub-agent sees ONLY the tools its task needs, so
// its context isn't diluted with irrelevant schemas it might mis-fire. Names
// mirror the tool-bucket groupings in toolBuckets.ts.
//
// Generation: inspect existing assets + run the media-generation workflows. No
// timeline-editing tools (the orchestrator places the returned asset) and no
// infographic tools (that's delegate_infographic's job).
const GENERATION_SUBAGENT_TOOLS = [
  "list_assets", "search_assets", "search_assets_semantic", "get_asset_info",
  "generate_image", "generate_video", "generate_tts", "generate_audio",
  "run_fflf_workflow", "extract_last_frame", "slice_video_tail",
  "load_workflow_skill",
];

/**
 * The enabled-workflow list for the generation sub-agent, which cannot see the
 * orchestrator's system prompt. One line per workflow with the "when to use"
 * half of its skill; the full prompting guide is loaded on demand.
 */
async function renderWorkflowsForSubAgent(): Promise<string> {
  const disabled = await getComfyDisabledWorkflowIds();
  const all: Array<typeof schema.workflows.$inferSelect> = await db.select().from(schema.workflows);
  const rows = all.filter((w) => !disabled.has(w.id));
  if (rows.length === 0) return "";
  const lines = rows.map((w) => {
    const flags = [w.workflowType, w.isDefault === 1 ? "default" : null, w.promptGuide?.trim() ? "has prompting skill" : null]
      .filter(Boolean).join(", ");
    const use = (w.usageNotes || w.description || "").trim().replace(/\s+/g, " ");
    return `- "${w.name}" (ID: ${w.id}; ${flags})${use ? ` USE: ${use}` : ""}`;
  });
  return `\n\nAVAILABLE GENERATION WORKFLOWS:\n${lines.join("\n")}` +
    `\nPass workflow_id to pick one. Before writing the first prompt for a workflow marked "has prompting skill", call load_workflow_skill(workflow_id) and write the prompt the way the skill says: models differ sharply in how they want to be prompted. The skill also lists the workflow's mapped workflow_inputs.`;
}

const ANALYSIS_SUBAGENT_TOOLS = [
  "get_project_status", "get_timeline_overview", "get_clip_info",
  "list_assets", "get_asset_info",
  "analyze_scenes", "get_scene_descriptions", "search_scenes",
  "describe_frame_at", "describe_asset_frame", "describe_last_frame", "view_image",
  "search_transcription", "search_transcript_semantic",
];

// Clip hunt: research the web, read subtitles, download the needed span, and
// place candidates on the review track. Timeline reach is intentionally narrow -
// add_clip (onto the review track) + add_marker to annotate. It does NOT touch
// the user's existing tracks or arrange layouts; that's the orchestrator's job.
const CLIP_HUNT_SUBAGENT_TOOLS = [
  "web_search", "fetch_webpage",
  "fetch_video_subtitles", "download_video", "transcribe_media_file",
  "get_timeline_overview", "add_clip", "trim_clip", "add_marker",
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
  /** Aborts this sub-agent: the loop stops between steps, and signal-aware
   *  tools (ComfyUI generations) are interrupted mid-flight. */
  signal?: AbortSignal;
}): Promise<ToolResult> {
  const tools = pickTools(opts.toolNames);
  const override = await getSubAgentConfigOverride(opts.configPrefix);
  const scope = failureScope(opts.projectId, opts.label);

  const conversation = [
    { role: "system", content: opts.systemPrompt },
    { role: "user", content: opts.brief + renderKnownIssues(scope) },
  ];

  // Per-tool outcome for this run: did it ever fail, and did it end up working?
  const tracker = createFailureTracker();

  let finalText = "";
  // Cancelling the sub-agent must also stop the in-flight LLM read, not just
  // break between turns - consumeLLMStream hands us its reader for that.
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  opts.signal?.addEventListener("abort", () => { activeReader?.cancel().catch(() => {}); }, { once: true });
  const sse: SSEController & { setActiveReader(r: ReadableStreamDefaultReader<Uint8Array> | null): void } = {
    send(event, data) {
      const text = String((data as Record<string, unknown> | undefined)?.text ?? "");
      if (event === "content") finalText += text;
      // A new tool round means the model isn't done - keep only the last turn's
      // narration as the summary handed back to the orchestrator.
      else if (event === "tool_call_result") finalText = "";
      // Mirror the sub-agent's activity up to the parent run for the live UI.
      if (opts.emit) {
        if (event === "content") opts.emit({ kind: "content", text });
        else if (event === "thinking") opts.emit({ kind: "thinking", text });
        else if (event === "tool_call_start") {
          const d = (data ?? {}) as Record<string, unknown>;
          opts.emit({ kind: "tool_call_start", toolCallId: d.toolCallId, name: d.name, cancellable: d.cancellable });
        } else if (event === "tool_call_result") {
          const d = (data ?? {}) as Record<string, unknown>;
          opts.emit({ kind: "tool_call_result", toolCallId: d.toolCallId, name: d.name, args: d.args, result: d.result, success: d.success });
        }
      }
    },
    isClosed: () => opts.signal?.aborted ?? false,
    setActiveReader(r) { activeReader = r; },
  };

  opts.emit?.({ kind: "start", agent: opts.label });
  let seq = opts.undo.seq;

  const runTool = async (name: string, args: Record<string, unknown>) => {
    const exec = () => executeToolCall(name, args, opts.projectId, { groupId: opts.undo.groupId, seq: seq++ });
    // The delegate's signal rides along as ambient context, so a cancel
    // interrupts a ComfyUI generation this sub-agent is waiting on.
    const res = opts.signal ? await runWithToolSignal(opts.signal, exec) : await exec();
    tracker.record(name, res);
    return res;
  };

  const cancelledResult = (): ToolResult => {
    rememberFailures(scope, tracker.failures());
    opts.emit?.({ kind: "end", status: "cancelled" });
    return {
      success: false,
      result: {
        cancelled: true,
        summary: `The ${opts.label} sub-agent was cancelled by the user before finishing. Do not retry unless the user asks.`,
      },
    };
  };

  try {
    await runAgenticLoop(sse, {
      conversation,
      tools,
      callLLM: (conv, t) => streamChat(conv as any, t as any, override),
      executeTool: runTool,
      maxTurns: 30,
    });
  } catch (err) {
    if (opts.signal?.aborted) return cancelledResult();
    const failures = tracker.failures();
    rememberFailures(scope, failures);
    opts.emit?.({ kind: "end", status: "error" });
    return {
      success: false,
      result: {
        error: `${opts.label} sub-agent failed: ${(err as Error).message}`,
        ...(failures.length ? { toolFailures: failures, ...delegationAdvice(failures) } : {}),
      },
    };
  }

  if (opts.signal?.aborted) return cancelledResult();

  const failures = tracker.failures();
  rememberFailures(scope, failures);
  opts.emit?.({ kind: "end", status: "done" });
  return {
    success: true,
    result: {
      summary: finalText.trim() || `${opts.label} sub-agent finished (no summary produced).`,
      ...(failures.length ? { toolFailures: failures, ...delegationAdvice(failures) } : {}),
    },
  };
}

const GENERATION_SYSTEM = `You are a MEDIA GENERATION sub-agent for a video editor. An orchestrating agent delegated ONE generation task to you with the brief below.
- Expand the brief into a COMPLETE, detailed generation prompt (subject, composition, style, lighting, mood; for video also motion; for tts the exact text and voice).
- Pick and run the right generation tool (generate_image / generate_video / generate_tts / generate_audio / run_fflf_workflow). Inspect existing assets first if that helps.

WHERE A VIDEO CLIP'S SOUND COMES FROM - check the workflow list before assuming:
- If a t2va / i2va workflow is available, that model GENERATES ITS OWN synchronized audio. Call generate_video with with_audio=true and write the sound INTO the prompt: the dialogue verbatim, the sound effects, the ambience, the music. Then you are DONE - do not call generate_tts or generate_audio for that clip. It already has an audio track, and adding another one double-tracks it against its own dialogue.
- If the workflow is ia2v, the audio is an INPUT: create or locate the track first, pass it as source_audio / source_audio_clip_id, and keep the prompt purely visual.
- If the workflow is t2v / i2v, the clip is SILENT. Generate any needed sound separately - that's the normal flow, and the orchestrator places it on its own track.
- The generate_video result tells you which happened: an \`embeddedAudio: true\` field means the clip already has sound. Trust it over your expectations, and say so in your summary so the orchestrator doesn't add a redundant track.

REFERENCE-TO-VIDEO (r2v) - when the workflow list offers one, CHOOSING THE REFERENCES IS THE JOB:
- An r2v workflow conditions on a SET of images you pick, which is how a sequence keeps the same character, wardrobe, set and style from shot to shot. It also generates its own audio (treat it like i2va for sound).
- Before generating, LOOK AT THE LIBRARY. Call list_assets, and search_assets_semantic with the subject of the brief, to find images that already establish anything this shot reuses - the character's face, a costume, a prop, the location, the visual style. Use view_image / get_asset_info when a filename alone doesn't tell you whether a candidate actually shows what you need.
- Pass what you found as reference_images, MOST IMPORTANT FIRST - the order you choose becomes the <Picture N> numbering your prompt has to write against.
- Be selective. Slots you don't fill are REMOVED from the workflow, so nothing is lost by passing fewer; but every irrelevant image you do pass is conditioning the model against your own prompt. Two or three deliberate references beat six vaguely-related ones.
- reference_audio is optional and cannot be used without at least one visual reference. Set it only when the brief asks for a specific voice or musical character to be carried over - it is NOT a lip-sync track.
- THE VIDEO SLOT (reference_videos) does three different jobs - declare which with generate_video's task parameter (only when the workflow's INPUTS declare a video-reference field):
  · EDIT (task:"edit"): the brief wants an existing clip CHANGED while its performance, composition and rhythm survive (swap a background, restyle, replace a prop). Pass the WHOLE clip - source_video_clip_id for a timeline clip, or its file in reference_videos - never a tail slice, and write the prompt in the [video editing] format: the change in detailed_description, the keep-list in retention_analysis.
  · CONTINUE (task:"continue"): the brief says a shot continues from an earlier clip (same take, seamless cut, "picks up where X ends"). Call slice_video_tail on that clip's asset (last ~10 frames) and pass the returned filePath in reference_videos - it becomes <Video 1>. Define it as the camera/motion anchor and open the action mid-motion from its last frame ([video continuation]).
  · MOTION/CAMERA reference (no task): a short clip whose movement the new shot should echo without editing or continuing it.
- If generate_video refuses because a source/reference video is much larger than the workflow's render resolution: you cannot ask the user from here, so retry once with downscale_source: true (downscaling is the sensible default) and state in your summary that the source was downscaled to the workflow resolution.
- If the brief names no reusable subject and the library has nothing relevant, generate the reference image first with generate_image and pass that, or just use a plain t2v/i2v workflow. Do not pad the reference list to fill slots.
- Then write the prompt in the r2v format described at the end of these instructions. It is a six-section document, not a sentence.

- When done, reply with a SHORT summary: what you generated and the resulting asset id(s). If the video carries its own audio, state that explicitly. Do not ask the orchestrator questions - make sensible choices from the brief.
- If a tool FAILED, say so in the summary and say what you did about it: what you changed to get it working, or - if you could not - what remains broken and what would unblock it. A summary that only reports the happy path sends the orchestrator straight into the same wall on its next delegation. Read the error before retrying: repeating an identical failing call never helps.`;

const ANALYSIS_SYSTEM = `You are a READ-ONLY ANALYSIS sub-agent for a video editor. An orchestrating agent delegated an investigation to you with the brief below.
- Use the scene/transcript/asset inspection tools to answer the brief. You cannot modify the timeline.
- Be efficient: gather only what the brief needs.
- When done, reply with a CONCISE summary of your findings (timestamps, scene descriptions, or transcript matches as relevant). Do not ask the orchestrator questions.`;

const CLIP_HUNT_SYSTEM = `You are a CLIP HUNT sub-agent for a video editor. An orchestrating agent asked you to find REAL footage of a specific person saying a specific thing, cut to the exact moment, and place candidates on the review track for the user to triage.

TARGET: put "{SUBJECT}" on screen saying (in substance): "{QUOTE}". Place up to {MAX} candidate clip(s).
REVIEW TRACK: place every clip on track id "{REVIEW_TRACK_ID}" (the "🔎 Clip Review" track). Never add to any other track.

WORKFLOW - download the least, in this order:
1. web_search for the specific moment (try quotes, "interview", "podcast", event names). Collect a few promising VIDEO page URLs (YouTube, X/Twitter, Vimeo, news, etc.).
2. For each candidate, call fetch_video_subtitles FIRST. This reads the captions WITHOUT downloading the video. Scan the timestamped transcript for the target quote.
   - If the quote is there: note the start/end seconds of the moment (add ~1s of padding before and ~1.5s after so the sentence isn't clipped).
   - If the video has NO subtitles and it looks very promising: fall back to download_video (full), then transcribe_media_file on the returned filePath, then find the span. Use this lane sparingly - it is slow.
3. download_video(url, start_time, end_time, description) to fetch JUST that span. Set description to the subject + the exact words said. (In the no-subtitle lane you already have the full file; instead add_clip it, then trim_clip to the located span.)
4. add_clip(file_path=<the filePath from download_video>, track_id="{REVIEW_TRACK_ID}", offset=<append after existing review clips>). Call get_timeline_overview once up front to see where the review track already ends, and append each new clip after the previous one with a ~1s gap so they don't overlap.
5. add_marker at that clip's offset labeled: "{SUBJECT} - "<short quote>" (<source domain>)" so the user can scan and keep/kill fast.

RULES:
- You are placing CANDIDATES for a human to review - do NOT silently discard borderline matches. If the words clearly match, place it and note your confidence. Do not verify the face on screen; the user does that.
- Reject only clear mismatches: someone ELSE quoting the subject, satire/impersonation, or the wrong claim. Prefer the subject speaking in first person.
- Respect max_candidates; stop once you've placed that many good clips. If you cannot find any, that's a valid outcome - say so.
- Do not ask the orchestrator questions. Make sensible choices.

When done, reply with a SHORT summary: for each clip placed - the subject, the quote, the source URL, the span, its offset on the review track, and your confidence. If you found nothing, say what you tried.`;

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
  signal?: AbortSignal,
): Promise<ToolResult> {
  if (!projectId) return { success: false, result: "Delegation requires an active project." };

  if (name === "delegate_infographic") {
    const brief = (args.brief as string | undefined)?.trim();
    if (!brief) return { success: false, result: "delegate_infographic requires a 'brief'." };
    // Hand the sub-agent the project's brand styleguides. The authoring loop
    // runs in its own fresh context and would otherwise only see the brief's
    // style_hints - so merge the styleguide rules in alongside them.
    const styleContext = renderStyleguidesForSubAgent(await loadAttachedStyleguides(projectId));
    const userHints = (args.style_hints as string | undefined)?.trim();
    const mergedHints = [userHints, styleContext.trim()].filter(Boolean).join("\n\n");
    // Reuse the proven authoring path - it already runs the codegen loop under
    // the authoring LLM config and inserts the overlay - then wrap its structured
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
    // Append the brand styleguides so generated media stays on-style - the
    // sub-agent can't see the orchestrator's system prompt where they live.
    const styleContext = renderStyleguidesForSubAgent(await loadAttachedStyleguides(projectId));
    const customSystem = await getCustomSystemPrompt("genPrompt");
    // The r2v prompt FORMAT is large, so it is appended only when it can pay
    // for itself: a mapped reference-to-video workflow exists, AND this brief
    // isn't explicitly for some other medium. A TTS brief has no use for two
    // thousand tokens of video-reference formatting. An absent `kind` still
    // gets it - the sub-agent may well decide the brief calls for video.
    // It rides along even with a custom system prompt: it is a fact about how
    // the model parses prompts, not a stylistic preference to be overridden.
    const mediumRulesOutVideo = args.kind === "image" || args.kind === "tts" || args.kind === "audio";
    const r2vCapacity = mediumRulesOutVideo ? null : await getR2VCapacity();
    // A declared task narrows the guide to that task's video-slot rules - the
    // sub-agent editing a clip has no use for the continuation recipe, and
    // vice versa. Undeclared gets all of them plus the decision framework.
    const task = args.task === "assemble" || args.task === "edit" || args.task === "continue" ? args.task : undefined;
    const r2vGuide = r2vCapacity ? `\n\n${renderR2VGuide(r2vCapacity, task)}` : "";
    const taskHint = task ? `\n\nGeneration task: ${task}. Pass task: "${task}" to generate_video and follow that task's r2v prompt format.` : "";
    return runScopedSubAgent({
      systemPrompt: (customSystem ?? GENERATION_SYSTEM) + (await renderWorkflowsForSubAgent()) + styleContext + r2vGuide,
      brief: brief + kindHint + taskHint,
      toolNames: GENERATION_SUBAGENT_TOOLS,
      projectId,
      configPrefix: "genPrompt",
      undo,
      label: "generation",
      emit,
      signal,
    });
  }

  if (name === "delegate_analysis") {
    const brief = (args.brief as string | undefined)?.trim();
    if (!brief) return { success: false, result: "delegate_analysis requires a 'brief'." };
    return runScopedSubAgent({
      systemPrompt: (await getCustomSystemPrompt("analysis")) ?? ANALYSIS_SYSTEM,
      brief,
      toolNames: ANALYSIS_SUBAGENT_TOOLS,
      projectId,
      configPrefix: "analysis",
      undo,
      label: "analysis",
      emit,
      signal,
    });
  }

  if (name === "delegate_clip_hunt") {
    const subject = (args.subject as string | undefined)?.trim();
    const quote = (args.quote as string | undefined)?.trim();
    if (!subject || !quote) return { success: false, result: "delegate_clip_hunt requires 'subject' and 'quote'." };
    const max = Math.max(1, Math.min(5, Number(args.max_candidates) || 2));
    const notes = (args.notes as string | undefined)?.trim();

    // Ensure the shared review track exists and bake its id into the prompt so
    // every candidate lands on the same track (parallel/repeat hunts included).
    const reviewTrackId = await ensureReviewTrack(projectId);
    // A custom prompt goes through the same placeholder substitution so it can
    // (and should) use {SUBJECT}/{QUOTE}/{MAX}/{REVIEW_TRACK_ID} too.
    const systemPrompt = ((await getCustomSystemPrompt("clipHunt")) ?? CLIP_HUNT_SYSTEM)
      .replace(/\{SUBJECT\}/g, subject)
      .replace(/\{QUOTE\}/g, quote)
      .replace(/\{MAX\}/g, String(max))
      .replace(/\{REVIEW_TRACK_ID\}/g, reviewTrackId);
    const brief =
      `Find footage of ${subject} saying: "${quote}". Place up to ${max} candidate clip(s) on the review track.` +
      (notes ? `\nExtra guidance: ${notes}` : "");

    return runScopedSubAgent({
      systemPrompt,
      brief,
      toolNames: CLIP_HUNT_SUBAGENT_TOOLS,
      projectId,
      configPrefix: "clipHunt",
      undo,
      label: "clip hunt",
      emit,
      signal,
    });
  }

  return { success: false, result: `Unknown delegate tool: ${name}` };
}

/**
 * Turn create_custom_infographic's structured return into a readable summary for
 * the orchestrator - so delegate_infographic reports "what was done" like the
 * other delegate tools do - while KEEPING the ids the orchestrator needs to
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

import { useStore } from "../store";
import { api } from "../api/client";
import type { ChatMessage, ChatAttachment, MessageSegment, ToolCall, Plan, SubAgentActivity } from "../types";
import { nanoid } from "nanoid";
import { parseSSEStream } from "./sseParser";
import { resolveChatSaveTarget } from "./chatScope";

// Component/styleguide chats still stream directly off their POST response, so
// they use `abortController`. Project chat runs are DETACHED on the backend: the
// POST returns a runId and we subscribe to /api/runs/:runId/stream, tracked via
// `runStreamAbort` + `focusedRunId`. Aborting the run stream (e.g. switching
// project) leaves the run alive server-side; only stopStreaming() cancels it.
let abortController: AbortController | null = null;
let runStreamAbort: AbortController | null = null;
let focusedRunId: string | null = null;

// During a run, successful tool calls trigger timeline/asset refetches. An
// agent chaining many clip ops would otherwise refetch (and re-render) the
// whole timeline after every single call, so reloads are coalesced into one
// trailing fetch per burst.
const RELOAD_DEBOUNCE_MS = 400;
let tracksReloadTimer: ReturnType<typeof setTimeout> | null = null;
let assetsReloadTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleTracksReload() {
  if (tracksReloadTimer != null) return;
  tracksReloadTimer = setTimeout(() => {
    tracksReloadTimer = null;
    void useStore.getState().loadTracks();
  }, RELOAD_DEBOUNCE_MS);
}

function scheduleAssetsReload() {
  if (assetsReloadTimer != null) return;
  assetsReloadTimer = setTimeout(() => {
    assetsReloadTimer = null;
    void useStore.getState().loadAssets();
  }, RELOAD_DEBOUNCE_MS);
}

function cancelScheduledReloads(): { tracksPending: boolean; assetsPending: boolean } {
  const pending = { tracksPending: tracksReloadTimer != null, assetsPending: assetsReloadTimer != null };
  if (tracksReloadTimer != null) { clearTimeout(tracksReloadTimer); tracksReloadTimer = null; }
  if (assetsReloadTimer != null) { clearTimeout(assetsReloadTimer); assetsReloadTimer = null; }
  return pending;
}

type SaveTarget = "project" | "styleguide" | "component" | null;

interface StreamCtx {
  saveTarget: SaveTarget;
  editingHash: string | null;
  styleguideId: string | null;
  pid: string | null;
  assistantMsgId: string;
}

/**
 * Build the SSE event handler that applies streamed run events to the store.
 * Shared by the direct component/styleguide stream, the project run stream, and
 * reattach. Project runs skip client-side message saves - the server owns
 * persistence for detached runs - while component/styleguide chats still save on
 * `done` as before.
 */
function makeEventHandler(ctx: StreamCtx) {
  const { getState, setState } = useStore;
  const { saveTarget, editingHash, styleguideId } = ctx;
  const isProject = saveTarget === "project";

  let assistantContent = "";
  let assistantThinking = "";
  const toolCalls: ToolCall[] = [];
  const segments: MessageSegment[] = [];
  let currentSegmentType: "thinking" | "text" | null = null;
  let assistantMsgId = ctx.assistantMsgId;
  // Set when a tool writes a new custom.<hash> component. The client's registry
  // is baked into the bundle, so we reload on done to pick up the import map.
  let needsRegistryReload = false;
  // Live sub-agent cards: delegateId -> index of its "subagent" segment in
  // `segments`. Present only while a run streams; never persisted server-side.
  const subagentIndex: Record<string, number> = {};
  // Live pending tool chips: toolCallId -> index of its segment. The chip is
  // replaced in place when the matching tool_call_result arrives.
  const pendingToolIndex: Record<string, number> = {};

  // A finished stream must not leave anything spinning: pending chips and
  // running sub-agent cards that never got a terminal event (the run was
  // cancelled mid-execution) are marked cancelled.
  const sweepPending = () => {
    let changed = false;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.type === "tool_call" && seg.toolCall?.status === "pending") {
        segments[i] = { type: "tool_call", toolCall: { ...seg.toolCall, status: "cancelled" } };
        changed = true;
      } else if (seg.type === "subagent" && seg.subagent?.status === "running") {
        segments[i] = {
          type: "subagent",
          subagent: {
            ...seg.subagent,
            status: "cancelled",
            segments: seg.subagent.segments.map((s) =>
              s.type === "tool_call" && s.toolCall?.status === "pending"
                ? { type: "tool_call" as const, toolCall: { ...s.toolCall, status: "cancelled" as const } }
                : s,
            ),
          },
        };
        changed = true;
      }
    }
    return changed;
  };

  // Push the accumulated message state (content/thinking/toolCalls/segments) to
  // the store, creating the assistant message if it doesn't exist yet.
  const flushMessage = () => setState((state) => {
    const existing = state.messages.find((m) => m.id === assistantMsgId);
    const data = {
      content: assistantContent,
      thinking: assistantThinking || undefined,
      toolCalls: [...toolCalls],
      segments: [...segments],
    };
    if (existing) {
      return { messages: state.messages.map((m) => m.id === assistantMsgId ? { ...m, ...data } : m) };
    }
    return { messages: [...state.messages, { id: assistantMsgId, role: "assistant" as const, ...data, timestamp: new Date().toISOString() }] };
  });

  // Streamed tokens arrive far faster than the transcript can re-render, and
  // every store flush re-renders the streaming message (including a markdown
  // re-parse of its live segment). Coalesce token flushes to one per FLUSH_MS
  // window; structural events (tool chips, sub-agent cards, done/error) flush
  // immediately via flushNow so their ordering stays exact.
  const FLUSH_MS = 80;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushAt = 0;
  const cancelScheduledFlush = () => {
    if (flushTimer == null) return false;
    clearTimeout(flushTimer);
    flushTimer = null;
    return true;
  };
  const scheduleFlush = () => {
    if (flushTimer != null) return;
    const delay = Math.max(0, FLUSH_MS - (Date.now() - lastFlushAt));
    flushTimer = setTimeout(() => {
      flushTimer = null;
      lastFlushAt = Date.now();
      flushMessage();
    }, delay);
  };
  const flushNow = () => {
    cancelScheduledFlush();
    lastFlushAt = Date.now();
    flushMessage();
  };

  // Immutably replace a live sub-agent segment via an updater (so React sees a
  // new object). No-op if the card doesn't exist (e.g. a stray late event).
  const updateSubagent = (delegateId: string, updater: (a: SubAgentActivity) => SubAgentActivity) => {
    const idx = subagentIndex[delegateId];
    if (idx == null) return;
    const seg = segments[idx];
    if (!seg?.subagent) return;
    segments[idx] = { type: "subagent", subagent: updater(seg.subagent) };
  };

  // Append streamed text/thinking into a card's nested segments, coalescing
  // consecutive chunks of the same kind (mirrors the top-level segment builder).
  const appendNested = (delegateId: string, kind: "text" | "thinking", text: string) => {
    updateSubagent(delegateId, (a) => {
      const nested = [...a.segments];
      const last = nested[nested.length - 1];
      if (last && last.type === kind) nested[nested.length - 1] = { type: kind, content: (last.content || "") + text };
      else nested.push({ type: kind, content: text });
      return { ...a, segments: nested };
    });
  };

  const onEvent = async (parsed: Record<string, unknown>) => {
    if (parsed.type === "assistant_msg_id") {
      assistantMsgId = parsed.id as string;
    }

    // A steered prompt was injected into the running agent. The server rotated
    // to a fresh assistant message so the transcript reads: assistant-so-far,
    // steered user turn, new assistant reply. Mirror that rotation here.
    if (parsed.type === "steer") {
      const nextAssistantId = parsed.assistantMsgId as string;
      const userMsgId = parsed.messageId as string;
      const userContent = (parsed.content as string) || "";
      if (nextAssistantId && nextAssistantId !== assistantMsgId) {
        const priorEmpty = !assistantContent && !assistantThinking && toolCalls.length === 0 && segments.length === 0;
        if (priorEmpty) {
          // Nothing streamed yet: drop the empty in-flight bubble (the server
          // deleted its placeholder row too).
          cancelScheduledFlush();
          const priorId = assistantMsgId;
          setState((state) => ({ messages: state.messages.filter((m) => m.id !== priorId) }));
        } else {
          // Push any coalesced tail of the previous assistant turn before the
          // accumulators reset for the new one.
          flushNow();
        }
        assistantContent = "";
        assistantThinking = "";
        toolCalls.length = 0;
        segments.length = 0;
        currentSegmentType = null;
        for (const k of Object.keys(subagentIndex)) delete subagentIndex[k];
        for (const k of Object.keys(pendingToolIndex)) delete pendingToolIndex[k];
        assistantMsgId = nextAssistantId;
      }
      // Idempotent append: on reattach replay the message may already be loaded
      // from the DB under the same id.
      setState((state) => state.messages.some((m) => m.id === userMsgId)
        ? {}
        : { messages: [...state.messages, { id: userMsgId, role: "user" as const, content: userContent, timestamp: new Date().toISOString() }] });
      return;
    }

    if (parsed.type === "thinking") {
      assistantThinking += (parsed.content || parsed.text || "") as string;
      if (currentSegmentType === "thinking") {
        segments[segments.length - 1] = { type: "thinking", content: (segments[segments.length - 1] as { content: string }).content + (parsed.content || parsed.text || "") };
      } else {
        segments.push({ type: "thinking", content: (parsed.content || parsed.text || "") as string });
        currentSegmentType = "thinking";
      }
      scheduleFlush();
    }

    if (parsed.type === "content") {
      assistantContent += (parsed.content || parsed.text || "") as string;
      if (currentSegmentType === "text") {
        segments[segments.length - 1] = { type: "text", content: (segments[segments.length - 1] as { content: string }).content + (parsed.content || parsed.text || "") };
      } else {
        segments.push({ type: "text", content: (parsed.content || parsed.text || "") as string });
        currentSegmentType = "text";
      }
      scheduleFlush();
    }

    // A tool execution just started - render a live pending chip so long tools
    // (ComfyUI generations) are visible, and cancellable, while they run.
    if (parsed.type === "tool_call_start") {
      const id = parsed.toolCallId as string;
      if (id && pendingToolIndex[id] == null && subagentIndex[id] == null) {
        const tc: ToolCall = { id, name: parsed.name as string, status: "pending", cancellable: !!parsed.cancellable };
        segments.push({ type: "tool_call", toolCall: tc });
        pendingToolIndex[id] = segments.length - 1;
        currentSegmentType = null;
        flushNow();
      }
      return;
    }

    // A sub-agent (generation/analysis) streaming its work up through the parent
    // run. Rendered as a nested, collapsible card keyed by the delegate call id.
    if (parsed.type === "subagent_event") {
      const delegateId = parsed.delegateId as string;
      const kind = parsed.kind as string;
      if (!delegateId) return;
      if (kind === "start") {
        const activity: SubAgentActivity = {
          delegateId,
          agent: (parsed.agent as string) || "sub-agent",
          status: "running",
          segments: [],
          toolCount: 0,
        };
        segments.push({ type: "subagent", subagent: activity });
        subagentIndex[delegateId] = segments.length - 1;
        currentSegmentType = null; // don't coalesce later top-level text into the card
      } else if (kind === "content") {
        appendNested(delegateId, "text", (parsed.text as string) || "");
      } else if (kind === "thinking") {
        appendNested(delegateId, "thinking", (parsed.text as string) || "");
      } else if (kind === "tool_call_start") {
        const nestedTc: ToolCall = {
          id: (parsed.toolCallId as string) || nanoid(),
          name: parsed.name as string,
          status: "pending",
          cancellable: !!parsed.cancellable,
        };
        updateSubagent(delegateId, (a) => ({ ...a, segments: [...a.segments, { type: "tool_call", toolCall: nestedTc }] }));
      } else if (kind === "tool_call_result") {
        const nestedTc: ToolCall = {
          id: (parsed.toolCallId as string) || nanoid(),
          name: parsed.name as string,
          arguments: parsed.args as Record<string, unknown>,
          result: parsed.result,
          status: parsed.success ? "executed" : "rejected",
        };
        updateSubagent(delegateId, (a) => {
          // Upgrade the matching pending chip in place; append if there is none.
          const idx = a.segments.findIndex((s) => s.type === "tool_call" && s.toolCall?.id === nestedTc.id && s.toolCall.status === "pending");
          const nested = [...a.segments];
          if (idx >= 0) nested[idx] = { type: "tool_call", toolCall: nestedTc };
          else nested.push({ type: "tool_call", toolCall: nestedTc });
          return { ...a, segments: nested, toolCount: a.toolCount + 1 };
        });
      } else if (kind === "end") {
        updateSubagent(delegateId, (a) => a.status === "running"
          ? { ...a, status: parsed.status === "error" ? "rejected" : parsed.status === "cancelled" ? "cancelled" : "executed" }
          : a);
      }
      if (kind === "content" || kind === "thinking") scheduleFlush();
      else flushNow();
      return;
    }

    if (parsed.type === "tool_call_result") {
      const tc = parsed;
      const delegateId = tc.toolCallId as string;
      const toolCall: ToolCall = {
        id: delegateId,
        name: tc.name as string,
        arguments: tc.args as Record<string, unknown>,
        result: tc.result,
        status: tc.success ? "executed" : "rejected",
      };
      if (subagentIndex[delegateId] != null) {
        // This delegate is already rendered as a live sub-agent card - finalize
        // it in place with the returned summary instead of adding a duplicate
        // tool chip. (After reload the persisted chip is what shows.) A card
        // the user cancelled keeps its "cancelled" state rather than being
        // downgraded to a generic failure.
        const summary = (tc.result as { summary?: string } | undefined)?.summary;
        updateSubagent(delegateId, (a) => ({
          ...a,
          status: a.status === "cancelled" ? "cancelled" : tc.success ? "executed" : "rejected",
          summary: summary ?? a.summary,
        }));
        flushNow();
      } else {
        toolCalls.push(toolCall);
        const pendingIdx = pendingToolIndex[delegateId];
        if (pendingIdx != null && segments[pendingIdx]?.type === "tool_call") {
          // Upgrade the live pending chip in place.
          segments[pendingIdx] = { type: "tool_call", toolCall };
          delete pendingToolIndex[delegateId];
        } else {
          segments.push({ type: "tool_call", toolCall });
          currentSegmentType = null;
        }
        flushNow();
      }

      if (tc.success) {
        if (editingHash) {
          // Component-scoped chat: re-pull source so CodeMirror reflects LLM edits.
          const sourceTools = ["rewrite_component_source", "patch_component_source"];
          if (sourceTools.includes(tc.name as string)) {
            getState().cancelRemotionEditorPendingSave();
            try {
              const fresh = await api.getCustomComponentSource(editingHash);
              setState({
                remotionEditorDraft: fresh.source,
                remotionEditorBaseline: fresh.source,
                remotionEditorSaveStatus: "saved",
                remotionEditorValidationErrors: [],
              });
              const smoke = (tc.result as { smoke?: { ok?: boolean; error?: string } } | undefined)?.smoke;
              if (smoke && smoke.ok === false) {
                setState({ remotionEditorSmokeError: smoke.error ?? "smoke render failed" });
              } else if (smoke?.ok) {
                setState({ remotionEditorSmokeError: null });
                getState().reloadRemotionEditorPreview();
              }
            } catch (err) {
              console.error("[chatStream] re-pull component source failed", err);
            }
          }
        } else if (styleguideId) {
          const mutatingTools = ["update_styleguide_markdown", "patch_styleguide_markdown", "tag_brand_asset", "save_animation_to_styleguide", "remove_styleguide_animation"];
          if (mutatingTools.includes(tc.name as string)) {
            await getState().loadStyleguide(styleguideId);
          }
        } else {
          scheduleTracksReload();
          const genTools = ["generate_video", "generate_image", "generate_tts", "generate_audio", "extract_last_frame", "run_fflf_workflow", "slice_video_tail", "delegate_generation"];
          if (genTools.includes(tc.name as string)) {
            scheduleAssetsReload();
          }
          // Workspace-organization tools change the projects/folders panes,
          // which live outside the timeline that loadTracks() refreshes.
          const workspaceTools = ["move_project_to_folder", "create_folder", "rename_folder", "delete_folder"];
          if (workspaceTools.includes(tc.name as string)) {
            getState().loadProjects();
            getState().loadFolders();
          }
          if (tc.name === "create_custom_infographic" || tc.name === "delegate_infographic") {
            needsRegistryReload = true;
          }
          const sourceEditTools = ["patch_component_source", "rewrite_component_source"];
          if (sourceEditTools.includes(tc.name as string)) {
            const smoke = (tc.result as { smoke?: { ok?: boolean } } | undefined)?.smoke;
            if (smoke?.ok) {
              getState().reloadRemotionEditorPreview();
            }
          }
        }
      }
    }

    if (parsed.type === "plan_update") {
      setState({ activePlan: parsed.plan as Plan });
    }

    if (parsed.type === "context_status") {
      setState({ contextStatus: { used: parsed.used as number, total: parsed.total as number } });
    }

    if (parsed.type === "summarizing") {
      setState({ isSummarizing: true });
    }

    if (parsed.type === "context_summarized") {
      // The server already collapsed persisted history (summary + latest user
      // turn) for project runs, so just mirror that in memory. A pending
      // coalesced flush would re-add the pre-summary assistant bubble.
      cancelScheduledFlush();
      const summary = parsed.summary as string;
      const summaryMsg: ChatMessage = { id: nanoid(), role: "system", content: summary, timestamp: new Date().toISOString() };
      const currentMessages = getState().messages;
      const latestUserMsg = [...currentMessages].reverse().find((m) => m.role === "user");
      setState({ messages: latestUserMsg ? [summaryMsg, latestUserMsg] : [summaryMsg], isSummarizing: false });
    }

    if (parsed.type === "done") {
      const hadPendingFlush = cancelScheduledFlush();
      if (sweepPending() || hadPendingFlush) flushMessage();
      setState((state) => {
        const existing = state.messages.find((m) => m.id === assistantMsgId);
        if (!existing && (assistantContent || assistantThinking || toolCalls.length > 0)) {
          return {
            messages: [...state.messages, {
              id: assistantMsgId, role: "assistant" as const, content: assistantContent,
              thinking: assistantThinking || undefined,
              toolCalls: toolCalls.length > 0 ? [...toolCalls] : undefined,
              segments: segments.length > 0 ? [...segments] : undefined,
              timestamp: new Date().toISOString(),
            }],
          };
        }
        return {};
      });

      // Component/styleguide chats persist client-side; project runs are
      // persisted server-side by the run, so we don't double-write them here.
      if (!isProject && (assistantContent || assistantThinking || toolCalls.length > 0)) {
        const assistantMsg = getState().messages.find((m) => m.id === assistantMsgId);
        if (assistantMsg) {
          if (saveTarget === "component" && editingHash) {
            api.saveCustomComponentMessage(editingHash, {
              id: assistantMsg.id, role: assistantMsg.role, content: assistantMsg.content,
              thinking: assistantMsg.thinking, toolCalls: assistantMsg.toolCalls,
              segments: assistantMsg.segments, createdAt: assistantMsg.timestamp,
            }).catch((e) => console.error("[chatStream] save component assistant message failed", e));
          } else if (saveTarget === "styleguide" && styleguideId) {
            api.saveStyleguideMessage(styleguideId, {
              id: assistantMsg.id, role: assistantMsg.role, content: assistantMsg.content,
              thinking: assistantMsg.thinking, toolCalls: assistantMsg.toolCalls,
              segments: assistantMsg.segments, createdAt: assistantMsg.timestamp,
            }).catch((e) => console.error("[chatStream] save styleguide assistant message failed", e));
          }
        }
      }

      if (toolCalls.length > 0 && saveTarget === "project") {
        // Collapse any debounced mid-run reloads into one final authoritative
        // fetch now that the run is over.
        const { assetsPending } = cancelScheduledReloads();
        await getState().loadTracks();
        if (assetsPending) getState().loadAssets();
      }

      if (needsRegistryReload) {
        window.location.reload();
      }
    }

    if (parsed.type === "error") {
      const hadPendingFlush = cancelScheduledFlush();
      if (sweepPending() || hadPendingFlush) flushMessage();
      console.error("[chat] Server error:", parsed.error || parsed.message);
      setState({
        messages: [...getState().messages, { id: nanoid(), role: "assistant", content: `Error: ${parsed.error || parsed.message}`, timestamp: new Date().toISOString() }],
      });
    }
  };

  // dispose: the stream is over (completed, errored, or detached). Drop any
  // still-scheduled coalesced flush so it can't fire into whatever chat the
  // user has focused since; a normal `done` already flushed everything.
  return { onEvent, dispose: () => { cancelScheduledFlush(); } };
}

/** Subscribe to a detached project run's SSE stream and apply its events. */
async function streamProjectRun(runId: string, cursor: number, pid: string, assistantMsgId: string, signal: AbortSignal): Promise<void> {
  const res = await fetch(`/api/runs/${runId}/stream?cursor=${cursor}`, { signal });
  if (res.status === 404) {
    // Run was disposed (finished + grace elapsed) - fall back to a DB reload.
    await useStore.getState().loadMessages();
    return;
  }
  if (!res.ok || !res.body) throw new Error(`Run stream error: ${res.statusText}`);
  const handler = makeEventHandler({ saveTarget: "project", editingHash: null, styleguideId: null, pid, assistantMsgId });
  try {
    await parseSSEStream(res.body.getReader(), { onEvent: handler.onEvent });
  } finally {
    handler.dispose();
  }
}

/**
 * Send the oldest queued prompt if the agent is idle. Called whenever a stream
 * finishes; each drained prompt's own completion drains the next in turn.
 */
export function drainQueuedPrompts() {
  const { getState, setState } = useStore;
  if (getState().isStreaming) return;
  const queue = getState().queuedPrompts;
  if (queue.length === 0) return;
  const [next, ...rest] = queue;
  setState({ queuedPrompts: rest });
  void sendChatMessage(next.content, next.attachments);
}

/**
 * Inject a prompt into the running project agent at its next turn boundary.
 * Returns false when there is no live run to steer (the caller should leave the
 * prompt queued so the normal completion drain picks it up).
 */
export async function steerPrompt(content: string): Promise<boolean> {
  const { getState } = useStore;
  let runId = focusedRunId;
  if (!runId) {
    // Narrow window where isStreaming flipped on before the POST returned a
    // runId, or a run is live without a focused stream: look it up.
    const pid = getState().project?.id;
    if (!pid) return false;
    try {
      const { runs } = await api.listActiveRuns(pid);
      runId = runs.find((r) => r.status === "running")?.runId ?? null;
    } catch {
      return false;
    }
  }
  if (!runId) return false;
  try {
    const { ok } = await api.steerRun(runId, content);
    return !!ok;
  } catch {
    return false;
  }
}

export async function sendChatMessage(content: string, attachments?: ChatAttachment[]) {
  const { getState, setState } = useStore;

  if (getState().isStreaming) return;

  const ctx = getState().contextStatus;
  if (ctx && ctx.used / ctx.total >= 0.8 && getState().messages.length >= 3) {
    await getState().summarizeChat();
  }

  const userMsg: ChatMessage = {
    id: nanoid(),
    role: "user",
    content,
    attachments: attachments && attachments.length > 0 ? attachments : undefined,
    timestamp: new Date().toISOString(),
  };
  setState({ messages: [...getState().messages, userMsg], isStreaming: true });

  // Snapshot scope so a mid-stream navigation doesn't redirect saves.
  const editingHash = getState().editingComponentHash;
  const pid = getState().project?.id ?? null;
  const styleguideId = getState().activeStyleguideId ?? null;
  const saveTarget = resolveChatSaveTarget({ editingHash, styleguideId, projectId: pid });

  // User-message persistence: component/styleguide are client-owned; project is
  // persisted server-side by the /api/chat route.
  if (saveTarget === "component" && editingHash) {
    api.saveCustomComponentMessage(editingHash, {
      id: userMsg.id, role: userMsg.role, content: userMsg.content, createdAt: userMsg.timestamp,
    }).catch((e) => console.error("[chatStream] save component user message failed", e));
  } else if (saveTarget === "styleguide" && styleguideId) {
    api.saveStyleguideMessage(styleguideId, {
      id: userMsg.id, role: userMsg.role, content: userMsg.content, createdAt: userMsg.timestamp,
    }).catch((e) => console.error("[chatStream] save styleguide user message failed", e));
  }

  const allMessages = [...getState().messages].map((m) => ({
    role: m.role,
    content: m.content,
    ...(m.attachments && m.attachments.length > 0 ? { attachments: m.attachments } : {}),
  }));

  // -------- Project chat: detached run --------
  if (saveTarget === "project" && pid) {
    runStreamAbort = new AbortController();
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: allMessages,
          projectId: pid,
          selectedTrackId: getState().selectedTrackId,
          selectedClipId: getState().selectedClipId,
          selectedOverlayId: getState().selectedOverlayId,
          selectedAssetId: getState().selectedAssetId,
        }),
      });

      if (res.status === 409) {
        // A run is already active for this project - attach to it instead.
        const body = await res.json().catch(() => ({} as { runId?: string }));
        if (body.runId) {
          focusedRunId = body.runId;
          await streamProjectRun(body.runId, 0, pid, nanoid(), runStreamAbort.signal);
        }
        return;
      }
      if (!res.ok) throw new Error(`Chat error: ${res.statusText}`);

      const { runId, assistantMsgId } = await res.json() as { runId: string; assistantMsgId: string };
      focusedRunId = runId;
      await streamProjectRun(runId, 0, pid, assistantMsgId, runStreamAbort.signal);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        // Detached - leave the run working in the background.
      } else {
        const err = e instanceof Error ? e : new Error(String(e));
        setState({
          messages: [...getState().messages, { id: nanoid(), role: "assistant", content: `Error: ${err.message}`, timestamp: new Date().toISOString() }],
        });
      }
    } finally {
      runStreamAbort = null;
      focusedRunId = null;
      setState({ isStreaming: false });
      drainQueuedPrompts();
    }
    return;
  }

  // -------- Component / styleguide chat: direct stream (request-bound) --------
  abortController = new AbortController();
  try {
    const endpoint = editingHash
      ? `/api/custom-components/${editingHash}/chat`
      : styleguideId
        ? `/api/styleguides/${styleguideId}/chat`
        : "/api/chat";
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: allMessages }),
      signal: abortController.signal,
    });

    if (!res.ok) throw new Error(`Chat error: ${res.statusText}`);

    const handler = makeEventHandler({ saveTarget, editingHash, styleguideId, pid, assistantMsgId: nanoid() });
    try {
      await parseSSEStream(res.body!.getReader(), { onEvent: handler.onEvent });
    } finally {
      handler.dispose();
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      // User stopped
    } else {
      const err = e instanceof Error ? e : new Error(String(e));
      setState({
        messages: [...getState().messages, { id: nanoid(), role: "assistant", content: `Error: ${err.message}`, timestamp: new Date().toISOString() }],
      });
    }
  } finally {
    abortController = null;
    setState({ isStreaming: false });
    drainQueuedPrompts();
  }
}

/**
 * On focusing a project, reattach to any background run so its output streams in
 * (replayed from the run's buffer). No-op if already streaming or nothing runs.
 */
export async function reattachActiveRun() {
  const { getState, setState } = useStore;
  if (getState().isStreaming) return;
  const pid = getState().project?.id;
  if (!pid) return;
  try {
    const { runs } = await api.listActiveRuns(pid);
    const active = runs.find((r) => r.status === "running");
    if (!active) return;
    runStreamAbort = new AbortController();
    focusedRunId = active.runId;
    setState({ isStreaming: true });
    try {
      await streamProjectRun(active.runId, 0, pid, active.assistantMsgId, runStreamAbort.signal);
    } finally {
      runStreamAbort = null;
      focusedRunId = null;
      setState({ isStreaming: false });
      drainQueuedPrompts();
    }
  } catch {
    setState({ isStreaming: false });
  }
}

/** Stop watching a project run WITHOUT cancelling it - used when switching away. */
export function detachFocusedStream() {
  if (runStreamAbort) { runStreamAbort.abort(); runStreamAbort = null; }
  focusedRunId = null;
  // Queued prompts belong to the conversation being left; dropping them here
  // keeps them from firing into whatever chat gets focused next.
  useStore.setState({ isStreaming: false, queuedPrompts: [] });
}

export function stopStreaming() {
  // For a detached project run, actually cancel it server-side; otherwise just
  // abort the direct stream.
  if (focusedRunId) {
    api.cancelRun(focusedRunId).catch(() => {});
  }
  if (runStreamAbort) { runStreamAbort.abort(); runStreamAbort = null; }
  if (abortController) { abortController.abort(); abortController = null; }
  focusedRunId = null;
  useStore.setState({ isStreaming: false });
}

/** Cancel ONE in-flight tool call (e.g. a ComfyUI generation) in the focused
 *  run, leaving the run itself going. No-op for request-bound chats. */
export function cancelToolCall(toolCallId: string) {
  if (!focusedRunId) return;
  api.cancelRunToolCall(focusedRunId, toolCallId).catch(() => {});
}

/** Cancel ONE delegated sub-agent in the focused run, leaving the parent run
 *  going. No-op for request-bound chats. */
export function cancelSubagent(delegateId: string) {
  if (!focusedRunId) return;
  api.cancelRunSubagent(focusedRunId, delegateId).catch(() => {});
}

export function retryLastMessage() {
  const { getState, setState } = useStore;
  if (getState().isStreaming) return;
  const msgs = getState().messages;
  let lastUserIdx = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === "user") { lastUserIdx = i; break; }
  }
  if (lastUserIdx === -1) return;
  const userContent = msgs[lastUserIdx].content;
  setState({ messages: msgs.slice(0, lastUserIdx) });
  sendChatMessage(userContent);
}

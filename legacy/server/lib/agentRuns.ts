import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { newId } from "./nanoid";
import {
  makeConversationKey,
  type ConversationKey,
  type ConversationRef,
} from "./conversationKey";
import {
  beginAssistantMessage,
  finalizeAssistantMessage,
  persistUserMessage,
  deleteMessage,
} from "./chatPersistence";
import { publishAppEvent } from "./appEvents";

/**
 * The agent-run registry. Each run is one streamed assistant turn, decoupled
 * from the HTTP request that started it: the loop runs against the run's own
 * AbortController (not the request signal), the server persists the assistant
 * message, and clients SUBSCRIBE to a replayable event buffer rather than
 * owning the stream. A client can detach (switch project) and reattach (switch
 * back) without killing or losing the run.
 *
 * Invariant: at most one active run per conversation. The map is the lock.
 */

export type RunStatus = "running" | "complete" | "error" | "cancelled";

export interface RunEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

export interface RunSummary {
  runId: string;
  scope: ConversationRef["scope"];
  conversationId: string;
  key: ConversationKey;
  projectId: string | null;
  status: RunStatus;
  assistantMsgId: string;
}

export class RunConflictError extends Error {
  constructor(public key: ConversationKey, public existingRunId: string) {
    super(`a run is already active for ${key}`);
    this.name = "RunConflictError";
  }
}

type Subscriber = (ev: RunEvent) => void;

interface ToolCallRecord {
  id: string;
  name: string;
  arguments: unknown;
  result: unknown;
  status: "executed" | "rejected";
}

type Segment =
  | { type: "thinking"; content: string }
  | { type: "text"; content: string }
  | { type: "tool_call"; toolCall: ToolCallRecord };

// How long a finalized run's buffer lingers so a reconnecting client can still
// replay the tail before falling back to a DB load.
const DEFAULT_GRACE_MS = 60_000;

export class AgentRun {
  readonly id: string;
  readonly ref: ConversationRef;
  readonly key: ConversationKey;
  readonly projectId: string | null;
  readonly abort = new AbortController();

  // Rotates when a steered prompt splits the assistant turn, so it is a
  // getter over a private field rather than a readonly.
  private _assistantMsgId: string;
  get assistantMsgId(): string {
    return this._assistantMsgId;
  }

  status: RunStatus = "running";
  error: string | null = null;

  // Accumulated assistant message, mirrored from emitted events so the server
  // can persist the same shape the client renders.
  content = "";
  thinking = "";
  toolCalls: ToolCallRecord[] = [];
  segments: Segment[] = [];
  private currentSegmentType: "thinking" | "text" | null = null;

  private events: RunEvent[] = [];
  private seq = 0;
  private subscribers = new Set<Subscriber>();
  private graceMs: number;
  private disposeTimer: ReturnType<typeof setTimeout> | null = null;

  // In-flight cancellable work, so the API can target ONE tool call or ONE
  // delegated sub-agent without stopping the whole run. Each entry's controller
  // is linked to the run's own signal, so cancelling the run cascades into
  // every in-flight tool and sub-agent too.
  private readonly toolAborts = new Map<string, { ctrl: AbortController; unlink: () => void }>();
  private readonly subagentAborts = new Map<string, { ctrl: AbortController; unlink: () => void }>();

  // Steered prompts waiting for the loop to reach a turn boundary. The user
  // submitted them mid-run and clicked "steer" instead of leaving them queued
  // client-side for after completion.
  private pendingSteers: Array<{ messageId: string; content: string }> = [];

  constructor(ref: ConversationRef, opts: { projectId: string | null; assistantMsgId?: string; graceMs?: number }) {
    this.id = newId();
    this.ref = ref;
    this.key = makeConversationKey(ref.scope, ref.id);
    this.projectId = opts.projectId;
    this._assistantMsgId = opts.assistantMsgId ?? newId();
    this.graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  }

  get signal() {
    return this.abort.signal;
  }

  // --- Event emission ---------------------------------------------------

  /** Low-level: buffer an event and notify live subscribers. */
  emit(type: string, data: Record<string, unknown> = {}): void {
    if (this.status !== "running" && type !== "done" && type !== "error") return;
    const ev: RunEvent = { seq: ++this.seq, type, data };
    this.events.push(ev);
    for (const sub of this.subscribers) {
      try { sub(ev); } catch { /* a dead subscriber must not break the run */ }
    }
  }

  pushContent(text: string): void {
    if (!text) return;
    this.content += text;
    if (this.currentSegmentType === "text") {
      const last = this.segments[this.segments.length - 1] as { type: "text"; content: string };
      last.content += text;
    } else {
      this.segments.push({ type: "text", content: text });
      this.currentSegmentType = "text";
    }
    this.emit("content", { text });
  }

  pushThinking(text: string): void {
    if (!text) return;
    this.thinking += text;
    if (this.currentSegmentType === "thinking") {
      const last = this.segments[this.segments.length - 1] as { type: "thinking"; content: string };
      last.content += text;
    } else {
      this.segments.push({ type: "thinking", content: text });
      this.currentSegmentType = "thinking";
    }
    this.emit("thinking", { text });
  }

  pushToolResult(tc: ToolCallRecord): void {
    this.toolCalls.push(tc);
    this.segments.push({ type: "tool_call", toolCall: tc });
    this.currentSegmentType = null;
    this.emit("tool_call_result", {
      toolCallId: tc.id, name: tc.name, args: tc.arguments, result: tc.result, success: tc.status === "executed",
    });
  }

  /** A mid-stream summarize collapsed the conversation - reset accumulators. */
  resetAccumulators(): void {
    this.content = "";
    this.thinking = "";
    this.toolCalls = [];
    this.segments = [];
    this.currentSegmentType = null;
  }

  // --- Subscription / replay -------------------------------------------

  /**
   * Replay every buffered event with seq > cursor, then receive live events.
   * Returns an unsubscribe fn. A subscriber detaching does NOT stop the run.
   */
  subscribe(cursor: number, send: Subscriber): () => void {
    for (const ev of this.events) {
      if (ev.seq > cursor) send(ev);
    }
    if (this.status !== "running") return () => {};
    this.subscribers.add(send);
    return () => { this.subscribers.delete(send); };
  }

  get lastSeq(): number {
    return this.seq;
  }

  isTerminal(): boolean {
    return this.status !== "running";
  }

  summary(): RunSummary {
    return {
      runId: this.id,
      scope: this.ref.scope,
      conversationId: this.ref.id,
      key: this.key,
      projectId: this.projectId,
      status: this.status,
      assistantMsgId: this.assistantMsgId,
    };
  }

  // --- In-flight cancellable work ---------------------------------------

  private trackAbortable(map: Map<string, { ctrl: AbortController; unlink: () => void }>, id: string): AbortController {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (this.signal.aborted) ctrl.abort();
    else this.signal.addEventListener("abort", onAbort, { once: true });
    // unlink removes the run-signal listener on release, so a long run with
    // hundreds of tool calls doesn't accumulate dead listeners on one signal.
    map.set(id, { ctrl, unlink: () => this.signal.removeEventListener("abort", onAbort) });
    return ctrl;
  }

  private releaseAbortable(map: Map<string, { ctrl: AbortController; unlink: () => void }>, id: string): void {
    const entry = map.get(id);
    if (!entry) return;
    entry.unlink();
    map.delete(id);
  }

  /** Register an in-flight tool execution; abort via cancelToolCall. */
  trackToolCall(toolCallId: string): AbortController { return this.trackAbortable(this.toolAborts, toolCallId); }
  releaseToolCall(toolCallId: string): void { this.releaseAbortable(this.toolAborts, toolCallId); }

  /** Register an in-flight delegated sub-agent; abort via cancelSubagent. */
  trackSubagent(delegateId: string): AbortController { return this.trackAbortable(this.subagentAborts, delegateId); }
  releaseSubagent(delegateId: string): void { this.releaseAbortable(this.subagentAborts, delegateId); }

  /** Cancel one in-flight tool call. False if it isn't running (anymore). */
  cancelToolCall(toolCallId: string): boolean {
    const entry = this.toolAborts.get(toolCallId);
    if (!entry) return false;
    entry.ctrl.abort();
    return true;
  }

  /** Cancel one in-flight sub-agent. False if it isn't running (anymore). */
  cancelSubagent(delegateId: string): boolean {
    const entry = this.subagentAborts.get(delegateId);
    if (!entry) return false;
    entry.ctrl.abort();
    return true;
  }

  // --- Steered prompts --------------------------------------------------

  /** Queue a user prompt for injection at the next turn boundary of the loop.
   *  Returns the persisted-message id it will use, or null if the run is done. */
  steer(content: string): { messageId: string } | null {
    if (this.isTerminal()) return null;
    const messageId = newId();
    this.pendingSteers.push({ messageId, content });
    return { messageId };
  }

  hasPendingSteers(): boolean {
    return this.pendingSteers.length > 0;
  }

  /**
   * Called only by the agent loop between LLM turns, where the conversation is
   * in a valid state (every declared tool call already has its tool reply).
   * Finalizes the assistant message accumulated so far so the steered user turn
   * lands after it in the stored transcript (or drops the placeholder if
   * nothing streamed yet), persists each steered prompt as a user message,
   * rotates to a fresh assistant message id, and emits a `steer` event per
   * prompt so attached clients mirror the transcript. Returns the injected
   * prompt contents, oldest first.
   */
  async drainSteers(): Promise<string[]> {
    if (this.pendingSteers.length === 0) return [];
    const steers = this.pendingSteers.splice(0);

    const priorEmpty =
      !this.content && !this.thinking && this.toolCalls.length === 0 && this.segments.length === 0;
    const priorId = this._assistantMsgId;
    try {
      if (priorEmpty) {
        await deleteMessage(this.ref, priorId);
      } else {
        await finalizeAssistantMessage(this.ref, {
          id: priorId,
          content: this.content,
          thinking: this.thinking || null,
          toolCalls: this.toolCalls.length > 0 ? this.toolCalls : null,
          segments: this.segments.length > 0 ? this.segments : null,
        });
      }
      for (const s of steers) {
        await persistUserMessage(this.ref, { id: s.messageId, content: s.content });
      }
    } catch (e) {
      console.error("[agentRuns] failed to persist steered prompts:", (e as Error).message);
    }

    this.resetAccumulators();
    this._assistantMsgId = newId();
    try {
      await beginAssistantMessage(this.ref, this._assistantMsgId);
      await db.update(schema.agentRuns)
        .set({ assistantMsgId: this._assistantMsgId, updatedAt: new Date().toISOString() })
        .where(eq(schema.agentRuns.id, this.id));
    } catch (e) {
      console.error("[agentRuns] failed to rotate assistant message:", (e as Error).message);
    }

    for (const s of steers) {
      this.emit("steer", { messageId: s.messageId, content: s.content, assistantMsgId: this._assistantMsgId });
    }
    return steers.map((s) => s.content);
  }

  // --- Termination ------------------------------------------------------

  async complete(): Promise<void> { await this.finish("complete"); }
  async fail(error: string): Promise<void> { await this.finish("error", error); }
  cancel(): void {
    if (this.isTerminal()) return;
    this.abort.abort();
    void this.finish("cancelled");
  }

  private finishing = false;
  private async finish(status: RunStatus, error?: string): Promise<void> {
    if (this.finishing || this.isTerminal()) return;
    this.finishing = true;
    this.error = error ?? null;

    // Persist whatever was accumulated (partial counts for cancel/error).
    try {
      await finalizeAssistantMessage(this.ref, {
        id: this.assistantMsgId,
        content: this.content,
        thinking: this.thinking || null,
        toolCalls: this.toolCalls.length > 0 ? this.toolCalls : null,
        segments: this.segments.length > 0 ? this.segments : null,
      });
    } catch (e) {
      console.error("[agentRuns] failed to persist assistant message:", (e as Error).message);
    }

    // Steered prompts that never reached a turn boundary (run cancelled or
    // errored first) must not vanish: persist them as trailing user messages
    // and surface them to attached clients before the terminal event.
    if (this.pendingSteers.length > 0) {
      const orphaned = this.pendingSteers.splice(0);
      for (const s of orphaned) {
        try {
          await persistUserMessage(this.ref, { id: s.messageId, content: s.content });
        } catch (e) {
          console.error("[agentRuns] failed to persist orphaned steer:", (e as Error).message);
        }
        this.emit("steer", { messageId: s.messageId, content: s.content, assistantMsgId: this._assistantMsgId });
      }
    }

    try {
      await db.update(schema.agentRuns)
        .set({ status, error: error ?? null, updatedAt: new Date().toISOString() })
        .where(eq(schema.agentRuns.id, this.id));
    } catch (e) {
      console.error("[agentRuns] failed to update run row:", (e as Error).message);
    }

    // Buffer the terminal event BEFORE flipping status, so it's always in the
    // replay buffer for a late subscriber. Cancellation surfaces as "done" (the
    // client just stops); error carries the message. `status` is still
    // "running" here so emit() lets it through and live subscribers receive it.
    if (status === "error") this.emit("error", { message: error ?? "run failed" });
    else this.emit("done", {});

    this.status = status;

    registry.releaseActive(this);
    this.subscribers.clear();
    this.disposeTimer = setTimeout(() => registry.dispose(this.id), this.graceMs);
    (this.disposeTimer as any)?.unref?.();
  }
}

// --- Registry ----------------------------------------------------------

class Registry {
  private runs = new Map<string, AgentRun>();          // runId -> run
  private activeByKey = new Map<ConversationKey, string>(); // key -> active runId

  /** Create + register a run, persisting its durable row and a streaming msg
   *  placeholder. Throws RunConflictError if the conversation is already busy. */
  async create(ref: ConversationRef, opts: { projectId: string | null; assistantMsgId?: string; graceMs?: number }): Promise<AgentRun> {
    const key = makeConversationKey(ref.scope, ref.id);
    const existingId = this.activeByKey.get(key);
    if (existingId && this.runs.get(existingId)?.status === "running") {
      throw new RunConflictError(key, existingId);
    }

    const run = new AgentRun(ref, opts);
    this.runs.set(run.id, run);
    this.activeByKey.set(key, run.id);

    const now = new Date().toISOString();
    await db.insert(schema.agentRuns).values({
      id: run.id,
      scope: ref.scope,
      conversationId: ref.id,
      projectId: run.projectId,
      status: "running",
      assistantMsgId: run.assistantMsgId,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    await beginAssistantMessage(ref, run.assistantMsgId);
    if (run.projectId) {
      // Lets a window that did not start this run (an external agent did,
      // over MCP) pick it up and stream it into the chat pane.
      publishAppEvent({ type: "run_started", projectId: run.projectId, runId: run.id, assistantMsgId: run.assistantMsgId });
    }

    return run;
  }

  get(runId: string): AgentRun | undefined {
    return this.runs.get(runId);
  }

  getActiveForKey(key: ConversationKey): AgentRun | undefined {
    const id = this.activeByKey.get(key);
    const run = id ? this.runs.get(id) : undefined;
    return run && run.status === "running" ? run : undefined;
  }

  /** Active (still-running) runs, optionally filtered to one project. */
  listActive(projectId?: string): RunSummary[] {
    const out: RunSummary[] = [];
    for (const run of this.runs.values()) {
      if (run.status !== "running") continue;
      if (projectId !== undefined && run.projectId !== projectId) continue;
      out.push(run.summary());
    }
    return out;
  }

  /** Internal: drop the conversation lock when a run finishes. */
  releaseActive(run: AgentRun): void {
    if (this.activeByKey.get(run.key) === run.id) {
      this.activeByKey.delete(run.key);
    }
  }

  /** Drop a finished run's buffer after the grace window. */
  dispose(runId: string): void {
    const run = this.runs.get(runId);
    if (run && run.status === "running") return; // never drop a live run
    this.runs.delete(runId);
  }

  /** Test/maintenance helper: forget everything in memory. */
  reset(): void {
    this.runs.clear();
    this.activeByKey.clear();
  }
}

export const registry = new Registry();

/**
 * On boot there are no in-memory runs, so any durable row still marked
 * "running" was orphaned by a restart. Mark it "interrupted". Returns count.
 */
export async function reconcileInterruptedRuns(): Promise<number> {
  const res = await db.update(schema.agentRuns)
    .set({ status: "interrupted", updatedAt: new Date().toISOString() })
    .where(eq(schema.agentRuns.status, "running"));
  return (res as any)?.changes ?? (res as any)?.rowsAffected ?? 0;
}

/**
 * Cancellation plumbing for long-running tool executions.
 *
 * Tool handlers sit atop a deep call chain (handler -> plugin -> comfyuiClient)
 * whose signatures predate cancellation, so the abort signal travels as ambient
 * async-local context instead of a parameter threaded through every layer. The
 * agent loops wrap each tool execution in runWithToolSignal(); anything below
 * (e.g. the ComfyUI poll loop) reads getToolSignal() and bails when aborted.
 */
import { AsyncLocalStorage } from "async_hooks";

const storage = new AsyncLocalStorage<{ signal: AbortSignal }>();

export function runWithToolSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return storage.run({ signal }, fn);
}

/** The abort signal for the tool execution currently in (async) scope, if any. */
export function getToolSignal(): AbortSignal | undefined {
  return storage.getStore()?.signal;
}

export class ToolCancelledError extends Error {
  readonly cancelled = true;
  constructor(message = "Cancelled by user") {
    super(message);
    this.name = "ToolCancelledError";
  }
}

/**
 * Tools whose execution drives an external job (a ComfyUI generation) that can
 * be interrupted mid-flight. The client shows a cancel affordance for these,
 * and the flag rides on the tool_call_start event.
 */
const CANCELLABLE_TOOL_NAMES = new Set([
  "generate_video",
  "generate_image",
  "generate_tts",
  "generate_audio",
  "run_fflf_workflow",
  "comfy_run_graph",
  "comfy_mcp_call",
]);

export function isCancellableTool(name: string): boolean {
  return CANCELLABLE_TOOL_NAMES.has(name);
}

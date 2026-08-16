/**
 * Shared engine for the three agentic chat SSE endpoints (project chat,
 * custom-component chat, styleguide chat). Before this, each route hand-rolled
 * an identical ~140-line ReadableStream with the same send/abort/close plumbing
 * and the same OpenAI-style streaming delta parser. Those two pieces are byte-
 * identical across all three and live here now.
 *
 * Two of the three routes (component + styleguide) have an identical turn loop
 * on top of those primitives, so they use `runAgenticLoop` directly. Project
 * chat has materially different orchestration (context summarization, vision
 * fallback/retry, undo grouping, tool-surfaced images, plan auto-continuation),
 * so it composes the primitives itself rather than forcing that logic into a
 * sprawling hook surface.
 */

import { isCancellableTool } from "./toolCancellation";

/** One tool call accumulated across streamed deltas. */
export interface ToolCallAccum {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface LLMStreamResult {
  content: string;
  thinking: string;
  toolCalls: ToolCallAccum[];
  finishReason: string;
}

/** The narrow surface the loop/handlers use to talk to the SSE client. */
export interface SSEController {
  /** Emit an SSE event `{ type: event, ...data }`. No-op once closed. */
  send(event: string, data?: Record<string, unknown>): void;
  /** True once the client disconnected / the stream was aborted. */
  isClosed(): boolean;
}

// Internal - createAgenticSSEResponse wires the reader tracking so aborts can
// cancel the in-flight upstream read.
interface InternalSSEController extends SSEController {
  setActiveReader(r: ReadableStreamDefaultReader<Uint8Array> | null): void;
}

/**
 * Consume one `streamChat()` response body, emitting `content`/`thinking`
 * events as deltas arrive and accumulating tool-call fragments. Returns the
 * assembled content/thinking/toolCalls plus the finish reason. Stops early
 * (returning what it has) if the stream errors or the client disconnects.
 */
export async function consumeLLMStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sse: SSEController,
): Promise<LLMStreamResult> {
  const setReader = (sse as InternalSSEController).setActiveReader;
  setReader?.(reader);

  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let thinking = "";
  const toolCalls: ToolCallAccum[] = [];
  let finishReason = "";

  try {
    while (true) {
      if (sse.isClosed()) break;
      let done: boolean | undefined;
      let value: Uint8Array | undefined;
      try {
        ({ done, value } = await reader.read());
      } catch {
        // reader.cancel() was called (client aborted) - stop reading.
        break;
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue;
        const data = line.slice(6).trim();
        if (data === "[DONE]") continue;
        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta;
          const reason = parsed.choices?.[0]?.finish_reason;
          if (reason) finishReason = reason;
          if (delta?.content) {
            content += delta.content;
            sse.send("content", { text: delta.content });
          }
          if (delta?.reasoning_content || delta?.thinking) {
            const t = delta.reasoning_content || delta.thinking;
            thinking += t;
            sse.send("thinking", { text: t });
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              while (toolCalls.length <= idx) {
                toolCalls.push({ id: "", type: "function", function: { name: "", arguments: "" } });
              }
              if (tc.id) toolCalls[idx].id = tc.id;
              if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
              if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
            }
          }
        } catch { /* incomplete/garbled line - ignore */ }
      }
    }
  } finally {
    setReader?.(null);
  }

  return { content, thinking, toolCalls, finishReason };
}

/**
 * Build the SSE `Response` with all the send/abort/close scaffolding, and run
 * `body(sse)` inside it. `body` should send its own domain events (including a
 * final `done`); an unexpected throw is reported as an `error` event.
 */
export function createAgenticSSEResponse(
  abortSignal: AbortSignal,
  body: (sse: SSEController) => Promise<void>,
  onError?: (message: string) => void,
): Response {
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      const sse: InternalSSEController = {
        send(event, data) {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: event, ...(data ?? {}) })}\n\n`),
            );
          } catch {
            // Controller closed from under us (client disconnect).
            closed = true;
          }
        },
        isClosed: () => closed,
        setActiveReader(r) { activeReader = r; },
      };

      const onAbort = () => {
        closed = true;
        // Cancel the upstream LLM read so we stop spending tokens after the
        // client walks away rather than draining the full response.
        activeReader?.cancel().catch(() => {});
      };
      if (abortSignal.aborted) closed = true;
      else abortSignal.addEventListener("abort", onAbort, { once: true });

      try {
        await body(sse);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        onError?.(message);
        sse.send("error", { message });
      } finally {
        abortSignal.removeEventListener("abort", onAbort);
        if (!closed) {
          closed = true;
          try { controller.close(); } catch { /* already closed */ }
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

/** A conversation message in the OpenAI-ish shape the routes build. */
export type AgenticMessage = {
  role: string;
  content: unknown;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
};

export interface AgenticLoopOptions {
  /** Mutable conversation; assistant + tool messages are appended as the loop runs. */
  conversation: AgenticMessage[];
  /** Tool definitions passed to the model. */
  tools: unknown;
  /** Invoke the model for one turn (usually a thin wrapper over streamChat). */
  callLLM: (conversation: AgenticMessage[], tools: unknown) => Promise<Response>;
  /** Execute one tool call. */
  executeTool: (name: string, args: Record<string, unknown>) => Promise<{ success: boolean; result: unknown }>;
  maxTurns?: number;
  maxConsecutiveErrors?: number;
}

/**
 * The straightforward tool-calling turn loop used by the component and
 * styleguide chats: stream a turn, and if the model asked for tools, run them,
 * append the results, and loop - until the model answers without tools, the
 * consecutive-error cap trips, or the turn cap is hit. Sends `content`/
 * `thinking`/`tool_call_result` events. Does NOT send `done` (the caller does).
 */
export async function runAgenticLoop(sse: SSEController, opts: AgenticLoopOptions): Promise<void> {
  const { conversation, tools, callLLM, executeTool } = opts;
  const maxTurns = opts.maxTurns ?? 15;
  const maxConsecutiveErrors = opts.maxConsecutiveErrors ?? 5;

  let turnCount = 0;
  let consecutiveErrors = 0;

  while (turnCount < maxTurns) {
    if (sse.isClosed()) break;
    turnCount++;

    let llmResponse: Response;
    try {
      llmResponse = await callLLM(conversation, tools);
    } catch (err) {
      sse.send("error", { message: `LLM request failed: ${(err as Error).message}` });
      break;
    }
    if (!llmResponse.body) {
      sse.send("error", { message: "No response from LLM" });
      break;
    }

    const { content, thinking, toolCalls, finishReason } =
      await consumeLLMStream(llmResponse.body.getReader(), sse);
    if (sse.isClosed()) break;

    if (finishReason !== "tool_calls" || toolCalls.length === 0) break;

    conversation.push({
      role: "assistant",
      content: content || "",
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: "function" as const,
        function: { name: tc.function.name, arguments: tc.function.arguments },
      })),
      ...(thinking ? { reasoning_content: thinking } : {}),
    });

    // Run the WHOLE batch, then judge it as one unit.
    //
    // Two reasons this can't short-circuit mid-batch. First, the assistant
    // message above already declared every tool_call id, and an OpenAI-shaped
    // API requires a matching `role: "tool"` message for each one - bailing
    // after the third of five leaves a malformed conversation that the next
    // request either rejects or answers erratically.
    //
    // Second, the counter is meant to measure "the model is stuck in a loop",
    // and a parallel fan-out is ONE decision by the model, not N. Counting each
    // arm separately meant a single round of five parallel lookups against a
    // bad id exhausted a cap sized for five consecutive bad turns, so the run
    // died on the model's first mistake with no chance to correct it.
    let batchFailures = 0;
    let batchRan = 0;
    for (const tc of toolCalls) {
      if (sse.isClosed()) break;
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments || "{}"); } catch { /* malformed */ }

      // Announce the execution so the UI can show a live pending chip (and a
      // cancel affordance for interruptible tools like ComfyUI generations).
      sse.send("tool_call_start", {
        toolCallId: tc.id,
        name: tc.function.name,
        cancellable: isCancellableTool(tc.function.name),
      });

      const result = await executeTool(tc.function.name, args);
      batchRan++;
      if (!result.success) batchFailures++;

      sse.send("tool_call_result", {
        toolCallId: tc.id,
        name: tc.function.name,
        args,
        result: result.result,
        success: result.success,
      });

      conversation.push({
        role: "tool",
        content: JSON.stringify(result),
        tool_call_id: tc.id,
      });
    }

    // A round counts as an error only when NOTHING in it worked. One good call
    // among five means the model is making progress and the streak resets.
    if (batchRan > 0 && batchFailures === batchRan) {
      consecutiveErrors++;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        // Say why. Breaking silently is what produced runs that stopped
        // mid-task and needed a "please continue" to limp on - and the model
        // never learned that repeating the call was the problem.
        sse.send("error", {
          message:
            `Stopped after ${consecutiveErrors} consecutive rounds in which every tool call failed. ` +
            `The last round was: ${toolCalls.map((tc) => tc.function.name).join(", ")}. ` +
            `Read the errors rather than retrying the same calls.`,
        });
        break;
      }
    } else {
      consecutiveErrors = 0;
    }
  }
}

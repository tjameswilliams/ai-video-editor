/**
 * The project chat agent loop, detached from the HTTP request that starts it.
 *
 * This is the same orchestration that used to live inline in the `/api/chat`
 * SSE handler (context summarization, vision fallback/retry, undo grouping,
 * tool-surfaced images, plan auto-continuation, the turn/error caps) - lifted
 * onto an `AgentRun` so it can keep running when the client navigates away and
 * be replayed on reattach. Instead of `sse.send(...)` it emits through the run's
 * replayable event buffer, and the run owns persistence of the assistant
 * message on completion.
 */

import {
  streamChat,
  summarizeConversation,
  getLLMConfig,
  isModelVisionUnsupported,
  markModelVisionUnsupported,
  isImageRejectionError,
} from "./llm";
import { executeToolCall } from "./toolExecutor";
import { generateGroupId } from "./undoManager";
import { mcpClientManager } from "./mcp/clientManager";
import { executeCustomTool, type CustomToolConfig } from "./customTool";
import { getUploadsDir } from "./config";
import {
  estimateFullContextUsage,
  compactToolResults,
  isPlanStillRunning,
  stripImageContentWithVisionFallback,
  detectToolNarration,
} from "./chatHelpers";
import { consumeLLMStream, type SSEController } from "./agenticSSE";
import { newId } from "./nanoid";
import {
  clearConversation,
  upsertMessage,
  persistUserMessage,
  beginAssistantMessage,
} from "./chatPersistence";
import { runDelegateTool, isDelegateTool } from "./subAgent";
import { describeImageDataUrl } from "./vision";
import { runWithToolSignal, isCancellableTool } from "./toolCancellation";
import type { AgentRun } from "./agentRuns";

/** Hard ceiling on agentic LLM round-trips in a single chat turn - a runaway
 *  backstop, not a normal-work limit (the consecutiveErrors guard trips sooner). */
export const MAX_AGENT_TURNS = 500;

type Conversation = Array<{
  role: string;
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  reasoning_content?: string;
}>;

export interface ProjectLoopContext {
  /** Mutable conversation seeded with the system prompt + processed messages. */
  conversation: Conversation;
  allTools: unknown[];
  toolsJson: string;
  contextWindow: number;
  threshold: number;
  totalTokens: number;
  systemPrompt: string;
  /** Latest user message content - used to rebuild context after a summarize. */
  latestUserContent: string;
  /** Number of messages the client sent, gates the pre-loop summarize. */
  clientMessageCount: number;
  activePlanContext: { id: string; title: string; status: string; steps: Array<{ id: string; label: string; status: string; notes?: string }> } | null;
  /** Always set - the route rejects chat requests without a project. */
  projectId: string;
  customToolConfig: CustomToolConfig | null;
  subAgentsEnabled: boolean;
}

/**
 * Adapt an AgentRun to the SSEController surface consumeLLMStream expects, and
 * route domain events onto the run's accumulators + buffer. content/thinking go
 * through the run's segment builders (so the persisted message matches what the
 * client renders); tool_call_result becomes a tool-call segment; everything else
 * is a plain buffered event.
 */
function runController(run: AgentRun): SSEController & { setActiveReader(r: ReadableStreamDefaultReader<Uint8Array> | null): void } {
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  run.signal.addEventListener("abort", () => { activeReader?.cancel().catch(() => {}); });
  return {
    send(event: string, data: Record<string, unknown> = {}) {
      if (event === "content") { run.pushContent(String(data.text ?? "")); return; }
      if (event === "thinking") { run.pushThinking(String(data.text ?? "")); return; }
      if (event === "tool_call_result") {
        run.pushToolResult({
          id: String(data.toolCallId ?? ""),
          name: String(data.name ?? ""),
          arguments: data.args,
          result: data.result,
          status: data.success ? "executed" : "rejected",
        });
        return;
      }
      run.emit(event, data);
    },
    isClosed: () => run.signal.aborted,
    setActiveReader(r) { activeReader = r; },
  };
}

export async function runProjectAgentLoop(run: AgentRun, ctx: ProjectLoopContext): Promise<void> {
  const ref = run.ref;
  const {
    conversation, allTools, toolsJson, contextWindow, threshold, totalTokens,
    systemPrompt, latestUserContent, clientMessageCount, activePlanContext,
    projectId, customToolConfig, subAgentsEnabled,
  } = ctx;

  const sse = runController(run);
  const send = (event: string, data?: Record<string, unknown>) => sse.send(event, data ?? {});

  const maxTurns = MAX_AGENT_TURNS;
  let turnCount = 0;
  let consecutiveErrors = 0;

  try {
    send("context_status", { used: totalTokens, total: contextWindow });

    if (totalTokens > threshold && clientMessageCount > 4) {
      send("summarizing", {});
      const summary = await summarizeConversation(
        conversation.map((m) => ({ role: m.role, content: m.content })) as Array<{ role: string; content: string }>
      );
      conversation.length = 0;
      conversation.push(
        { role: "system", content: systemPrompt },
        { role: "system", content: `Previous conversation summary:\n${summary}` },
        { role: "user", content: latestUserContent }
      );
      // Server owns persistence for detached runs: collapse the stored history
      // to the summary + latest user turn, then re-seed the streaming assistant
      // placeholder the clear just removed.
      await clearConversation(ref);
      await upsertMessage(ref, { id: newId(), role: "system", content: summary, status: "complete" });
      await persistUserMessage(ref, { id: newId(), content: latestUserContent });
      await beginAssistantMessage(ref, run.assistantMsgId);
      send("context_summarized", { summary });
    }

    send("assistant_msg_id", { id: run.assistantMsgId });

    // Proactive vision handling: if the configured model has already proven
    // (this process) that it can't accept image_url content, describe images to
    // text up-front instead of shipping ~1MB of base64 just to 400.
    const activeModel = (await getLLMConfig()).model;
    if (isModelVisionUnsupported(activeModel)) {
      const hasImageContent = (conversation as any[]).some((m: any) =>
        Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url")
      );
      if (hasImageContent) {
        console.log(`[chat] Model "${activeModel}" is known to lack vision support - describing images up-front (skipping the doomed image request).`);
        await stripImageContentWithVisionFallback(conversation, getUploadsDir());
      }
    }

    const undoGroupId = generateGroupId();
    let undoSeq = 0;
    const MAX_PLAN_CONTINUATIONS = 5; // safety cap on auto-continue cycles
    let planContinuations = 0;

    // Outer loop: allows auto-continuation when a plan is still executing
    while (planContinuations <= MAX_PLAN_CONTINUATIONS) {
      if (sse.isClosed()) break;

      while (turnCount < maxTurns) {
        if (sse.isClosed()) break;
        turnCount++;

        // Steered prompts land here, at the turn boundary: every declared tool
        // call already has its tool reply, so a user turn is safe to append.
        const steered = await run.drainSteers();
        if (steered.length > 0) {
          conversation.push({ role: "user", content: steered.join("\n\n") });
        }

        const midLoopTokens = estimateFullContextUsage(conversation as any, toolsJson);
        if (midLoopTokens > threshold) {
          compactToolResults(conversation as any);
          const afterCompact = estimateFullContextUsage(conversation as any, toolsJson);
          if (afterCompact > threshold) {
            conversation.push({
              role: "system",
              content: "CONTEXT NOTICE: You are running low on context space. Finish your current step and provide a summary.",
            });
          }
          send("context_status", { used: afterCompact, total: contextWindow });
        }

        if (turnCount === 1) {
          const msgSummary = (conversation as any[]).map((m: any) => {
            const contentType = Array.isArray(m.content) ? `array[${m.content.length}](${m.content.map((p: any) => p.type).join(",")})` : `string(${String(m.content)?.length || 0})`;
            return `${m.role}:${contentType}`;
          });
          console.log(`[chat] Sending to LLM - turn ${turnCount}, messages: [${msgSummary.join(", ")}]`);
        }

        let llmResponse: Response;
        try {
          llmResponse = await streamChat(conversation as any, allTools as any);
        } catch (err) {
          const errMsg = (err as Error).message;
          console.error("[chat] LLM request failed:", errMsg);

          const hasImageContent = (conversation as any[]).some((m: any) =>
            Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url")
          );
          const isVisionRejection = hasImageContent && isImageRejectionError(errMsg);
          if (isVisionRejection) {
            markModelVisionUnsupported(activeModel);
            console.log(`[chat] Model "${activeModel}" rejected image content - describing images and retrying text-only (future requests will skip the image attempt).`);
            await stripImageContentWithVisionFallback(conversation, getUploadsDir());

            try {
              llmResponse = await streamChat(conversation as any, allTools as any);
            } catch (retryErr) {
              console.error("[chat] LLM retry also failed:", (retryErr as Error).message);
              send("error", { message: `LLM request failed: ${(retryErr as Error).message}` });
              break;
            }
          } else {
            send("error", { message: `LLM request failed: ${errMsg}` });
            break;
          }
        }
        if (!llmResponse.body) {
          send("error", { message: "No response from LLM" });
          break;
        }

        // eslint-disable-next-line prefer-const
        let { content, thinking, toolCalls, finishReason } =
          await consumeLLMStream(llmResponse.body.getReader(), sse);

        if (sse.isClosed()) break;

        if (finishReason !== "tool_calls" || toolCalls.length === 0) {
          if (activePlanContext && content && turnCount < maxTurns) {
            const planStillRunning = await isPlanStillRunning(activePlanContext.id);
            const isAskingUser = content.trimEnd().endsWith("?");
            if (planStillRunning && !isAskingUser) {
              console.log(`[chat] Plan still executing - auto-continuing (turn ${turnCount})`);
              conversation.push({ role: "assistant", content });
              conversation.push({ role: "user", content: "Continue executing the plan." });
              send("content", { text: "\n\n*Continuing plan execution...*\n\n" });
              content = "";
              thinking = "";
              toolCalls = [];
              continue;
            }
          }

          const toolNames = allTools.map((t: any) => t.function?.name || t.name).filter(Boolean);
          const nudge = detectToolNarration(content, toolNames);
          if (nudge && turnCount < maxTurns) {
            console.log(`[chat] Tool narration detected - nudging LLM to call the tool (turn ${turnCount})`);
            conversation.push({ role: "assistant", content });
            conversation.push({ role: "user", content: nudge });
            content = "";
            thinking = "";
            toolCalls = [];
            continue;
          }

          // A steered prompt arrived while the model streamed its final
          // response: keep the loop alive so the next turn picks it up.
          if (run.hasPendingSteers() && turnCount < maxTurns) {
            conversation.push({ role: "assistant", content: content || "" });
            content = "";
            thinking = "";
            toolCalls = [];
            continue;
          }

          break;
        }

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

        // Images that tools (e.g. view_image) want the model to see directly.
        const pendingImages: Array<{ dataUrl: string; label: string }> = [];

        for (const tc of toolCalls) {
          if (sse.isClosed()) break;
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); } catch { /* malformed */ }

          let result;
          if (subAgentsEnabled && isDelegateTool(tc.function.name)) {
            // Forward the sub-agent's live events to the run, tagged with this
            // delegate's tool-call id so the UI can nest them under one card.
            // The delegate gets its own abort controller (linked to the run's)
            // so the user can stop just this sub-agent from the card.
            const delegateAbort = run.trackSubagent(tc.id);
            try {
              result = await runDelegateTool(
                tc.function.name, args, projectId,
                { groupId: undoGroupId, seq: undoSeq++ },
                (payload) => send("subagent_event", { delegateId: tc.id, ...payload }),
                delegateAbort.signal,
              );
            } finally {
              run.releaseSubagent(tc.id);
            }
          } else if (customToolConfig && tc.function.name === customToolConfig.name) {
            send("tool_call_start", { toolCallId: tc.id, name: tc.function.name, cancellable: false });
            result = await executeCustomTool(args, customToolConfig);
          } else if (mcpClientManager.isExternalTool(tc.function.name)) {
            send("tool_call_start", { toolCallId: tc.id, name: tc.function.name, cancellable: false });
            result = await mcpClientManager.callTool(tc.function.name, args);
          } else {
            // Announce the execution so the client can render a live pending
            // chip, with a cancel affordance for interruptible (ComfyUI) tools.
            send("tool_call_start", { toolCallId: tc.id, name: tc.function.name, cancellable: isCancellableTool(tc.function.name) });
            const toolAbort = run.trackToolCall(tc.id);
            try {
              result = await runWithToolSignal(toolAbort.signal, () =>
                executeToolCall(tc.function.name, args, projectId, { groupId: undoGroupId, seq: undoSeq++ }));
            } finally {
              run.releaseToolCall(tc.id);
            }
          }

          // Pull any model-viewable images out of the result before serializing.
          let clientResult = result.result;
          const rawResult = result.result as unknown;
          if (rawResult && typeof rawResult === "object" && Array.isArray((rawResult as Record<string, unknown>).__injectImages)) {
            const { __injectImages, ...rest } = rawResult as Record<string, unknown>;
            for (const img of __injectImages as Array<{ dataUrl?: string; label?: string }>) {
              if (img && typeof img.dataUrl === "string") {
                pendingImages.push({ dataUrl: img.dataUrl, label: img.label || tc.function.name });
              }
            }
            clientResult = rest;
          }

          send("tool_call_result", {
            toolCallId: tc.id,
            name: tc.function.name,
            args,
            result: clientResult,
            success: result.success,
          });

          if (tc.function.name === "update_plan" && result.success) {
            send("plan_update", { plan: result.result });
          }

          let resultJson = JSON.stringify({ success: result.success, result: clientResult });
          if (resultJson.length > 20000) {
            resultJson = JSON.stringify({ success: result.success, result: "(result truncated)" });
          }

          conversation.push({ role: "tool", content: resultJson, tool_call_id: tc.id });

          if (!result.success) {
            consecutiveErrors++;
            if (consecutiveErrors >= 5) break;
          } else {
            consecutiveErrors = 0;
          }
        }

        // Attach any images a tool surfaced for direct inspection as a user
        // message, so the (image-capable) model actually sees the pixels. When
        // the chat model has already proven it rejects image content, skip the
        // doomed request and route each image through the vision model instead.
        if (pendingImages.length > 0 && !sse.isClosed()) {
          if (isModelVisionUnsupported(activeModel)) {
            const described = await Promise.all(pendingImages.map(async (p) => {
              try {
                const d = await describeImageDataUrl(p.dataUrl, p.label);
                if (d) return `[Visual description of "${p.label}" (vision-model analysis of the actual image - treat this as seeing it): ${d}]`;
              } catch (vErr) {
                console.warn(`[chat] Vision describe failed for "${p.label}":`, (vErr as Error).message);
              }
              return `[Image "${p.label}" could not be analyzed - the current model has no vision support and no separate vision model is configured. Configure a vision model in Settings to let the assistant see images.]`;
            }));
            conversation.push({
              role: "user",
              content: `Image(s) loaded via view_image: ${pendingImages.map((p) => p.label).join("; ")}\n${described.join("\n")}`,
            });
          } else {
            conversation.push({
              role: "user",
              content: [
                { type: "text", text: `Image(s) loaded via view_image: ${pendingImages.map((p) => p.label).join("; ")}` },
                ...pendingImages.map((p) => ({ type: "image_url", image_url: { url: p.dataUrl } })),
              ],
            });
          }
        }

        if (consecutiveErrors >= 5) break;
        content = "";
        thinking = "";
        toolCalls = [];
      }

      // If the plan is still running, auto-continue by compacting context and resetting turns
      if (turnCount >= maxTurns && activePlanContext) {
        const planStillRunning = await isPlanStillRunning(activePlanContext.id);
        if (planStillRunning) {
          planContinuations++;
          console.log(`[chat] Plan still running after turn limit - auto-continuing (cycle ${planContinuations}/${MAX_PLAN_CONTINUATIONS})`);
          compactToolResults(conversation as any, 2);
          conversation.push({ role: "user", content: "Continue executing the plan from where you left off." });
          send("content", { text: "\n\n*Continuing plan execution...*\n\n" });
          turnCount = 0;
          consecutiveErrors = 0;
          continue;
        }
      }

      if (turnCount >= maxTurns) {
        console.log(`[chat] Turn limit reached (${maxTurns})`);
        send("content", { text: "\n\n*[Reached tool call limit - send another message to continue]*" });
      }
      break;
    }

    await run.complete();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[chat] detached run failed:", message);
    await run.fail(message);
  }
}

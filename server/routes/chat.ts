import { Hono } from "hono";
import { streamChat, getToolDefinitions, getContextWindowSize, summarizeConversation } from "../lib/llm";
import { db, schema } from "../db/client";
import { eq, and, notInArray } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getSystemPrompt } from "../lib/systemPrompt";
import { executeToolCall } from "../lib/toolExecutor";
import { generateGroupId } from "../lib/undoManager";
import { mcpClientManager } from "../lib/mcp/clientManager";
import { getUploadsDir } from "../lib/config";
import {
  processAttachments,
  estimateFullContextUsage,
  compactToolResults,
  isPlanStillRunning,
  stripImageContentWithVisionFallback,
  detectToolNarration,
} from "../lib/chatHelpers";
import { getComfyDisabledWorkflowIds } from "../lib/comfyuiClient";

const app = new Hono();

app.post("/chat", async (c) => {
  const body = await c.req.json();
  const { messages: clientMessages, projectId, selectedTrackId, selectedClipId, selectedOverlayId, selectedAssetId } = body;

  const [project] = projectId
    ? await db.select().from(schema.projects).where(eq(schema.projects.id, projectId))
    : [null];

  const tracks = projectId
    ? await db.select().from(schema.tracks).where(eq(schema.tracks.projectId, projectId))
    : [];

  const trackData = [];
  for (const track of tracks) {
    const clips = await db.select().from(schema.clips).where(eq(schema.clips.trackId, track.id));
    trackData.push({
      id: track.id,
      name: track.name,
      type: track.type,
      clips: clips.map((c) => ({
        id: c.id,
        type: c.type,
        offset: c.offset,
        duration: c.duration,
        trimStart: c.trimStart,
        trimEnd: c.trimEnd,
        fileName: c.fileName,
      })),
    });
  }

  // Check if any transcriptions exist
  let hasTranscriptions = false;
  for (const track of tracks) {
    const [row] = await db.select({ id: schema.transcriptions.id })
      .from(schema.transcriptions)
      .where(eq(schema.transcriptions.trackId, track.id))
      .limit(1);
    if (row) { hasTranscriptions = true; break; }
  }

  let hasSceneDescriptions = false;
  for (const track of tracks) {
    const [row] = await db.select({ id: schema.sceneDescriptions.id })
      .from(schema.sceneDescriptions)
      .where(eq(schema.sceneDescriptions.trackId, track.id))
      .limit(1);
    if (row) { hasSceneDescriptions = true; break; }
  }

  // Look up selected element details
  let selectedClipDetails: Record<string, unknown> | undefined;
  if (selectedClipId) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, selectedClipId));
    if (clip) {
      selectedClipDetails = {
        id: clip.id, trackId: clip.trackId, type: clip.type,
        fileName: clip.fileName, filePath: clip.filePath,
        offset: clip.offset, duration: clip.duration,
        trimStart: clip.trimStart, trimEnd: clip.trimEnd,
        width: clip.width, height: clip.height, frameRate: clip.frameRate, codec: clip.codec,
      };
    }
  }

  let selectedOverlayDetails: Record<string, unknown> | undefined;
  if (selectedOverlayId) {
    const [overlay] = await db.select().from(schema.overlays).where(eq(schema.overlays.id, selectedOverlayId));
    if (overlay) {
      selectedOverlayDetails = {
        id: overlay.id, type: overlay.type, name: overlay.name,
        startTime: overlay.startTime, endTime: overlay.endTime,
        x: overlay.x, y: overlay.y, width: overlay.width, height: overlay.height,
        rotation: overlay.rotation, opacity: overlay.opacity,
        properties: JSON.parse(overlay.properties || "{}"),
        enterAnimation: overlay.enterAnimation, exitAnimation: overlay.exitAnimation,
      };
    }
  }

  // Load available generation workflows
  const disabledWorkflowIds = await getComfyDisabledWorkflowIds();
  const workflowRows = await db.select().from(schema.workflows);
  const availableWorkflows = workflowRows
    .filter((workflow) => !disabledWorkflowIds.has(workflow.id))
    .map((w) => ({
      id: w.id, name: w.name, description: w.description || "", type: w.workflowType, isDefault: w.isDefault === 1,
    }));

  // Load active plan for this project
  let activePlanContext: { id: string; title: string; status: string; steps: Array<{ id: string; label: string; status: string; notes?: string }> } | null = null;
  if (projectId) {
    const [planRow] = await db.select().from(schema.plans)
      .where(and(
        eq(schema.plans.projectId, projectId),
        notInArray(schema.plans.status, ["completed", "cancelled"])
      ))
      .limit(1);
    if (planRow) {
      activePlanContext = {
        id: planRow.id,
        title: planRow.title,
        status: planRow.status,
        steps: JSON.parse(planRow.steps),
      };
    }
  }

  // Load recent assets for context
  let recentAssets: Array<{ id: string; type: string; prompt: string | null; createdAt: string; onTimeline: boolean }> | undefined;
  if (projectId) {
    const assetRows = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, projectId))
      .orderBy(schema.assets.createdAt)
      .limit(10);
    if (assetRows.length > 0) {
      recentAssets = assetRows.reverse().map((a) => ({
        id: a.id, type: a.type, prompt: a.prompt, createdAt: a.createdAt, onTimeline: a.onTimeline === 1,
      }));
    }
  }

  // Load selected asset details
  let selectedAssetDetails: Record<string, unknown> | undefined;
  if (selectedAssetId) {
    const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, selectedAssetId));
    if (asset) {
      selectedAssetDetails = {
        id: asset.id, type: asset.type, filePath: asset.filePath,
        prompt: asset.prompt, negativePrompt: asset.negativePrompt,
        seed: asset.seed, workflowName: asset.workflowName, workflowId: asset.workflowId,
        generationTool: asset.generationTool,
        generationParams: asset.generationParams ? JSON.parse(asset.generationParams) : null,
        tags: JSON.parse(asset.tags || "[]"),
      };
    }
  }

  const systemPrompt = getSystemPrompt({
    projectName: project?.name,
    resolution: project?.resolution || undefined,
    frameRate: project?.frameRate || undefined,
    activePlan: activePlanContext,
    tracks: trackData,
    selectedTrackId,
    selectedClipId,
    selectedClipDetails,
    selectedOverlayId,
    selectedOverlayDetails,
    hasTranscriptions,
    hasSceneDescriptions,
    availableWorkflows: availableWorkflows.length > 0 ? availableWorkflows : undefined,
    recentAssets,
    selectedAssetId,
    selectedAssetDetails,
  });

  const tools = getToolDefinitions();
  const externalTools = mcpClientManager.getAllToolDefinitions();
  const allTools = [...tools, ...externalTools];
  const toolsJson = JSON.stringify(allTools);
  // Increase turn budget when executing a plan (each step needs ~2-3 tool calls)
  const maxTurns = activePlanContext?.status === "executing" ? 60 : 25;
  let turnCount = 0;
  let consecutiveErrors = 0;

  // Process attachments on messages (images → base64, documents → text extraction)
  const processedMessages = (
    await Promise.all(clientMessages.map(processAttachments))
  ).filter((m: { role: string; content: unknown }) => {
    // Moonshot rejects assistant messages with empty content ("must not be
    // empty"). These get into history when a turn was a pure tool-call (no
    // text) — the client saves the message with an empty content string and
    // sends it back on the next turn. We don't ship tool_calls in history,
    // so the message conveys nothing anyway. Drop it before forwarding.
    if (m.role !== "assistant") return true;
    if (Array.isArray(m.content)) return m.content.length > 0;
    return typeof m.content === "string" && m.content.trim().length > 0;
  });

  const conversation: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
    reasoning_content?: string;
  }> = [
    { role: "system", content: systemPrompt },
    ...processedMessages,
  ];

  const contextWindow = await getContextWindowSize();
  const totalTokens = estimateFullContextUsage(conversation, toolsJson);
  const threshold = Math.floor(contextWindow * 0.8);

  const encoder = new TextEncoder();
  const abortSignal = c.req.raw.signal;
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

      function send(event: string, data: unknown) {
        if (closed) return;
        try {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ type: event, ...data as object })}\n\n`)
          );
        } catch {
          // Controller closed from under us (client disconnect). Mark closed
          // so subsequent sends short-circuit and the loop breaks on next check.
          closed = true;
        }
      }

      const onAbort = () => {
        closed = true;
        // Cancel the upstream LLM read so we stop spending tokens after the
        // client walks away, rather than draining the full response.
        activeReader?.cancel().catch(() => {});
      };
      if (abortSignal.aborted) closed = true;
      else abortSignal.addEventListener("abort", onAbort, { once: true });

      try {
        send("context_status", { used: totalTokens, total: contextWindow });

        if (totalTokens > threshold && clientMessages.length > 4) {
          send("summarizing", {});
          const summary = await summarizeConversation(
            conversation.map((m) => ({ role: m.role, content: m.content }))
          );
          const latestUser = clientMessages[clientMessages.length - 1];
          conversation.length = 0;
          conversation.push(
            { role: "system", content: systemPrompt },
            { role: "system", content: `Previous conversation summary:\n${summary}` },
            { role: "user", content: latestUser.content }
          );
          send("context_summarized", { summary });
        }

        const assistantMsgId = newId();
        send("assistant_msg_id", { id: assistantMsgId });

        const undoGroupId = generateGroupId();
        let undoSeq = 0;
        const MAX_PLAN_CONTINUATIONS = 5; // safety cap on auto-continue cycles
        let planContinuations = 0;

        // Outer loop: allows auto-continuation when a plan is still executing
        while (planContinuations <= MAX_PLAN_CONTINUATIONS) {
        if (closed) break;

        while (turnCount < maxTurns) {
          if (closed) break;
          turnCount++;

          const midLoopTokens = estimateFullContextUsage(conversation, toolsJson);
          if (midLoopTokens > threshold) {
            compactToolResults(conversation);
            const afterCompact = estimateFullContextUsage(conversation, toolsJson);
            if (afterCompact > threshold) {
              conversation.push({
                role: "system",
                content: "CONTEXT NOTICE: You are running low on context space. Finish your current step and provide a summary.",
              });
            }
            send("context_status", { used: afterCompact, total: contextWindow });
          }

          // Log conversation shape for debugging multimodal issues
          if (turnCount === 1) {
            const msgSummary = (conversation as any[]).map((m: any) => {
              const contentType = Array.isArray(m.content) ? `array[${m.content.length}](${m.content.map((p: any) => p.type).join(",")})` : `string(${String(m.content)?.length || 0})`;
              return `${m.role}:${contentType}`;
            });
            console.log(`[chat] Sending to LLM — turn ${turnCount}, messages: [${msgSummary.join(", ")}]`);
          }

          let llmResponse: Response;
          try {
            llmResponse = await streamChat(conversation as any, allTools as any);
          } catch (err) {
            const errMsg = (err as Error).message;
            console.error("[chat] LLM request failed:", errMsg);

            // If conversation has image_url parts and this is the first turn,
            // the LLM may not support vision — fall back to describing images
            // via a separate vision model and retry with text-only content.
            // Only do this for 400-level errors (bad request / invalid params),
            // not for connectivity issues (404, socket errors, timeouts).
            const hasImageContent = (conversation as any[]).some((m: any) =>
              Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url")
            );
            const isVisionRejection = hasImageContent && turnCount === 1
              && /\b400\b/.test(errMsg) && !/\b404\b/.test(errMsg);
            if (isVisionRejection) {
              console.log("[chat] LLM rejected image content — falling back to vision-describe...");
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

          const reader = llmResponse.body.getReader();
          activeReader = reader;
          const decoder = new TextDecoder();
          let buffer = "";
          let content = "";
          let thinking = "";
          let toolCalls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];
          let finishReason = "";

          while (true) {
            if (closed) break;
            let done: boolean | undefined;
            let value: Uint8Array | undefined;
            try {
              ({ done, value } = await reader.read());
            } catch {
              // reader.cancel() was called (client aborted) — just stop reading.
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
                  send("content", { text: delta.content });
                }
                if (delta?.reasoning_content || delta?.thinking) {
                  const t = delta.reasoning_content || delta.thinking;
                  thinking += t;
                  send("thinking", { text: t });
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
              } catch {}
            }
          }
          activeReader = null;

          if (closed) break;

          if (finishReason !== "tool_calls" || toolCalls.length === 0) {
            // If a plan is executing and the LLM stopped without asking a question,
            // auto-continue so it doesn't stall mid-plan
            if (activePlanContext && content && turnCount < maxTurns) {
              const planStillRunning = await isPlanStillRunning(activePlanContext.id);
              const isAskingUser = content.trimEnd().endsWith("?");
              if (planStillRunning && !isAskingUser) {
                console.log(`[chat] Plan still executing — auto-continuing (turn ${turnCount})`);
                conversation.push({ role: "assistant", content });
                conversation.push({ role: "user", content: "Continue executing the plan." });
                send("content", { text: "\n\n*Continuing plan execution...*\n\n" });
                content = "";
                thinking = "";
                toolCalls = [];
                continue;
              }
            }

            // Detect if the LLM described an action without calling the tool — nudge it
            const toolNames = allTools.map((t: any) => t.function?.name || t.name).filter(Boolean);
            const nudge = detectToolNarration(content, toolNames);
            if (nudge && turnCount < maxTurns) {
              console.log(`[chat] Tool narration detected — nudging LLM to call the tool (turn ${turnCount})`);
              conversation.push({ role: "assistant", content });
              conversation.push({ role: "user", content: nudge });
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
            // Moonshot/Kimi requires reasoning_content on every assistant
            // tool-call message when thinking is enabled; other providers
            // ignore the extra field. Only attach when we actually captured
            // thinking this turn so we don't send an empty string.
            ...(thinking ? { reasoning_content: thinking } : {}),
          });

          for (const tc of toolCalls) {
            if (closed) break;
            let args: Record<string, unknown> = {};
            try { args = JSON.parse(tc.function.arguments || "{}"); } catch {}

            let result;
            if (mcpClientManager.isExternalTool(tc.function.name)) {
              result = await mcpClientManager.callTool(tc.function.name, args);
            } else {
              result = await executeToolCall(tc.function.name, args, projectId, { groupId: undoGroupId, seq: undoSeq++ });
            }

            send("tool_call_result", {
              toolCallId: tc.id,
              name: tc.function.name,
              args,
              result: result.result,
              success: result.success,
            });

            // Emit plan update event for real-time checklist UI
            if (tc.function.name === "update_plan" && result.success) {
              send("plan_update", { plan: result.result });
            }

            let resultJson = JSON.stringify(result);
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
            console.log(`[chat] Plan still running after turn limit — auto-continuing (cycle ${planContinuations}/${MAX_PLAN_CONTINUATIONS})`);
            compactToolResults(conversation, 2);
            conversation.push({ role: "user", content: "Continue executing the plan from where you left off." });
            send("content", { text: "\n\n*Continuing plan execution...*\n\n" });
            turnCount = 0;
            consecutiveErrors = 0;
            continue; // restart the outer plan continuation loop
          }
        }

        if (turnCount >= maxTurns) {
          console.log(`[chat] Turn limit reached (${maxTurns})`);
          send("content", { text: "\n\n*[Reached tool call limit — send another message to continue]*" });
        }
        break; // exit the outer plan continuation loop
        } // end outer plan continuation loop
        send("done", {});
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[chat] Stream error:", message, error instanceof Error ? error.stack : "");
        send("error", { message });
      } finally {
        abortSignal.removeEventListener("abort", onAbort);
        if (!closed) {
          closed = true;
          try { controller.close(); } catch {}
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
});

app.post("/chat/summarize", async (c) => {
  const body = await c.req.json();
  const { projectId } = body;
  const rows = await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  const messages = rows.map((r) => ({ role: r.role, content: r.content }));
  const summary = await summarizeConversation(messages);
  const messageId = newId();
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  await db.insert(schema.chatMessages).values({
    id: messageId, projectId, role: "system", content: summary, thinking: null, toolCalls: null, segments: null, createdAt: new Date().toISOString(),
  });
  return c.json({ summary, messageId });
});

export default app;

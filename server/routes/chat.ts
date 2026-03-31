import { Hono } from "hono";
import { streamChat, getToolDefinitions, estimateTokens, getContextWindowSize, summarizeConversation } from "../lib/llm";
import { db, schema } from "../db/client";
import { eq, and, notInArray } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getSystemPrompt } from "../lib/systemPrompt";
import { executeToolCall } from "../lib/toolExecutor";
import { generateGroupId } from "../lib/undoManager";
import { mcpClientManager } from "../lib/mcp/clientManager";
import { resolve } from "path";
import { readFileSync, existsSync } from "fs";
import { getUploadsDir } from "../lib/config";

const app = new Hono();

/** Process message attachments into LLM-compatible content parts */
async function processAttachments(
  message: { role: string; content: string; attachments?: Array<{ url: string; name: string; type: string }> }
): { role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> } {
  if (!message.attachments || message.attachments.length === 0) {
    return { role: message.role, content: message.content };
  }

  const contentParts: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];

  // Add the text content first
  if (message.content && message.content !== "(attached files)") {
    contentParts.push({ type: "text", text: message.content });
  }

  for (const att of message.attachments) {
    const filename = att.url.replace("/api/uploads/", "");
    const filePath = resolve(getUploadsDir(), filename);

    if (att.type.startsWith("image/")) {
      // Describe image attachment as text with its URL path
      // The AI can use this URL as start_frame or input_image in generation tools
      contentParts.push({
        type: "text",
        text: `[Attached image: "${att.name}" — available at ${att.url}. Use this path as start_frame for generate_video or input_image for generate_image.]`,
      });
    } else {
      // For documents: read text content and inject it
      if (existsSync(filePath)) {
        const ext = filename.split(".").pop()?.toLowerCase() || "";
        let textContent = "";

        if (["txt", "md", "csv", "json", "xml", "html", "css", "js", "ts", "py", "sh"].includes(ext)) {
          textContent = readFileSync(filePath, "utf-8");
        } else if (ext === "pdf") {
          try {
            const { extractPdfText } = await import("../lib/pdfExtractor");
            textContent = await extractPdfText(filePath, att.name);
          } catch (err) {
            console.error("[chat] PDF parse error:", (err as Error).message);
            textContent = `[PDF document: "${att.name}" — PDF parsing failed: ${(err as Error).message}. Ask the user to share key content as text.]`;
          }
        } else {
          textContent = `[Attached file: "${att.name}" (${att.type})]`;
        }

        if (textContent) {
          contentParts.push({
            type: "text",
            text: `--- Attached document: ${att.name} ---\n${textContent}\n--- End of document ---`,
          });
        }
      }
    }
  }

  if (contentParts.length === 0) {
    return { role: message.role, content: message.content };
  }

  // If only text parts, can simplify to string
  const hasImages = contentParts.some((p) => p.type === "image_url");
  if (!hasImages) {
    return { role: message.role, content: contentParts.map((p) => p.text || "").join("\n") };
  }

  return { role: message.role, content: contentParts };
}

function estimateFullContextUsage(
  conversation: Array<{ role: string; content: string }>,
  toolsJson: string
): number {
  const convTokens = estimateTokens(conversation.map((m) => m.content).join("\n"));
  const toolTokens = estimateTokens(toolsJson);
  return convTokens + toolTokens;
}

function compactToolResults(
  conversation: Array<{
    role: string;
    content: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }>,
  keepRecent: number = 4
): void {
  const toolIndices: number[] = [];
  for (let i = 0; i < conversation.length; i++) {
    if (conversation[i].role === "tool") toolIndices.push(i);
  }
  const toCompact = toolIndices.slice(0, Math.max(0, toolIndices.length - keepRecent));
  for (const idx of toCompact) {
    const msg = conversation[idx];
    try {
      const parsed = JSON.parse(msg.content);
      msg.content = parsed.success
        ? `{"success":true,"result":"(completed)"}`
        : `{"success":false,"result":"(failed)"}`;
    } catch {}
  }
}

app.post("/chat", async (c) => {
  const body = await c.req.json();
  const { messages: clientMessages, projectId, selectedTrackId, selectedClipId, selectedOverlayId } = body;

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
        id: clip.id, type: clip.type, fileName: clip.fileName,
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
  const workflowRows = await db.select().from(schema.workflows);
  const availableWorkflows = workflowRows.map((w) => ({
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
  });

  const tools = getToolDefinitions();
  const externalTools = mcpClientManager.getAllToolDefinitions();
  const allTools = [...tools, ...externalTools];
  const toolsJson = JSON.stringify(allTools);
  // Increase turn budget when executing a plan (each step needs ~2-3 tool calls)
  const maxTurns = activePlanContext?.status === "executing" ? 30 : 15;
  let turnCount = 0;
  let consecutiveErrors = 0;

  // Process attachments on messages (images → base64, documents → text extraction)
  const processedMessages = await Promise.all(clientMessages.map(processAttachments));

  const conversation: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }> = [
    { role: "system", content: systemPrompt },
    ...processedMessages,
  ];

  const contextWindow = await getContextWindowSize();
  const totalTokens = estimateFullContextUsage(conversation, toolsJson);
  const threshold = Math.floor(contextWindow * 0.8);

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      function send(event: string, data: unknown) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: event, ...data as object })}\n\n`)
        );
      }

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

        while (turnCount < maxTurns) {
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

          const llmResponse = await streamChat(conversation as any, allTools as any);
          if (!llmResponse.body) {
            send("error", { message: "No response from LLM" });
            break;
          }

          const reader = llmResponse.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let content = "";
          let thinking = "";
          let toolCalls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];
          let finishReason = "";

          while (true) {
            const { done, value } = await reader.read();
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

          if (finishReason !== "tool_calls" || toolCalls.length === 0) break;

          conversation.push({
            role: "assistant",
            content: content || "",
            tool_calls: toolCalls.map((tc) => ({
              id: tc.id,
              type: "function" as const,
              function: { name: tc.function.name, arguments: tc.function.arguments },
            })),
          });

          for (const tc of toolCalls) {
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

        send("done", {});
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        send("error", { message });
      } finally {
        controller.close();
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

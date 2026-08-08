import { Hono } from "hono";
import { getToolDefinitions, getContextWindowSize, summarizeConversation, getSubAgentsEnabled, getCustomSystemPrompt } from "../lib/llm";
import { db, schema } from "../db/client";
import { eq, and, notInArray, desc } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { getSystemPrompt } from "../lib/systemPrompt";
import { loadAttachedStyleguides } from "../lib/styleguideContext";
import { mcpClientManager } from "../lib/mcp/clientManager";
import {
  getCustomToolConfig,
  buildCustomToolDefinition,
} from "../lib/customTool";
import {
  processAttachments,
  estimateFullContextUsage,
} from "../lib/chatHelpers";
import { getComfyDisabledWorkflowIds } from "../lib/comfyuiClient";
import { parseInputMap, renderMapForAgent } from "../lib/workflowInputMap";
import { capacityFromInputMap } from "../lib/r2vPromptGuide";
import { getAssetForClip, getAssetForOverlay, type ProvenanceSummary } from "../lib/assetProvenance";
import { getDisabledToolBuckets, filterToolsByBuckets } from "../lib/toolBuckets";
import { registry, RunConflictError } from "../lib/agentRuns";
import { runProjectAgentLoop, type ProjectLoopContext } from "../lib/projectAgentLoop";
import { persistUserMessage } from "../lib/chatPersistence";
import { getDelegateToolDefinitions } from "../lib/subAgent";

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
  let selectedClipProvenance: ProvenanceSummary | null = null;
  if (selectedClipId && projectId) {
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, selectedClipId));
    if (clip) {
      selectedClipDetails = {
        id: clip.id, trackId: clip.trackId, type: clip.type,
        fileName: clip.fileName, filePath: clip.filePath,
        offset: clip.offset, duration: clip.duration,
        trimStart: clip.trimStart, trimEnd: clip.trimEnd,
        width: clip.width, height: clip.height, frameRate: clip.frameRate, codec: clip.codec,
      };
      selectedClipProvenance = await getAssetForClip(projectId, clip);
    }
  }

  let selectedOverlayDetails: Record<string, unknown> | undefined;
  let selectedOverlayProvenance: ProvenanceSummary | null = null;
  if (selectedOverlayId && projectId) {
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
      selectedOverlayProvenance = await getAssetForOverlay(projectId, overlay);
    }
  }

  // Load available generation workflows
  const disabledWorkflowIds = await getComfyDisabledWorkflowIds();
  const workflowRows = await db.select().from(schema.workflows);
  const availableWorkflows = workflowRows
    .filter((workflow) => !disabledWorkflowIds.has(workflow.id))
    .map((w) => {
      // Only a confirmed map is advertised. Publishing a draft's fields would
      // invite the agent to pass inputs that prepareWorkflow then ignores.
      const map = w.mapStatus === "confirmed" ? parseInputMap(w.inputMap) : null;
      return {
        id: w.id, name: w.name, description: w.description || "", type: w.workflowType, isDefault: w.isDefault === 1,
        inputContract: map ? renderMapForAgent(map) || undefined : undefined,
        // Scales the r2v prompt guide to this workflow's actual slot count —
        // guidance about a second speaker is noise on a one-audio-slot export.
        // Confirmed maps only, for the same reason as inputContract: a draft's
        // slots are not what prepareWorkflow will actually fill.
        referenceSlots: w.workflowType === "r2v" && map
          ? capacityFromInputMap(w.inputMap) ?? undefined
          : undefined,
      };
    });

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
  let recentAssets: Array<{ id: string; type: string; prompt: string | null; description: string | null; createdAt: string; onTimeline: boolean }> | undefined;
  if (projectId) {
    // DESC, not ASC. This block is labelled "recent" and the agent treats it as
    // "what exists right now" — with an ascending sort it was serving the ten
    // OLDEST assets, so on any project past ten assets the images a user had
    // just attached were invisible and the agent correctly reported it could
    // not see them. Everywhere else in the codebase already sorts desc.
    const assetRows = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, projectId))
      .orderBy(desc(schema.assets.createdAt))
      .limit(20);
    if (assetRows.length > 0) {
      recentAssets = assetRows.map((a) => ({
        id: a.id, type: a.type, prompt: a.prompt, description: a.description || null, createdAt: a.createdAt, onTimeline: a.onTimeline === 1,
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
        description: asset.description || "",
        prompt: asset.prompt, negativePrompt: asset.negativePrompt,
        seed: asset.seed, workflowName: asset.workflowName, workflowId: asset.workflowId,
        generationTool: asset.generationTool,
        generationParams: asset.generationParams ? JSON.parse(asset.generationParams) : null,
        tags: JSON.parse(asset.tags || "[]"),
      };
    }
  }

  const attachedStyleguides = project?.id ? await loadAttachedStyleguides(project.id) : [];

  const subAgentsEnabled = await getSubAgentsEnabled();
  const customInstructions = await getCustomSystemPrompt();

  const systemPrompt = getSystemPrompt({
    projectName: project?.name,
    resolution: project?.resolution || undefined,
    frameRate: project?.frameRate || undefined,
    activePlan: activePlanContext,
    tracks: trackData,
    selectedTrackId,
    selectedClipId,
    selectedClipDetails,
    selectedClipProvenance,
    selectedOverlayId,
    selectedOverlayDetails,
    selectedOverlayProvenance,
    hasTranscriptions,
    hasSceneDescriptions,
    availableWorkflows: availableWorkflows.length > 0 ? availableWorkflows : undefined,
    recentAssets,
    selectedAssetId,
    selectedAssetDetails,
    attachedStyleguides: attachedStyleguides.length > 0 ? attachedStyleguides : undefined,
    subAgentsEnabled,
    customInstructions: customInstructions ?? undefined,
  });

  const baseTools = getToolDefinitions();
  const disabledBuckets = projectId ? await getDisabledToolBuckets(projectId) : new Set<string>();
  const tools = filterToolsByBuckets(baseTools, disabledBuckets);
  const externalTools = mcpClientManager.getAllToolDefinitions();
  const customToolConfig = await getCustomToolConfig();
  const customToolDef = customToolConfig ? buildCustomToolDefinition(customToolConfig) : null;
  const allTools = [
    ...tools,
    ...externalTools,
    ...(customToolDef ? [customToolDef] : []),
    ...(subAgentsEnabled ? getDelegateToolDefinitions() : []),
  ];
  const toolsJson = JSON.stringify(allTools);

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
  const totalTokens = estimateFullContextUsage(conversation as any, toolsJson);
  const threshold = Math.floor(contextWindow * 0.8);

  // Detached run: persist the user turn, create a background run, and fire the
  // loop decoupled from this request so it keeps working when the client
  // navigates to another project. The client subscribes to the run's SSE stream
  // (GET /api/runs/:runId/stream) rather than owning this response.
  if (!projectId) {
    return c.json({ error: "projectId is required for chat" }, 400);
  }

  const ref = { scope: "project" as const, id: projectId };
  const latestUser = clientMessages[clientMessages.length - 1];
  const latestUserContent = typeof latestUser?.content === "string"
    ? latestUser.content
    : Array.isArray(latestUser?.content)
      ? latestUser.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n")
      : "";
  await persistUserMessage(ref, { id: newId(), content: latestUserContent });

  let run;
  try {
    run = await registry.create(ref, { projectId });
  } catch (err) {
    if (err instanceof RunConflictError) {
      return c.json({ error: "a run is already active for this project", runId: err.existingRunId }, 409);
    }
    throw err;
  }

  const loopCtx: ProjectLoopContext = {
    conversation: conversation as ProjectLoopContext["conversation"],
    allTools,
    toolsJson,
    contextWindow,
    threshold,
    totalTokens,
    systemPrompt,
    latestUserContent,
    clientMessageCount: clientMessages.length,
    activePlanContext,
    projectId,
    customToolConfig,
    subAgentsEnabled,
  };

  // Fire and forget — the run owns its lifecycle, event buffer, and persistence.
  void runProjectAgentLoop(run, loopCtx).catch((e) =>
    console.error("[chat] detached run crashed:", (e as Error).message)
  );

  return c.json({ runId: run.id, assistantMsgId: run.assistantMsgId });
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

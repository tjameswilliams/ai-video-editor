import type { Project, Folder, Track, Clip, ClipZoom, EffectWindow, Hotspot, Overlay, Transition, SceneDescription, Transcription, Marker, ChatMessage, HistoryState, UndoRedoResult, Plan, ComfyWorkflowSummary, McpServerInfo, Asset, AssetProvenance, Styleguide, StyleguideAnimation, StyleguideBrandAsset, AttachedStyleguideSummary, ExternalAgentConnection, ExternalAgentMode, ExternalAgentReveal, ExternalAgentsInfo } from "../types";

/**
 * Error thrown for any non-2xx API response. Carries the HTTP status and the
 * parsed JSON body (falling back to raw text) so callers can branch on
 * `err.status`/`err.body` instead of regex-parsing the message string - which
 * silently breaks the moment the message format changes.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly rawText: string;
  /** Parsed JSON body when the server returned JSON, else the raw text. */
  readonly body: unknown;

  constructor(status: number, rawText: string) {
    super(`API error ${status}: ${rawText}`);
    this.name = "ApiError";
    this.status = status;
    this.rawText = rawText;
    let parsed: unknown = rawText;
    try { parsed = rawText ? JSON.parse(rawText) : null; } catch { /* keep raw text */ }
    this.body = parsed;
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json", ...options.headers },
    ...options,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(res.status, text);
  }
  // Tolerate empty bodies (e.g. 204 No Content) without a JSON parse error.
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export const api = {
  // Folders
  listFolders: () => request<Folder[]>("/folders"),
  createFolder: (data: { name: string; parentId?: string }) =>
    request<Folder>("/folders", { method: "POST", body: JSON.stringify(data) }),
  updateFolder: (id: string, data: Record<string, unknown>) =>
    request<Folder>(`/folders/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteFolder: (id: string) =>
    request<{ success: boolean }>(`/folders/${id}`, { method: "DELETE" }),

  // Projects
  listProjects: () => request<Project[]>("/projects"),
  getProject: (id: string) => request<Project>(`/projects/${id}`),
  createProject: (data: { name: string; description?: string; frameRate?: number; resolution?: string }) =>
    request<Project>("/projects", { method: "POST", body: JSON.stringify(data) }),
  updateProject: (id: string, data: Record<string, unknown>) =>
    request<Project>(`/projects/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteProject: (id: string) =>
    request<{ success: boolean }>(`/projects/${id}`, { method: "DELETE" }),
  cloneProject: (id: string, newName?: string) =>
    request<{ success: boolean; project: Project; counts: Record<string, number> }>(
      `/projects/${id}/clone`,
      { method: "POST", body: JSON.stringify({ newName }) },
    ),
  getProjectToolsets: (projectId: string) =>
    request<{
      buckets: Array<{ id: string; label: string; description: string; alwaysOn: boolean; toolCount: number; enabled: boolean }>;
      alwaysOnIds: string[];
    }>(`/projects/${projectId}/toolsets`),
  setProjectToolsets: (projectId: string, disabledBucketIds: string[]) =>
    request<{ success: boolean; disabledBucketIds: string[] }>(
      `/projects/${projectId}/toolsets`,
      { method: "PUT", body: JSON.stringify({ disabledBucketIds }) },
    ),

  // Tracks
  listTracks: (projectId: string) => request<Track[]>(`/projects/${projectId}/tracks`),
  uploadTrack: async (projectId: string, file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`/api/projects/${projectId}/tracks/upload`, { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json() as Promise<Track>;
  },
  updateTrack: (id: string, data: Record<string, unknown>) =>
    request<Track>(`/tracks/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteTrack: (id: string) =>
    request<{ success: boolean }>(`/tracks/${id}`, { method: "DELETE" }),
  reorderTracks: (projectId: string, trackIds: string[]) =>
    request<{ success: boolean }>(`/projects/${projectId}/tracks/reorder`, {
      method: "PUT", body: JSON.stringify({ trackIds }),
    }),

  // Upload a reaction take + captured session → sliced Reaction/Source tracks.
  reactionUpload: async (projectId: string, file: File, session: unknown, anchor = 0) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("session", JSON.stringify(session));
    formData.append("anchor", String(anchor));
    const res = await fetch(`/api/projects/${projectId}/tracks/reaction-upload`, { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Reaction upload failed: ${res.status}`);
    return res.json() as Promise<{ success: boolean; reactionTrackId: string; sourceTrackId: string; reactionClips: number; sourceClips: number }>;
  },
  // Upload clip to existing track (append at end)
  uploadClipToTrack: async (trackId: string, file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch(`/api/tracks/${trackId}/clips/upload`, { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json() as Promise<{ success: boolean; clipId: string }>;
  },
  // Move clip to different track
  moveClip: (clipId: string, targetTrackId: string) =>
    request<{ success: boolean; sourceTrackId: string }>(`/clips/${clipId}/move`, {
      method: "PUT", body: JSON.stringify({ targetTrackId }),
    }),

  // Clips
  stitchClips: (projectId: string, clipIds: string[]) =>
    request<{ clipId: string; mode: "merge" | "concat"; pieces: number; duration?: number }>(
      `/projects/${projectId}/clips/stitch`,
      { method: "POST", body: JSON.stringify({ clipIds }) },
    ),
  duplicateClip: (clipId: string, offset: number) =>
    request<{ success: boolean; clipId: string }>(`/clips/${clipId}/duplicate`, {
      method: "POST", body: JSON.stringify({ offset }),
    }),
  updateClip: (clipId: string, data: Record<string, unknown>) =>
    request<Clip>(`/clips/${clipId}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteClip: (clipId: string) =>
    request<{ success: boolean }>(`/clips/${clipId}`, { method: "DELETE" }),
  splitClip: (trackId: string, clipId: string, time: number) =>
    request<{ success: boolean; result: unknown }>(`/tracks/${trackId}/clips/${clipId}/split`, {
      method: "POST", body: JSON.stringify({ time }),
    }),
  extractAudio: (clipId: string) =>
    request<{ success: boolean; result: unknown }>(`/clips/${clipId}/extract-audio`, { method: "POST" }),
  closeTrackGaps: (trackId: string) =>
    request<{ success: boolean; result: unknown }>(`/tracks/${trackId}/close-gaps`, { method: "POST" }),

  // Downsample source files in place to fit a target resolution
  downsampleTrack: (trackId: string, width: number, height: number) =>
    request<{ files: number; clips: number; skipped: number }>(`/tracks/${trackId}/downsample`, {
      method: "POST", body: JSON.stringify({ width, height }),
    }),
  downsampleClip: (clipId: string, width: number, height: number) =>
    request<{ files: number; clips: number; skipped: number }>(`/clips/${clipId}/downsample`, {
      method: "POST", body: JSON.stringify({ width, height }),
    }),

  freezeFrame: (clipId: string, time: number, duration?: number) =>
    request<{ success: boolean; result: unknown }>(`/clips/${clipId}/freeze-frame`, {
      method: "POST", body: JSON.stringify({ time, duration: duration || 3 }),
    }),

  // Overlays
  listOverlays: (projectId: string) => request<Overlay[]>(`/projects/${projectId}/overlays`),
  createOverlay: (projectId: string, data: Record<string, unknown>) =>
    request<Overlay>(`/projects/${projectId}/overlays`, { method: "POST", body: JSON.stringify(data) }),
  updateOverlay: (id: string, data: Record<string, unknown>) =>
    request<Overlay>(`/overlays/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteOverlay: (id: string) =>
    request<{ success: boolean }>(`/overlays/${id}`, { method: "DELETE" }),
  duplicateOverlay: (id: string, startTime: number) =>
    request<Overlay>(`/overlays/${id}/duplicate`, {
      method: "POST", body: JSON.stringify({ startTime }),
    }),

  // Custom components (LLM-authored infographics)
  getCustomComponentMeta: (hash: string) =>
    request<{ brief: string; createdAt: string; hash: string }>(
      `/custom-components/${hash}/meta`,
    ),
  regenerateCustomComponent: (data: {
    overlayId: string;
    brief: string;
    styleHints?: string;
    useVisionReview?: boolean;
  }) =>
    request<{ overlay: Overlay; componentId: string }>(
      `/custom-components/regenerate`,
      { method: "POST", body: JSON.stringify(data) },
    ),
  /**
   * Scope-agnostic regenerate: runs authoring loop for a brief and returns
   * the new componentId. Callers must update their own binding (overlay row
   * or styleguide_animations.componentHash) afterward.
   */
  regenerateCustomComponentByHash: (
    hash: string,
    data: { brief: string; durationSeconds: number; styleHints?: string; useVisionReview?: boolean },
  ) =>
    request<{ newHash: string; componentId: string }>(
      `/custom-components/${hash}/regenerate`,
      { method: "POST", body: JSON.stringify(data) },
    ),
  getCustomComponentSource: (hash: string) =>
    request<{ source: string; brief: string; createdAt: string; hash: string }>(
      `/custom-components/${hash}/source`,
    ),
  putCustomComponentSource: (
    hash: string,
    data: { source: string; brief?: string },
  ) =>
    request<{ ok: boolean; errors: string[] }>(
      `/custom-components/${hash}/source`,
      { method: "PUT", body: JSON.stringify(data) },
    ),
  smokeRenderCustomComponent: (hash: string) =>
    request<{ ok: boolean; error?: string; frame?: number; bytes?: number; outputPath?: string }>(
      `/custom-components/${hash}/smoke-render`,
      { method: "POST" },
    ),
  forkCustomComponent: (hash: string, overlayId: string) =>
    request<{ newHash: string; componentId: string }>(
      `/custom-components/${hash}/fork`,
      { method: "POST", body: JSON.stringify({ overlayId }) },
    ),
  patchCustomComponentElement: (
    hash: string,
    data: {
      loc: [number, number, number, number];
      styleUpdates: Record<string, string | number | boolean>;
    },
  ) =>
    request<{ ok: boolean; errors: string[]; source: string }>(
      `/custom-components/${hash}/source/element`,
      { method: "PATCH", body: JSON.stringify(data) },
    ),

  // Per-component scoped chat (active while in code-edit mode)
  listCustomComponentMessages: (hash: string) =>
    request<ChatMessage[]>(`/custom-components/${hash}/messages`),
  saveCustomComponentMessage: (hash: string, data: Record<string, unknown>) =>
    request<{ id: string }>(`/custom-components/${hash}/messages`, {
      method: "POST", body: JSON.stringify(data),
    }),
  clearCustomComponentMessages: (hash: string) =>
    request<{ success: boolean }>(`/custom-components/${hash}/messages`, { method: "DELETE" }),

  // Transitions
  listTransitions: (projectId: string) =>
    request<Transition[]>(`/projects/${projectId}/transitions`),
  createTransition: (projectId: string, data: Record<string, unknown>) =>
    request<Transition>(`/projects/${projectId}/transitions`, { method: "POST", body: JSON.stringify(data) }),
  updateTransition: (id: string, data: Record<string, unknown>) =>
    request<Transition>(`/transitions/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteTransition: (id: string) =>
    request<{ success: boolean }>(`/transitions/${id}`, { method: "DELETE" }),

  // Clip zooms
  listClipZooms: (clipId: string) =>
    request<ClipZoom[]>(`/clips/${clipId}/zooms`),
  createClipZoom: (clipId: string, data: Partial<ClipZoom>) =>
    request<ClipZoom>(`/clips/${clipId}/zooms`, { method: "POST", body: JSON.stringify(data) }),
  updateClipZoom: (id: string, data: Partial<ClipZoom>) =>
    request<ClipZoom>(`/clip-zooms/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteClipZoom: (id: string) =>
    request<{ success: boolean }>(`/clip-zooms/${id}`, { method: "DELETE" }),
  trackClipZoom: (clipId: string, data: { time: number; x: number; y: number; scale?: number; fill?: number | null }) =>
    request<{ zoom: ClipZoom; lost: boolean; trackedSeconds: number }>(
      `/clips/${clipId}/zooms/track`,
      { method: "POST", body: JSON.stringify(data) },
    ),
  upscaleClipZoom: (zoomId: string) =>
    request<{ zoom: ClipZoom; clipId: string; from: { width: number; height: number }; to: { width: number; height: number }; model: string; seconds: number; parts: number }>(
      `/clip-zooms/${zoomId}/upscale`,
      { method: "POST" },
    ),
  removeClipZoomUpscale: (zoomId: string) =>
    request<{ ok: boolean }>(`/clip-zooms/${zoomId}/upscale`, { method: "DELETE" }),
  suggestClipZooms: (clipId: string) =>
    request<{ suggestions: Array<Omit<ClipZoom, "id" | "clipId" | "createdAt" | "updatedAt"> & { reason?: string; detectionCount?: number }> }>(
      `/clips/${clipId}/zooms/suggest`,
      { method: "POST" }
    ),

  // Hotspots
  listHotspots: (clipId: string) =>
    request<Hotspot[]>(`/clips/${clipId}/hotspots`),
  createHotspot: (clipId: string, data: Partial<Hotspot>) =>
    request<Hotspot>(`/clips/${clipId}/hotspots`, { method: "POST", body: JSON.stringify(data) }),
  updateHotspot: (id: string, data: Partial<Hotspot>) =>
    request<Hotspot>(`/hotspots/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteHotspot: (id: string) =>
    request<{ success: boolean }>(`/hotspots/${id}`, { method: "DELETE" }),

  // Scene Analysis
  listScenes: (trackId: string) =>
    request<SceneDescription[]>(`/tracks/${trackId}/scenes`),
  analyzeScenes: (trackId: string, threshold?: number) =>
    request<{ success: boolean; result: unknown }>(`/tracks/${trackId}/analyze-scenes`, {
      method: "POST", body: JSON.stringify(threshold ? { threshold } : {}),
    }),

  // Transcriptions
  listTranscriptions: (trackId: string) =>
    request<Transcription[]>(`/tracks/${trackId}/transcriptions`),
  transcribeTrack: (trackId: string, language?: string) =>
    request<{ success: boolean; result: unknown }>(`/tracks/${trackId}/transcribe`, {
      method: "POST", body: JSON.stringify(language ? { language } : {}),
    }),

  // Markers
  listMarkers: (projectId: string) => request<Marker[]>(`/projects/${projectId}/markers`),
  createMarker: (projectId: string, data: { time: number; name?: string; color?: string }) =>
    request<Marker>(`/projects/${projectId}/markers`, { method: "POST", body: JSON.stringify(data) }),
  deleteMarker: (id: string) =>
    request<{ success: boolean }>(`/markers/${id}`, { method: "DELETE" }),

  // Messages
  listMessages: (projectId: string) => request<ChatMessage[]>(`/projects/${projectId}/messages`),
  saveMessage: (projectId: string, data: Record<string, unknown>) =>
    request<ChatMessage>(`/projects/${projectId}/messages`, { method: "POST", body: JSON.stringify(data) }),
  clearMessages: (projectId: string) =>
    request<{ success: boolean }>(`/projects/${projectId}/messages`, { method: "DELETE" }),
  summarizeMessages: (projectId: string) =>
    request<{ summary: string; messageId: string }>("/chat/summarize", {
      method: "POST", body: JSON.stringify({ projectId }),
    }),

  // Detached agent runs - background chat loops that survive navigating away.
  listActiveRuns: (projectId: string) =>
    request<{ runs: Array<{ runId: string; assistantMsgId: string; status: string; projectId: string | null }> }>(
      `/runs/active?projectId=${encodeURIComponent(projectId)}`,
    ),
  cancelRun: (runId: string) =>
    request<{ ok: boolean }>(`/runs/${runId}/cancel`, { method: "POST" }),
  steerRun: (runId: string, content: string) =>
    request<{ ok: boolean; messageId: string }>(`/runs/${runId}/steer`, {
      method: "POST", body: JSON.stringify({ content }),
    }),
  cancelRunToolCall: (runId: string, toolCallId: string) =>
    request<{ ok: boolean }>(`/runs/${runId}/tool-calls/${encodeURIComponent(toolCallId)}/cancel`, { method: "POST" }),
  cancelRunSubagent: (runId: string, delegateId: string) =>
    request<{ ok: boolean }>(`/runs/${runId}/subagents/${encodeURIComponent(delegateId)}/cancel`, { method: "POST" }),

  // Effect timing windows
  createEffectWindow: (owner: { clipId: string } | { trackId: string }, data: Partial<EffectWindow>) =>
    request<EffectWindow>(
      "clipId" in owner ? `/clips/${owner.clipId}/effect-windows` : `/tracks/${owner.trackId}/effect-windows`,
      { method: "POST", body: JSON.stringify(data) },
    ),
  updateEffectWindow: (id: string, data: Partial<EffectWindow>) =>
    request<EffectWindow>(`/effect-windows/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteEffectWindow: (id: string) =>
    request<{ success: boolean }>(`/effect-windows/${id}`, { method: "DELETE" }),

  // Effect bakes (client-rendered GPU effects, remuxed server-side for export)
  getBake: (key: string) =>
    request<{ exists: boolean; storedName?: string }>(`/bakes/${encodeURIComponent(key)}`),
  uploadBake: async (
    key: string,
    h264AnnexB: Blob,
    meta: { frameRate: number; width: number; height: number },
  ): Promise<{ storedName: string }> => {
    const params = new URLSearchParams({
      frameRate: String(meta.frameRate), width: String(meta.width), height: String(meta.height),
    });
    const res = await fetch(`/api/bakes/${encodeURIComponent(key)}?${params}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: h264AnnexB,
    });
    if (!res.ok) throw new Error(`Bake upload failed: ${await res.text()}`);
    return res.json();
  },

  // Export
  exportProject: async (
    projectId: string,
    options: { format?: string; resolution?: string; quality?: string; bakedSources?: Record<string, string> },
    onProgress?: (percent: number, stage: string) => void
  ): Promise<{ downloadUrl: string; fileName: string }> => {
    const res = await fetch(`/api/projects/${projectId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(options),
    });
    if (!res.ok) throw new Error(`Export failed: ${await res.text()}`);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: { downloadUrl: string; fileName: string } | null = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const events = buffer.split("\n\n");
      buffer = events.pop() || "";

      for (const block of events) {
        const lines = block.trim().split("\n");
        let eventType = "";
        let data = "";
        for (const line of lines) {
          if (line.startsWith("event: ")) eventType = line.slice(7);
          else if (line.startsWith("data: ")) data = line.slice(6);
        }
        if (!eventType || !data) continue;
        const parsed = JSON.parse(data);
        if (eventType === "progress" && onProgress) {
          onProgress(parsed.percent, parsed.stage);
        } else if (eventType === "done") {
          result = parsed;
        } else if (eventType === "error") {
          throw new Error(parsed.error || "Export failed");
        }
      }
    }

    if (!result) throw new Error("Export completed without result");
    return result;
  },

  // File uploads
  upload: async (file: File, projectId?: string) => {
    const formData = new FormData();
    formData.append("file", file);
    if (projectId) formData.append("projectId", projectId);
    const res = await fetch("/api/uploads", { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json() as Promise<{ url: string; name: string }>;
  },

  // Kicks off (and caches) a vision describe for a freshly-uploaded image so
  // the chat request itself doesn't have to block on it later. Fire and
  // forget; failures here just mean chat will run the describe inline.
  describeImage: async (storedFilename: string, displayName?: string) => {
    const res = await fetch(`/api/uploads/${storedFilename}/describe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: displayName }),
    });
    if (!res.ok) throw new Error(`Describe failed: ${res.status}`);
    return res.json() as Promise<{ description: string }>;
  },

  // Settings
  getSettings: () => request<Record<string, string>>("/settings"),
  updateSettings: (data: Record<string, string>) =>
    request<Record<string, string>>("/settings", { method: "PUT", body: JSON.stringify(data) }),

  // Update check
  checkForUpdate: () =>
    request<{ current: string; latest: string | null; updateAvailable: boolean; url: string | null; notes: string | null; newApp?: boolean }>(
      "/update-check",
    ),

  // Preflight / onboarding
  preflight: (checks?: string[]) =>
    request<{ ok: boolean; checks: Record<string, { ok: boolean; detail: string; ms: number }> }>(
      `/preflight${checks && checks.length ? `?checks=${checks.join(",")}` : ""}`,
    ),
  llmTest: (data: { apiBaseUrl: string; apiKey?: string; model: string; provider?: string }) =>
    request<{ ok: boolean; detail: string }>("/preflight/llm-test", { method: "POST", body: JSON.stringify(data) }),
  llmModels: (data: { apiBaseUrl: string; apiKey?: string; provider?: string }) =>
    request<{ ok: boolean; detail: string; models: string[] }>("/preflight/llm-models", { method: "POST", body: JSON.stringify(data) }),

  // MCP servers
  listMcpServers: () => request<McpServerInfo[]>("/mcp-servers"),
  addMcpServer: (data: { name: string; command: string; args: string[]; env: Record<string, string>; enabled?: boolean }) =>
    request<McpServerInfo>("/mcp-servers", { method: "POST", body: JSON.stringify(data) }),
  updateMcpServer: (id: string, data: Partial<{ name: string; command: string; args: string[]; env: Record<string, string>; enabled: boolean }>) =>
    request<McpServerInfo>(`/mcp-servers/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteMcpServer: (id: string) =>
    request<{ ok: boolean }>(`/mcp-servers/${id}`, { method: "DELETE" }),

  // External agent connections
  listExternalAgents: () => request<ExternalAgentConnection[]>("/external-agents"),
  createExternalAgent: (data: { name: string; mode: ExternalAgentMode }) =>
    request<ExternalAgentConnection>("/external-agents", { method: "POST", body: JSON.stringify(data) }),
  updateExternalAgent: (id: string, data: Partial<{ name: string; mode: ExternalAgentMode; enabled: boolean }>) =>
    request<ExternalAgentConnection>(`/external-agents/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteExternalAgent: (id: string) =>
    request<{ ok: boolean }>(`/external-agents/${id}`, { method: "DELETE" }),
  revealExternalAgent: (id: string) =>
    request<ExternalAgentReveal>(`/external-agents/${id}/reveal`, { method: "POST" }),
  getExternalAgentsInfo: () => request<ExternalAgentsInfo>("/external-agents/info"),

  // ComfyUI workflows
  listComfyWorkflows: () => request<ComfyWorkflowSummary[]>("/plugins/comfyui/workflows"),
  updateComfyWorkflow: (id: string, data: Record<string, unknown>) =>
    request<ComfyWorkflowSummary>(`/plugins/comfyui/workflows/${id}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),

  // Undo/Redo
  undo: (projectId: string) => request<UndoRedoResult>(`/projects/${projectId}/undo`, { method: "POST" }),
  redo: (projectId: string) => request<UndoRedoResult>(`/projects/${projectId}/redo`, { method: "POST" }),
  getHistory: (projectId: string) => request<HistoryState>(`/projects/${projectId}/history`),

  // Plans
  getActivePlan: (projectId: string) => request<Plan | null>(`/projects/${projectId}/plan`),
  cancelActivePlan: (projectId: string) => request<{ success: boolean }>(`/projects/${projectId}/plan`, { method: "DELETE" }),

  // Assets
  listAssets: (projectId: string, opts?: { type?: string; limit?: number; offset?: number }) => {
    const params = new URLSearchParams({ projectId });
    if (opts?.type) params.set("type", opts.type);
    if (opts?.limit) params.set("limit", String(opts.limit));
    if (opts?.offset) params.set("offset", String(opts.offset));
    return request<Asset[]>(`/assets?${params}`);
  },
  getAsset: (id: string) => request<Asset>(`/assets/${id}`),
  searchAssets: (projectId: string, q: string, type?: string) => {
    const params = new URLSearchParams({ projectId, q });
    if (type) params.set("type", type);
    return request<Asset[]>(`/assets/search?${params}`);
  },
  updateAsset: (id: string, data: { tags?: string[]; favorite?: boolean; fileName?: string; description?: string }) =>
    request<Asset>(`/assets/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  // Re-runs the vision-language model against an image asset and overwrites
  // its description. `prompt` steers the describe; omit for the default
  // generic summary.
  regenerateAssetDescription: (id: string, prompt?: string) =>
    request<Asset>(`/assets/${id}/describe`, {
      method: "POST",
      body: JSON.stringify({ prompt }),
    }),
  deleteAsset: (id: string, deleteFile?: boolean) =>
    request<{ success: boolean }>(`/assets/${id}${deleteFile ? "?deleteFile=true" : ""}`, { method: "DELETE" }),

  // Provenance: given a focused clip or overlay, find the originating
  // generated asset (or null if it's a user upload / non-generated item).
  getAssetProvenance: (
    projectId: string,
    target: { clipId?: string; overlayId?: string },
  ) => {
    const params = new URLSearchParams({ projectId });
    if (target.clipId) params.set("clipId", target.clipId);
    if (target.overlayId) params.set("overlayId", target.overlayId);
    return request<{ provenance: AssetProvenance | null }>(`/assets/provenance?${params}`);
  },
  // Re-run the generator that produced an asset and overwrite the file in
  // place. Omitted overrides fall back to the asset's stored values.
  regenerateAsset: (
    assetId: string,
    data: {
      projectId: string;
      prompt?: string;
      negativePrompt?: string;
      seed?: number;
      workflowId?: string;
      params?: Record<string, unknown>;
    },
  ) =>
    request<{ success: boolean; asset: Asset }>(`/assets/${assetId}/regenerate`, {
      method: "POST", body: JSON.stringify(data),
    }),

  // Media file URL. Idempotent: image overlays store their reference
  // inconsistently - a bare filename in `filePath` (drag-drop) or an already
  // built `/api/uploads/<file>` URL in `src` (schema/LLM `image.basic` flow).
  // Passing an already-prefixed value (or an absolute/data URL) through must
  // return it unchanged, otherwise it becomes `/api/uploads//api/uploads/...`
  // and 404s in the preview.
  mediaUrl: (filePath: string) => {
    if (/^([a-z]+:)?\/\//i.test(filePath) || filePath.startsWith("data:")) return filePath;
    const name = filePath.replace(/^\/api\/uploads\//, "").replace(/^\/+/, "");
    return `/api/uploads/${name}`;
  },

  // Styleguides
  listStyleguides: () => request<Styleguide[]>("/styleguides"),
  getStyleguide: (id: string) => request<Styleguide>(`/styleguides/${id}`),
  createStyleguide: (data: { name?: string; description?: string; markdown?: string }) =>
    request<Styleguide>("/styleguides", { method: "POST", body: JSON.stringify(data) }),
  updateStyleguide: (id: string, data: { name?: string; description?: string; markdown?: string }) =>
    request<Styleguide>(`/styleguides/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deleteStyleguide: (id: string) =>
    request<{ success: boolean }>(`/styleguides/${id}`, { method: "DELETE" }),

  // Styleguide brand assets
  uploadStyleguideAsset: async (styleguideId: string, file: File, role: string, label?: string) => {
    const formData = new FormData();
    formData.append("file", file);
    formData.append("role", role);
    if (label) formData.append("label", label);
    const res = await fetch(`/api/styleguides/${styleguideId}/assets`, { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json() as Promise<StyleguideBrandAsset>;
  },
  updateStyleguideAsset: (styleguideId: string, assetId: string, data: { role?: string; label?: string; order?: number }) =>
    request<StyleguideBrandAsset>(`/styleguides/${styleguideId}/assets/${assetId}`, {
      method: "PATCH", body: JSON.stringify(data),
    }),
  deleteStyleguideAsset: (styleguideId: string, assetId: string) =>
    request<{ success: boolean }>(`/styleguides/${styleguideId}/assets/${assetId}`, { method: "DELETE" }),

  // Styleguide animations
  listStyleguideAnimations: (styleguideId: string) =>
    request<StyleguideAnimation[]>(`/styleguides/${styleguideId}/animations`),
  updateStyleguideAnimation: (styleguideId: string, animId: string, data: Record<string, unknown>) =>
    request<StyleguideAnimation>(`/styleguides/${styleguideId}/animations/${animId}`, {
      method: "PATCH", body: JSON.stringify(data),
    }),
  deleteStyleguideAnimation: (styleguideId: string, animId: string) =>
    request<{ success: boolean }>(`/styleguides/${styleguideId}/animations/${animId}`, { method: "DELETE" }),

  // Styleguide chat messages
  listStyleguideMessages: (styleguideId: string) =>
    request<ChatMessage[]>(`/styleguides/${styleguideId}/messages`),
  saveStyleguideMessage: (styleguideId: string, data: Record<string, unknown>) =>
    request<{ id: string }>(`/styleguides/${styleguideId}/messages`, {
      method: "POST", body: JSON.stringify(data),
    }),
  clearStyleguideMessages: (styleguideId: string) =>
    request<{ success: boolean }>(`/styleguides/${styleguideId}/messages`, { method: "DELETE" }),

  // Project ↔ styleguide attachment
  listProjectStyleguides: (projectId: string) =>
    request<AttachedStyleguideSummary[]>(`/projects/${projectId}/styleguides`),
  attachStyleguide: (projectId: string, styleguideId: string) =>
    request<{ success: boolean }>(`/projects/${projectId}/styleguides`, {
      method: "POST", body: JSON.stringify({ styleguideId }),
    }),
  detachStyleguide: (projectId: string, styleguideId: string) =>
    request<{ success: boolean }>(`/projects/${projectId}/styleguides/${styleguideId}`, { method: "DELETE" }),
};

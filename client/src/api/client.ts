import type { Project, Track, Clip, Overlay, Transition, SceneDescription, Transcription, Marker, ChatMessage, HistoryState, UndoRedoResult, Plan } from "../types";

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api${path}`, {
    headers: { "Content-Type": "application/json", ...options.headers },
    ...options,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`API error ${res.status}: ${text}`);
  }
  return res.json();
}

export const api = {
  // Projects
  listProjects: () => request<Project[]>("/projects"),
  getProject: (id: string) => request<Project>(`/projects/${id}`),
  createProject: (data: { name: string; description?: string }) =>
    request<Project>("/projects", { method: "POST", body: JSON.stringify(data) }),
  updateProject: (id: string, data: Record<string, unknown>) =>
    request<Project>(`/projects/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteProject: (id: string) =>
    request<{ success: boolean }>(`/projects/${id}`, { method: "DELETE" }),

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

  // Clips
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

  // Transitions
  listTransitions: (projectId: string) =>
    request<Transition[]>(`/projects/${projectId}/transitions`),
  createTransition: (projectId: string, data: Record<string, unknown>) =>
    request<Transition>(`/projects/${projectId}/transitions`, { method: "POST", body: JSON.stringify(data) }),
  updateTransition: (id: string, data: Record<string, unknown>) =>
    request<Transition>(`/transitions/${id}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteTransition: (id: string) =>
    request<{ success: boolean }>(`/transitions/${id}`, { method: "DELETE" }),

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

  // Export
  exportProject: async (
    projectId: string,
    options: { format?: string },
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
  upload: async (file: File) => {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch("/api/uploads", { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    return res.json() as Promise<{ url: string; name: string }>;
  },

  // Settings
  getSettings: () => request<Record<string, string>>("/settings"),
  updateSettings: (data: Record<string, string>) =>
    request<Record<string, string>>("/settings", { method: "PUT", body: JSON.stringify(data) }),

  // Undo/Redo
  undo: (projectId: string) => request<UndoRedoResult>(`/projects/${projectId}/undo`, { method: "POST" }),
  redo: (projectId: string) => request<UndoRedoResult>(`/projects/${projectId}/redo`, { method: "POST" }),
  getHistory: (projectId: string) => request<HistoryState>(`/projects/${projectId}/history`),

  // Plans
  getActivePlan: (projectId: string) => request<Plan | null>(`/projects/${projectId}/plan`),
  cancelActivePlan: (projectId: string) => request<{ success: boolean }>(`/projects/${projectId}/plan`, { method: "DELETE" }),

  // Media file URL
  mediaUrl: (filePath: string) => `/api/uploads/${filePath}`,
};

import type { StateCreator } from "zustand";
import { nanoid } from "nanoid";
import { api } from "../api/client";
import type { ChatMessage, ChatAttachment, Plan, QueuedPrompt } from "../types";
import {
  sendChatMessage as chatStreamSend,
  stopStreaming as chatStreamStop,
  retryLastMessage as chatStreamRetry,
  cancelToolCall as chatStreamCancelToolCall,
  cancelSubagent as chatStreamCancelSubagent,
  steerPrompt as chatStreamSteer,
  drainQueuedPrompts,
} from "../lib/chatStream";
import type { AppState } from "./index";

// Persisted rows carry attachments as a JSON string; in-memory rows (or a
// row saved before the column existed) may be an array, null, or absent.
function parseAttachments(raw: unknown): ChatAttachment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as ChatAttachment[]) : undefined;
  } catch {
    return undefined;
  }
}

export interface ChatSlice {
  messages: ChatMessage[];
  isStreaming: boolean;
  isSummarizing: boolean;
  messagesLoaded: boolean;
  contextStatus: { used: number; total: number } | null;
  activePlan: Plan | null;
  queuedPrompts: QueuedPrompt[];
  loadMessages: () => Promise<void>;
  sendChatMessage: (content: string, attachments?: ChatAttachment[]) => Promise<void>;
  queuePrompt: (content: string, attachments?: ChatAttachment[]) => void;
  removeQueuedPrompt: (id: string) => void;
  steerQueuedPrompt: (id: string) => Promise<void>;
  stopStreaming: () => void;
  cancelToolCall: (toolCallId: string) => void;
  cancelSubagent: (delegateId: string) => void;
  clearMessages: () => Promise<void>;
  summarizeChat: () => Promise<void>;
  retryLastMessage: () => void;
  loadActivePlan: () => Promise<void>;
  cancelActivePlan: () => Promise<void>;
}

export const createChatSlice: StateCreator<AppState, [], [], ChatSlice> = (set, get) => ({
  messages: [],
  isStreaming: false,
  isSummarizing: false,
  messagesLoaded: false,
  contextStatus: null,
  activePlan: null,
  queuedPrompts: [],

  loadMessages: async () => {
    if (get().isStreaming) { set({ messagesLoaded: true }); return; }
    // Mode precedence: component (code-edit mode) > styleguide > project.
    const editingHash = get().editingComponentHash;
    const styleguideId = get().activeStyleguideId;
    const project = get().project;
    const fetcher = editingHash
      ? () => api.listCustomComponentMessages(editingHash)
      : styleguideId
        ? () => api.listStyleguideMessages(styleguideId)
        : project
          ? () => api.listMessages(project.id)
          : null;
    if (!fetcher) { set({ messages: [], messagesLoaded: true }); return; }
    try {
      const rows = await fetcher();
      const messages: ChatMessage[] = rows.map((r) => ({
        id: r.id, role: r.role, content: r.content,
        thinking: r.thinking || undefined,
        segments: typeof r.segments === "string" ? JSON.parse(r.segments) : r.segments,
        toolCalls: typeof r.toolCalls === "string" ? JSON.parse(r.toolCalls) : r.toolCalls,
        attachments: parseAttachments((r as { attachments?: unknown }).attachments),
        timestamp: r.createdAt,
      }));
      set({ messages, messagesLoaded: true });
    } catch { set({ messagesLoaded: true }); }
  },

  sendChatMessage: (content, attachments) => chatStreamSend(content, attachments),

  queuePrompt: (content, attachments) => {
    if (!get().isStreaming) {
      // The run finished between the submit and this call: send directly.
      void chatStreamSend(content, attachments);
      return;
    }
    set({ queuedPrompts: [...get().queuedPrompts, { id: nanoid(), content, attachments }] });
  },

  removeQueuedPrompt: (id) => {
    set({ queuedPrompts: get().queuedPrompts.filter((p) => p.id !== id) });
  },

  steerQueuedPrompt: async (id) => {
    const prompt = get().queuedPrompts.find((p) => p.id === id);
    if (!prompt) return;
    const ok = await chatStreamSteer(prompt.content);
    if (ok) {
      set({ queuedPrompts: get().queuedPrompts.filter((p) => p.id !== id) });
    } else if (!get().isStreaming) {
      // No live run to steer into: fall back to the normal completion drain.
      drainQueuedPrompts();
    }
  },

  stopStreaming: () => chatStreamStop(),
  cancelToolCall: (toolCallId) => chatStreamCancelToolCall(toolCallId),
  cancelSubagent: (delegateId) => chatStreamCancelSubagent(delegateId),
  retryLastMessage: () => chatStreamRetry(),

  clearMessages: async () => {
    const editingHash = get().editingComponentHash;
    const styleguideId = get().activeStyleguideId;
    const p = get().project;
    if (editingHash) {
      api.clearCustomComponentMessages(editingHash).catch((e) => console.error("[store] clear component messages failed", e));
    } else if (styleguideId) {
      api.clearStyleguideMessages(styleguideId).catch((e) => console.error("[store] clear styleguide messages failed", e));
    } else if (p) {
      api.clearMessages(p.id).catch((e) => console.error("[store] clear messages failed", e));
      if (get().activePlan) {
        api.cancelActivePlan(p.id).catch((e) => console.error("[store] cancel plan failed", e));
      }
    }
    set({ messages: [], messagesLoaded: true, contextStatus: null, activePlan: null, queuedPrompts: [] });
  },

  summarizeChat: async () => {
    const pid = get().project?.id;
    if (!pid || get().isSummarizing || get().isStreaming) return;
    set({ isSummarizing: true });
    try {
      const { summary, messageId } = await api.summarizeMessages(pid);
      set({ messages: [{ id: messageId, role: "system", content: summary, timestamp: new Date().toISOString() }] });
    } finally { set({ isSummarizing: false }); }
  },

  loadActivePlan: async () => {
    const project = get().project;
    if (!project) { set({ activePlan: null }); return; }
    try {
      const plan = await api.getActivePlan(project.id);
      set({ activePlan: plan });
    } catch {
      set({ activePlan: null });
    }
  },

  cancelActivePlan: async () => {
    const project = get().project;
    if (!project) return;
    api.cancelActivePlan(project.id).catch((e) => console.error("[store] cancel plan failed", e));
    set({ activePlan: null });
  },
});

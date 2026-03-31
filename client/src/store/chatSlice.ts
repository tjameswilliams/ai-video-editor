import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { ChatMessage, ChatAttachment, Plan } from "../types";
import {
  sendChatMessage as chatStreamSend,
  stopStreaming as chatStreamStop,
  retryLastMessage as chatStreamRetry,
} from "../lib/chatStream";
import type { AppState } from "./index";

export interface ChatSlice {
  messages: ChatMessage[];
  isStreaming: boolean;
  isSummarizing: boolean;
  messagesLoaded: boolean;
  contextStatus: { used: number; total: number } | null;
  activePlan: Plan | null;
  loadMessages: () => Promise<void>;
  sendChatMessage: (content: string, attachments?: ChatAttachment[]) => Promise<void>;
  stopStreaming: () => void;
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

  loadMessages: async () => {
    if (get().isStreaming) { set({ messagesLoaded: true }); return; }
    const project = get().project;
    if (!project) { set({ messagesLoaded: true }); return; }
    try {
      const rows = await api.listMessages(project.id);
      const messages: ChatMessage[] = rows.map((r) => ({
        id: r.id, role: r.role, content: r.content,
        thinking: r.thinking || undefined,
        segments: typeof r.segments === "string" ? JSON.parse(r.segments) : r.segments,
        toolCalls: typeof r.toolCalls === "string" ? JSON.parse(r.toolCalls) : r.toolCalls,
        timestamp: r.createdAt,
      }));
      set({ messages, messagesLoaded: true });
    } catch { set({ messagesLoaded: true }); }
  },

  sendChatMessage: (content, attachments) => chatStreamSend(content, attachments),
  stopStreaming: () => chatStreamStop(),
  retryLastMessage: () => chatStreamRetry(),

  clearMessages: async () => {
    const p = get().project;
    if (p) {
      api.clearMessages(p.id).catch((e) => console.error("[store] clear messages failed", e));
      if (get().activePlan) {
        api.cancelActivePlan(p.id).catch((e) => console.error("[store] cancel plan failed", e));
      }
    }
    set({ messages: [], messagesLoaded: true, contextStatus: null, activePlan: null });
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

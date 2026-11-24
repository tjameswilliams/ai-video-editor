import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import type { ConversationRef } from "./conversationKey";

/**
 * Server-owned persistence of project chat messages. Previously the client
 * wrote messages after a stream finished; for background runs that survive the
 * client switching away, the server must own this - the client may be gone when
 * the run completes. Only the "project" scope is detached today, so this writes
 * to chat_messages.
 */

export type MessageStatus = "streaming" | "complete";

export interface StoredMessage {
  id: string;
  role: string;
  content: string;
  thinking?: string | null;
  toolCalls?: unknown; // serialized to JSON if not already a string
  segments?: unknown;
  attachments?: unknown;
  status?: MessageStatus;
  createdAt?: string;
}

function toJsonOrNull(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

/**
 * Insert-or-update a message by id. Upsert (not plain insert) so a "streaming"
 * assistant placeholder can later be finalized to "complete" under the same id.
 */
export async function upsertMessage(ref: ConversationRef, msg: StoredMessage): Promise<void> {
  const row = {
    id: msg.id,
    projectId: ref.id,
    role: msg.role,
    content: msg.content || "",
    thinking: msg.thinking ?? null,
    toolCalls: toJsonOrNull(msg.toolCalls),
    segments: toJsonOrNull(msg.segments),
    attachments: toJsonOrNull(msg.attachments),
    status: msg.status ?? "complete",
    createdAt: msg.createdAt || new Date().toISOString(),
  };
  await db.insert(schema.chatMessages).values(row).onConflictDoUpdate({
    target: schema.chatMessages.id,
    set: {
      role: row.role,
      content: row.content,
      thinking: row.thinking,
      toolCalls: row.toolCalls,
      segments: row.segments,
      attachments: row.attachments,
      status: row.status,
    },
  });
}

export function persistUserMessage(ref: ConversationRef, msg: Omit<StoredMessage, "status" | "role">): Promise<void> {
  return upsertMessage(ref, { ...msg, role: "user", status: "complete" });
}

/** Write the streaming placeholder so an interrupted run leaves a visible row. */
export function beginAssistantMessage(ref: ConversationRef, id: string): Promise<void> {
  return upsertMessage(ref, { id, role: "assistant", content: "", status: "streaming" });
}

export function finalizeAssistantMessage(ref: ConversationRef, msg: Omit<StoredMessage, "status" | "role">): Promise<void> {
  return upsertMessage(ref, { ...msg, role: "assistant", status: "complete" });
}

/** Delete one message by id (dropping an empty placeholder on steer rotation). */
export async function deleteMessage(_ref: ConversationRef, id: string): Promise<void> {
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.id, id));
}

/** Delete every message in a project conversation (mid-stream summarize path). */
export async function clearConversation(ref: ConversationRef): Promise<void> {
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, ref.id));
}

/**
 * On boot no in-memory runs exist, so any assistant message still marked
 * "streaming" was orphaned by a restart. Flip them to "complete" so the UI
 * stops showing them as in-flight. Returns the number of rows touched.
 */
export async function reconcileStreamingMessages(): Promise<number> {
  const res = await db.update(schema.chatMessages)
    .set({ status: "complete" })
    .where(eq(schema.chatMessages.status, "streaming"));
  return (res as any)?.changes ?? (res as any)?.rowsAffected ?? 0;
}

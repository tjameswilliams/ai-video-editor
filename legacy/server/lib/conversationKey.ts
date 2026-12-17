/**
 * A conversation is a thing the agent chats against. Today the only *detached*
 * scope is "project" (the main chat thread persisted in chat_messages); the type
 * is left open so styleguide/component threads can be moved onto the run
 * registry later without reshaping every call site.
 *
 * A ConversationKey is the stable identity of a conversation across the run
 * registry and persistence. Serialized as "<scope>:<id>" so it can be a Map key.
 */
export type ConversationScope = "project";

export interface ConversationRef {
  scope: ConversationScope;
  id: string;
}

export type ConversationKey = string; // `${scope}:${id}`

const SCOPES: ConversationScope[] = ["project"];

export function makeConversationKey(scope: ConversationScope, id: string): ConversationKey {
  if (!SCOPES.includes(scope)) throw new Error(`invalid conversation scope: ${scope}`);
  if (!id) throw new Error("conversation id is required");
  return `${scope}:${id}`;
}

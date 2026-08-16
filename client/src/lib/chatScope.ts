/**
 * A chat turn can be scoped to one of three targets: a custom component being
 * edited, a styleguide conversation, or the project. The scope is snapshotted
 * once at the start of a turn so a mid-stream "Done" click can't redirect where
 * the user message, the assistant message, and post-tool side effects are saved
 * - they must all resolve to the SAME target. Centralizing the precedence here
 * keeps those call sites from drifting apart.
 */
export interface ChatScope {
  editingHash?: string | null;
  styleguideId?: string | null;
  projectId?: string | null;
}

export type ChatSaveTarget = "component" | "styleguide" | "project" | null;

export function resolveChatSaveTarget(scope: ChatScope): ChatSaveTarget {
  if (scope.editingHash) return "component";
  if (scope.styleguideId) return "styleguide";
  if (scope.projectId) return "project";
  return null;
}

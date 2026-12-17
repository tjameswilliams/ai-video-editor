import { EventEmitter } from "events";

/**
 * In-process broadcast bus for things the UI needs to notice without a page
 * refresh. Mutations that arrive from outside the web client (the external
 * agent MCP surface, background runs) publish here; GET /api/events streams
 * them to every connected client as server-sent events.
 */

export type AppEvent =
  | { type: "project_created"; projectId: string }
  | { type: "project_updated"; projectId: string }
  | { type: "project_deleted"; projectId: string }
  | { type: "folders_changed" }
  | { type: "asset_created"; projectId: string; assetId: string }
  | { type: "asset_updated"; projectId: string; assetId: string }
  | { type: "run_started"; projectId: string; runId: string; assistantMsgId: string };

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

export function publishAppEvent(event: AppEvent): void {
  emitter.emit("event", event);
}

export function subscribeAppEvents(listener: (event: AppEvent) => void): () => void {
  emitter.on("event", listener);
  return () => emitter.off("event", listener);
}

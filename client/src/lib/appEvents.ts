import { useStore } from "../store";

/**
 * Subscribes to the server's global change feed (GET /api/events) and
 * refreshes whichever pane an out-of-band change touched. "Out of band"
 * means something this window did not do itself: an external agent creating
 * a project or attaching images over MCP, a run it started, another window's
 * edits. Without this the sidebar, asset library, and chat pane only catch
 * up on a full reload.
 */

type AppEvent =
  | { type: "project_created"; projectId: string }
  | { type: "project_updated"; projectId: string }
  | { type: "project_deleted"; projectId: string }
  | { type: "folders_changed" }
  | { type: "asset_created"; projectId: string; assetId: string }
  | { type: "asset_updated"; projectId: string; assetId: string }
  | { type: "run_started"; projectId: string; runId: string; assistantMsgId: string };

let source: EventSource | null = null;
let assetsReloadTimer: ReturnType<typeof setTimeout> | null = null;
let projectsReloadTimer: ReturnType<typeof setTimeout> | null = null;

// Bursts (an agent attaching five images, a describe landing per image) are
// collapsed into one fetch.
function scheduleAssetsReload() {
  if (assetsReloadTimer) return;
  assetsReloadTimer = setTimeout(() => {
    assetsReloadTimer = null;
    void useStore.getState().loadAssets();
  }, 300);
}

function scheduleProjectsReload(alsoFolders: boolean) {
  if (projectsReloadTimer) return;
  projectsReloadTimer = setTimeout(() => {
    projectsReloadTimer = null;
    void useStore.getState().loadProjects();
    if (alsoFolders) void useStore.getState().loadFolders();
  }, 150);
}

async function handleRunStarted(ev: Extract<AppEvent, { type: "run_started" }>) {
  const state = useStore.getState();
  if (state.project?.id !== ev.projectId) return;
  // Our own send set isStreaming before the POST returned, so this is only
  // reached for runs started elsewhere (MCP, another window).
  if (state.isStreaming) return;
  const chatStream = await import("./chatStream");
  // Pull the persisted user turn (with its attachments) into the pane, then
  // stream the assistant reply the same way a reattach after navigation does.
  await state.loadMessages();
  await chatStream.reattachActiveRun();
}

function handleEvent(ev: AppEvent) {
  const state = useStore.getState();
  switch (ev.type) {
    case "project_created":
      scheduleProjectsReload(false);
      // A fresh install, or a window that lost its project: show the project
      // the external agent just created instead of an empty editor.
      if (!state.project && !state.activeStyleguideId && !state.editingComponentHash) {
        void state.loadProject(ev.projectId);
      }
      break;
    case "project_updated":
      scheduleProjectsReload(false);
      break;
    case "project_deleted":
      if (state.project?.id === ev.projectId) {
        useStore.setState({ project: null, tracks: [], messages: [] });
      }
      scheduleProjectsReload(false);
      break;
    case "folders_changed":
      scheduleProjectsReload(true);
      break;
    case "asset_created":
    case "asset_updated":
      if (state.project?.id === ev.projectId) scheduleAssetsReload();
      break;
    case "run_started":
      void handleRunStarted(ev);
      break;
  }
}

export function startAppEvents(): () => void {
  if (source) return stopAppEvents;
  if (typeof EventSource === "undefined") return () => {};
  source = new EventSource("/api/events");
  source.onmessage = (msg) => {
    let parsed: AppEvent | null = null;
    try {
      parsed = JSON.parse(msg.data) as AppEvent;
    } catch {
      return;
    }
    if (parsed && typeof parsed.type === "string") handleEvent(parsed);
  };
  // EventSource reconnects on its own after an error; nothing to do here
  // beyond keeping the handle so stop() can close it.
  return stopAppEvents;
}

export function stopAppEvents() {
  if (source) {
    source.close();
    source = null;
  }
}

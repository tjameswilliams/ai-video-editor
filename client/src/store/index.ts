import { create } from "zustand";
import { api } from "../api/client";
import { createProjectSlice, type ProjectSlice } from "./projectSlice";
import { createTrackSlice, type TrackSlice } from "./trackSlice";
import { createTransportSlice, type TransportSlice } from "./transportSlice";
import { createChatSlice, type ChatSlice } from "./chatSlice";
import { createExportSlice, type ExportSlice } from "./exportSlice";
import { createSelectionSlice, type SelectionSlice } from "./selectionSlice";
import { createOverlaySlice, type OverlaySlice } from "./overlaySlice";
import { createFolderSlice, type FolderSlice } from "./folderSlice";
import { createAssetSlice, type AssetSlice } from "./assetSlice";
import { createStyleguideSlice, type StyleguideSlice } from "./styleguideSlice";
import { createRemotionEditorSlice, type RemotionEditorSlice } from "./remotionEditorSlice";
import type { Marker, ComfyWorkflowSummary } from "../types";

interface WorkflowSlice {
  workflows: ComfyWorkflowSummary[];
  loadingWorkflows: boolean;
  loadWorkflows: () => Promise<void>;
  toggleWorkflow: (id: string, enabled: boolean) => Promise<void>;
}

interface UndoSlice {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  refreshUndoState: () => Promise<void>;
}

interface SettingsSlice {
  settings: Record<string, string>;
  /** True once the first loadSettings round-trip has completed - before that, {} means "unknown", not "unconfigured". */
  settingsLoaded: boolean;
  loadSettings: () => Promise<void>;
  updateSettings: (data: Record<string, string>) => Promise<void>;
  showSettings: boolean;
  setShowSettings: (v: boolean) => void;
  /**
   * Request to open a workflow mapping session. Set from anywhere (e.g. a failed
   * generation in chat); SettingsModal opens on the ComfyUI tab and hands it to
   * the mapping panel, then clears it.
   */
  pendingWorkflowMapping: { workflowId: string; trigger: "upload" | "replace" | "manual" | "failure"; context?: string | null } | null;
  requestWorkflowMapping: (req: { workflowId: string; trigger: "upload" | "replace" | "manual" | "failure"; context?: string | null }) => void;
  clearWorkflowMappingRequest: () => void;
  showProjectSettings: boolean;
  setShowProjectSettings: (v: boolean) => void;
}

interface MarkerSlice {
  markers: Marker[];
  loadMarkers: () => Promise<void>;
  addMarker: (time: number, name?: string, color?: string) => Promise<void>;
  deleteMarker: (id: string) => Promise<void>;
}

export type AppState =
  & ProjectSlice
  & TrackSlice
  & TransportSlice
  & ChatSlice
  & ExportSlice
  & SelectionSlice
  & OverlaySlice
  & FolderSlice
  & AssetSlice
  & StyleguideSlice
  & RemotionEditorSlice
  & UndoSlice
  & SettingsSlice
  & MarkerSlice
  & WorkflowSlice;

export const useStore = create<AppState>((...a) => {
  const [set, get] = a;
  return {
    ...createProjectSlice(...a),
    ...createTrackSlice(...a),
    ...createTransportSlice(...a),
    ...createChatSlice(...a),
    ...createExportSlice(...a),
    ...createSelectionSlice(...a),
    ...createOverlaySlice(...a),
    ...createFolderSlice(...a),
    ...createAssetSlice(...a),
    ...createStyleguideSlice(...a),
    ...createRemotionEditorSlice(...a),

    // Undo/Redo
    canUndo: false,
    canRedo: false,
    undo: async () => {
      const project = get().project;
      if (!project) return;
      try {
        const result = await api.undo(project.id);
        set({ canUndo: result.canUndo, canRedo: result.canRedo });
        if (result.success) await get().loadTracks();
      } catch (e) { console.error("[store] undo failed", e); }
    },
    redo: async () => {
      const project = get().project;
      if (!project) return;
      try {
        const result = await api.redo(project.id);
        set({ canUndo: result.canUndo, canRedo: result.canRedo });
        if (result.success) await get().loadTracks();
      } catch (e) { console.error("[store] redo failed", e); }
    },
    refreshUndoState: async () => {
      const project = get().project;
      if (!project) return;
      try {
        const history = await api.getHistory(project.id);
        set({ canUndo: history.canUndo, canRedo: history.canRedo });
      } catch {}
    },

    // Settings
    settings: {},
    settingsLoaded: false,
    loadSettings: async () => {
      const settings = await api.getSettings();
      set({ settings, settingsLoaded: true });
    },
    updateSettings: async (data) => {
      const settings = await api.updateSettings(data);
      set({ settings });
    },
    showSettings: false,
    setShowSettings: (v) => set({ showSettings: v }),
    pendingWorkflowMapping: null,
    requestWorkflowMapping: (req) => set({ pendingWorkflowMapping: req, showSettings: true }),
    clearWorkflowMappingRequest: () => set({ pendingWorkflowMapping: null }),
    showProjectSettings: false,
    setShowProjectSettings: (v) => set({ showProjectSettings: v }),

    // Workflows
    workflows: [],
    loadingWorkflows: false,
    loadWorkflows: async () => {
      set({ loadingWorkflows: true });
      try {
        const workflows = await api.listComfyWorkflows();
        set({ workflows });
      } catch {}
      set({ loadingWorkflows: false });
    },
    toggleWorkflow: async (id, enabled) => {
      const updated = await api.updateComfyWorkflow(id, { enabled });
      set({
        workflows: get().workflows.map((wf) =>
          wf.id === id ? { ...wf, enabled: updated.enabled } : wf
        ),
      });
    },

    // Markers
    markers: [],
    loadMarkers: async () => {
      const project = get().project;
      if (!project) return;
      const markers = await api.listMarkers(project.id);
      set({ markers });
    },
    addMarker: async (time, name, color) => {
      const project = get().project;
      if (!project) return;
      await api.createMarker(project.id, { time, name, color });
      await get().loadMarkers();
    },
    deleteMarker: async (id) => {
      await api.deleteMarker(id);
      await get().loadMarkers();
    },
  };
});

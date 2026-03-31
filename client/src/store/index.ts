import { create } from "zustand";
import { api } from "../api/client";
import { createProjectSlice, type ProjectSlice } from "./projectSlice";
import { createTrackSlice, type TrackSlice } from "./trackSlice";
import { createTransportSlice, type TransportSlice } from "./transportSlice";
import { createChatSlice, type ChatSlice } from "./chatSlice";
import { createExportSlice, type ExportSlice } from "./exportSlice";
import { createSelectionSlice, type SelectionSlice } from "./selectionSlice";
import { createOverlaySlice, type OverlaySlice } from "./overlaySlice";
import type { Marker } from "../types";

interface UndoSlice {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  refreshUndoState: () => Promise<void>;
}

interface SettingsSlice {
  settings: Record<string, string>;
  loadSettings: () => Promise<void>;
  updateSettings: (data: Record<string, string>) => Promise<void>;
  showSettings: boolean;
  setShowSettings: (v: boolean) => void;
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
  & UndoSlice
  & SettingsSlice
  & MarkerSlice;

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
    loadSettings: async () => {
      const settings = await api.getSettings();
      set({ settings });
    },
    updateSettings: async (data) => {
      const settings = await api.updateSettings(data);
      set({ settings });
    },
    showSettings: false,
    setShowSettings: (v) => set({ showSettings: v }),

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

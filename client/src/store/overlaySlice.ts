import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { Overlay } from "../types";
import type { AppState } from "./index";

export interface OverlaySlice {
  selectedOverlayId: string | null;
  selectOverlay: (id: string | null) => void;
  createOverlay: (data: Record<string, unknown>) => Promise<Overlay>;
  updateOverlay: (id: string, data: Record<string, unknown>) => Promise<void>;
  deleteOverlay: (id: string) => Promise<void>;
}

export const createOverlaySlice: StateCreator<AppState, [], [], OverlaySlice> = (set, get) => ({
  selectedOverlayId: null,

  selectOverlay: (id) => set({ selectedOverlayId: id }),

  createOverlay: async (data) => {
    const project = get().project;
    if (!project) throw new Error("No project selected");
    const overlay = await api.createOverlay(project.id, data);
    await get().loadTracks();
    return overlay;
  },

  updateOverlay: async (id, data) => {
    await api.updateOverlay(id, data);
    await get().loadTracks();
  },

  deleteOverlay: async (id) => {
    // Find the track containing this overlay before deletion
    const trackId = get().tracks.find((t) => (t.overlays || []).some((o) => o.id === id))?.id;
    if (get().selectedOverlayId === id) {
      set({ selectedOverlayId: null });
    }
    await api.deleteOverlay(id);
    await get().loadTracks();
    // Check if the track is now empty
    if (trackId) {
      const track = get().tracks.find((t) => t.id === trackId);
      if (track && track.clips.length === 0 && (track.overlays || []).length === 0) {
        set({ pendingEmptyTrackId: trackId });
      }
    }
  },
});

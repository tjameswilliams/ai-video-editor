import type { StateCreator } from "zustand";
import type { AppState } from "./index";

export interface SelectionSlice {
  selectedTrackId: string | null;
  selectedClipId: string | null;
  /** All clips in the current (possibly multi) selection. `selectedClipId` is
   *  the primary/last one (drives the properties panel). */
  selectedClipIds: string[];
  selectTrack: (id: string | null) => void;
  /** additive (shift-click) toggles the clip in the multi-selection. */
  selectClip: (id: string | null, additive?: boolean) => void;
}

export const createSelectionSlice: StateCreator<AppState, [], [], SelectionSlice> = (set) => ({
  selectedTrackId: null,
  selectedClipId: null,
  selectedClipIds: [],
  selectTrack: (id) => set({ selectedTrackId: id, selectedClipId: null, selectedClipIds: [] }),
  selectClip: (id, additive = false) => set((s) => {
    if (!id) return { selectedClipId: null, selectedClipIds: [] }; // null or "" clears
    if (additive) {
      const next = s.selectedClipIds.includes(id)
        ? s.selectedClipIds.filter((x) => x !== id)
        : [...s.selectedClipIds, id];
      return { selectedClipIds: next, selectedClipId: next.length ? next[next.length - 1] : null };
    }
    return { selectedClipId: id, selectedClipIds: [id] };
  }),
});

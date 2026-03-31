import type { StateCreator } from "zustand";
import type { AppState } from "./index";

export interface SelectionSlice {
  selectedTrackId: string | null;
  selectedClipId: string | null;
  selectTrack: (id: string | null) => void;
  selectClip: (id: string | null) => void;
}

export const createSelectionSlice: StateCreator<AppState, [], [], SelectionSlice> = (set) => ({
  selectedTrackId: null,
  selectedClipId: null,
  selectTrack: (id) => set({ selectedTrackId: id, selectedClipId: null }),
  selectClip: (id) => set({ selectedClipId: id }),
});

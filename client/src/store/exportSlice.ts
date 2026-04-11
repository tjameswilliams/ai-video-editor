import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { AppState } from "./index";

export interface ExportOptions {
  format?: string;
  resolution?: string;
  quality?: string;
}

export interface ExportSlice {
  isExporting: boolean;
  exportProgress: number;
  exportStage: string;
  showExportDialog: boolean;
  setShowExportDialog: (show: boolean) => void;
  exportProject: (options?: ExportOptions) => Promise<void>;
}

export const createExportSlice: StateCreator<AppState, [], [], ExportSlice> = (set, get) => ({
  isExporting: false,
  exportProgress: 0,
  exportStage: "",
  showExportDialog: false,
  setShowExportDialog: (show) => set({ showExportDialog: show }),
  exportProject: async (options = {}) => {
    const project = get().project;
    if (!project || get().isExporting) return;
    set({ isExporting: true, exportProgress: 0, exportStage: "Starting export..." });
    try {
      const { downloadUrl, fileName } = await api.exportProject(
        project.id,
        options,
        (percent, stage) => set({ exportProgress: percent, exportStage: stage })
      );
      set({ exportProgress: 100, exportStage: "Done!" });
      // Auto-download
      const a = document.createElement("a");
      a.href = downloadUrl;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({ exportStage: `Error: ${msg}` });
      console.error("Export failed:", err);
    } finally {
      setTimeout(() => set({ isExporting: false, exportProgress: 0, exportStage: "" }), 3000);
    }
  },
});

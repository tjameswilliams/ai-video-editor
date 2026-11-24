import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { AppState } from "./index";
import { clipNeedsBake, mergeEffectFields } from "../lib/effects/registry";
import { bakeClip, isBakeSupported } from "../lib/effects/bake";
import { makeEnvelopeResolver } from "../lib/effects/envelopes";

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
      // GPU effects live in the browser, so bake them into intermediates here
      // before the server-side FFmpeg render. Cached by content key, so an
      // unchanged clip is not re-rendered on the next export.
      const bakedSources: Record<string, string> = {};
      const toBake = get().tracks
        .filter((t) => t.type === "video" && t.visible !== 0)
        .flatMap((t) => t.clips.map((c) => ({ clip: c, fields: mergeEffectFields(t, c), timing: makeEnvelopeResolver(t, c) })))
        .filter(({ clip, fields }) => clip.type === "video" && clipNeedsBake(fields));
      if (toBake.length > 0) {
        if (!isBakeSupported()) {
          throw new Error("This browser cannot bake GPU effects for export (WebCodecs unavailable)");
        }
        for (let i = 0; i < toBake.length; i++) {
          const { clip, fields, timing } = toBake[i];
          const label = `Baking effects (${i + 1}/${toBake.length})`;
          set({ exportProgress: 0, exportStage: label });
          bakedSources[clip.id] = await bakeClip(clip, project.frameRate || 30, (p) => {
            set({ exportProgress: Math.round((p.frame / p.totalFrames) * 100), exportStage: label });
          }, fields, { envelopeAt: timing.at, key: timing.key });
        }
      }

      const { downloadUrl, fileName } = await api.exportProject(
        project.id,
        { ...options, bakedSources },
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

import type { StateCreator } from "zustand";
import { api } from "../api/client";
import type { Track, Clip, ClipZoom, EffectWindow, Hotspot, HotspotKind, Transcription, SceneDescription, ReactionSession } from "../types";
import type { AppState } from "./index";

export interface TrackSlice {
  tracks: Track[];
  loadTracks: () => Promise<void>;
  uploadTrack: (file: File) => Promise<Track>;
  uploadReaction: (file: File, session: ReactionSession) => Promise<void>;
  updateTrack: (id: string, data: Partial<Track>) => Promise<void>;
  deleteTrack: (id: string) => Promise<void>;
  reorderTracks: (trackIds: string[]) => Promise<void>;
  uploadClipToTrack: (trackId: string, file: File) => Promise<void>;
  moveClipToTrack: (clipId: string, targetTrackId: string) => Promise<void>;
  updateClip: (clipId: string, data: Partial<Clip>) => Promise<void>;
  deleteClip: (clipId: string) => Promise<void>;
  pendingEmptyTrackId: string | null;
  dismissEmptyTrack: () => void;
  splitClip: (trackId: string, clipId: string, time: number) => Promise<void>;
  stitchClips: (clipIds: string[]) => Promise<void>;
  closeTrackGaps: (trackId: string) => Promise<void>;
  extractAudio: (clipId: string) => Promise<void>;
  freezeFrame: (clipId: string, time: number, duration?: number) => Promise<void>;
  toggleClipLock: (clipId: string) => Promise<void>;
  transcriptions: Record<string, Transcription[]>;
  transcribingTrackIds: string[];
  transcribeTrack: (trackId: string) => Promise<void>;
  downsamplingTrackIds: string[];
  downsamplingClipIds: string[];
  downsampleTrack: (trackId: string, width: number, height: number) => Promise<void>;
  downsampleClip: (clipId: string, width: number, height: number) => Promise<void>;
  loadTranscriptions: (trackId: string) => Promise<void>;
  createTransition: (clipAId: string, clipBId: string, type?: string, duration?: number) => Promise<void>;
  updateTransition: (id: string, data: Record<string, unknown>) => Promise<void>;
  deleteTransition: (id: string) => Promise<void>;
  // Zoom cuts
  pendingZoomTargetId: string | null;
  setPendingZoomTargetId: (id: string | null) => void;
  addEffectWindow: (owner: { clipId: string } | { trackId: string }, data: Partial<EffectWindow>) => Promise<EffectWindow | null>;
  updateEffectWindow: (id: string, data: Partial<EffectWindow>) => Promise<void>;
  deleteEffectWindow: (id: string) => Promise<void>;
  addClipZoom: (clipId: string, data: Partial<ClipZoom>) => Promise<ClipZoom | null>;
  updateClipZoom: (id: string, data: Partial<ClipZoom>) => Promise<void>;
  deleteClipZoom: (id: string) => Promise<void>;
  suggestClipZooms: (clipId: string) => Promise<Array<Omit<ClipZoom, "id" | "clipId" | "createdAt" | "updatedAt">> | null>;
  /** Clip waiting for a preview click that picks the object to track. */
  zoomTrackPickClipId: string | null;
  setZoomTrackPickClipId: (id: string | null) => void;
  /** Clip whose object track is being computed right now. */
  zoomTrackingClipId: string | null;
  /** Outcome of the last track attempt, shown in the zoom panel. */
  zoomTrackNotice: { clipId: string; kind: "error" | "info"; text: string } | null;
  trackClipZoom: (clipId: string, data: { time: number; x: number; y: number; scale?: number; fill?: number | null }) => Promise<void>;
  /** Zoom currently being AI-upscaled through ComfyUI, if any. */
  zoomUpscalingId: string | null;
  upscaleClipZoom: (clipId: string, zoomId: string) => Promise<void>;
  removeClipZoomUpscale: (zoomId: string) => Promise<void>;
  // Hotspots
  hotspotPlaceMode: { active: boolean; kind: HotspotKind } | null;
  setHotspotPlaceMode: (m: { active: boolean; kind: HotspotKind } | null) => void;
  selectedHotspotId: string | null;
  setSelectedHotspotId: (id: string | null) => void;
  addHotspot: (clipId: string, data: Partial<Hotspot>) => Promise<Hotspot | null>;
  updateHotspot: (id: string, data: Partial<Hotspot>) => Promise<void>;
  deleteHotspot: (id: string) => Promise<void>;
  sceneDescriptions: Record<string, SceneDescription[]>;
  analyzingSceneTrackIds: string[];
  analyzeScenes: (trackId: string) => Promise<void>;
  loadSceneDescriptions: (trackId: string) => Promise<void>;
}

export const createTrackSlice: StateCreator<AppState, [], [], TrackSlice> = (set, get) => ({
  tracks: [],
  loadTracks: async () => {
    const project = get().project;
    if (!project) return;
    const tracks = await api.listTracks(project.id);
    set({ tracks });
    get().refreshUndoState();
    // Load transcriptions for all tracks in background
    for (const track of tracks) {
      get().loadTranscriptions(track.id).catch(() => {});
    }
  },
  uploadTrack: async (file: File) => {
    const project = get().project;
    if (!project) throw new Error("No project selected");

    // Determine media type from extension
    const ext = file.name.split(".").pop()?.toLowerCase() || "";
    const videoExts = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v", "wmv", "flv"]);
    const audioExts = new Set(["wav", "mp3", "aac", "ogg", "flac", "m4a", "wma"]);
    // An explicit audio/* MIME type wins over the extension: a mic-only
    // recording is "audio/webm" in a .webm container, which is not video.
    const isLikelyAudio = audioExts.has(ext) || file.type.startsWith("audio/");
    const isLikelyVideo = !file.type.startsWith("audio/") && (videoExts.has(ext) || file.type.startsWith("video/"));
    const expectedType = isLikelyVideo ? "video" : isLikelyAudio ? "audio" : null;

    // Try to find an existing track of the same type to append to
    if (expectedType) {
      const existingTrack = get().tracks.find((t) => t.type === expectedType);
      if (existingTrack) {
        await api.uploadClipToTrack(existingTrack.id, file);
        await get().loadTracks();
        get().loadAssets();
        return existingTrack;
      }
    }

    // No matching track - create a new one
    const track = await api.uploadTrack(project.id, file);
    await get().loadTracks();
    get().loadAssets();
    return track;
  },
  uploadReaction: async (file: File, session: ReactionSession) => {
    const project = get().project;
    if (!project) throw new Error("No project selected");
    await api.reactionUpload(project.id, file, session);
    await get().loadTracks();
    get().loadAssets();
  },
  updateTrack: async (id: string, data: Partial<Track>) => {
    await api.updateTrack(id, data);
    await get().loadTracks();
  },
  deleteTrack: async (id: string) => {
    await api.deleteTrack(id);
    if (get().selectedTrackId === id) {
      set({ selectedTrackId: null, selectedClipId: null });
    }
    await get().loadTracks();
  },
  reorderTracks: async (trackIds: string[]) => {
    const project = get().project;
    if (!project) return;
    const reordered = trackIds.map((id) => get().tracks.find((t) => t.id === id)).filter(Boolean) as Track[];
    set({ tracks: reordered });
    await api.reorderTracks(project.id, trackIds);
  },
  uploadClipToTrack: async (trackId: string, file: File) => {
    await api.uploadClipToTrack(trackId, file);
    await get().loadTracks();
  },
  moveClipToTrack: async (clipId: string, targetTrackId: string) => {
    const result = await api.moveClip(clipId, targetTrackId);
    await get().loadTracks();
    // If the source track is now empty, prompt for deletion
    if (result.sourceTrackId) {
      const sourceTrack = get().tracks.find((t) => t.id === result.sourceTrackId);
      if (sourceTrack && sourceTrack.clips.length === 0 && (sourceTrack.overlays || []).length === 0) {
        set({ pendingEmptyTrackId: result.sourceTrackId });
      }
    }
  },
  updateClip: async (clipId: string, data: Partial<Clip>) => {
    await api.updateClip(clipId, data);
    await get().loadTracks();
  },
  deleteClip: async (clipId: string) => {
    // Find the track containing this clip before deletion
    const trackId = get().tracks.find((t) => t.clips.some((c) => c.id === clipId))?.id;
    await api.deleteClip(clipId);
    await get().loadTracks();
    // Check if the track is now empty (no clips and no overlays)
    if (trackId) {
      const track = get().tracks.find((t) => t.id === trackId);
      if (track && track.clips.length === 0 && (track.overlays || []).length === 0) {
        set({ pendingEmptyTrackId: trackId });
      }
    }
  },
  pendingEmptyTrackId: null,
  dismissEmptyTrack: () => set({ pendingEmptyTrackId: null }),
  splitClip: async (trackId: string, clipId: string, time: number) => {
    await api.splitClip(trackId, clipId, time);
    await get().loadTracks();
  },
  stitchClips: async (clipIds: string[]) => {
    const project = get().project;
    if (!project || clipIds.length < 2) return;
    const result = await api.stitchClips(project.id, clipIds);
    // Select the resulting clip, clear the multi-selection.
    set({ selectedClipId: result.clipId, selectedClipIds: [result.clipId] });
    await get().loadTracks();
  },
  closeTrackGaps: async (trackId: string) => {
    await api.closeTrackGaps(trackId);
    await get().loadTracks();
  },
  extractAudio: async (clipId: string) => {
    await api.extractAudio(clipId);
    await get().loadTracks();
  },
  freezeFrame: async (clipId: string, time: number, duration?: number) => {
    await api.freezeFrame(clipId, time, duration);
    await get().loadTracks();
  },
  toggleClipLock: async (clipId: string) => {
    // Find the clip to get current lock state
    const clip = get().tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
    if (!clip) return;
    await api.updateClip(clipId, { locked: clip.locked ? 0 : 1 });
    await get().loadTracks();
  },
  transcriptions: {},
  transcribingTrackIds: [],
  transcribeTrack: async (trackId: string) => {
    set((s) => ({ transcribingTrackIds: [...s.transcribingTrackIds, trackId] }));
    try {
      await api.transcribeTrack(trackId);
      await get().loadTranscriptions(trackId);
    } finally {
      set((s) => ({ transcribingTrackIds: s.transcribingTrackIds.filter((id) => id !== trackId) }));
    }
  },
  loadTranscriptions: async (trackId: string) => {
    const transcriptions = await api.listTranscriptions(trackId);
    set((s) => ({ transcriptions: { ...s.transcriptions, [trackId]: transcriptions } }));
  },
  downsamplingTrackIds: [],
  downsamplingClipIds: [],
  // Re-encode oversized source files in place. Errors are rethrown so the
  // caller can surface them inline; the busy flag always clears.
  downsampleTrack: async (trackId: string, width: number, height: number) => {
    set((s) => ({ downsamplingTrackIds: [...s.downsamplingTrackIds, trackId] }));
    try {
      await api.downsampleTrack(trackId, width, height);
      await get().loadTracks();
    } finally {
      set((s) => ({ downsamplingTrackIds: s.downsamplingTrackIds.filter((id) => id !== trackId) }));
    }
  },
  downsampleClip: async (clipId: string, width: number, height: number) => {
    set((s) => ({ downsamplingClipIds: [...s.downsamplingClipIds, clipId] }));
    try {
      await api.downsampleClip(clipId, width, height);
      await get().loadTracks();
    } finally {
      set((s) => ({ downsamplingClipIds: s.downsamplingClipIds.filter((id) => id !== clipId) }));
    }
  },
  createTransition: async (clipAId: string, clipBId: string, type?: string, duration?: number) => {
    const project = get().project;
    if (!project) return;
    await api.createTransition(project.id, { clipAId, clipBId, type: type || "crossfade", duration: duration ?? 1.0 });
    await get().loadTracks();
  },
  updateTransition: async (id: string, data: Record<string, unknown>) => {
    await api.updateTransition(id, data);
    await get().loadTracks();
  },
  deleteTransition: async (id: string) => {
    await api.deleteTransition(id);
    await get().loadTracks();
  },

  // Zoom cuts
  pendingZoomTargetId: null,
  setPendingZoomTargetId: (id) => set({ pendingZoomTargetId: id }),
  addEffectWindow: async (owner, data) => {
    try {
      const created = await api.createEffectWindow(owner, data);
      await get().loadTracks();
      return created;
    } catch (e) {
      console.error("[store] addEffectWindow failed", e);
      return null;
    }
  },
  updateEffectWindow: async (id, data) => {
    try {
      await api.updateEffectWindow(id, data);
      await get().loadTracks();
    } catch (e) {
      console.error("[store] updateEffectWindow failed", e);
    }
  },
  deleteEffectWindow: async (id) => {
    await api.deleteEffectWindow(id);
    await get().loadTracks();
  },
  addClipZoom: async (clipId, data) => {
    try {
      const created = await api.createClipZoom(clipId, data);
      await get().loadTracks();
      return created;
    } catch (e) {
      console.error("[store] addClipZoom failed", e);
      return null;
    }
  },
  updateClipZoom: async (id, data) => {
    try {
      await api.updateClipZoom(id, data);
      await get().loadTracks();
    } catch (e) {
      console.error("[store] updateClipZoom failed", e);
    }
  },
  deleteClipZoom: async (id) => {
    await api.deleteClipZoom(id);
    await get().loadTracks();
  },
  zoomTrackPickClipId: null,
  setZoomTrackPickClipId: (id) => set({ zoomTrackPickClipId: id, ...(id ? { zoomTrackNotice: null } : {}) }),
  zoomTrackingClipId: null,
  zoomTrackNotice: null,
  trackClipZoom: async (clipId, data) => {
    set({ zoomTrackPickClipId: null, zoomTrackingClipId: clipId, zoomTrackNotice: null });
    try {
      const result = await api.trackClipZoom(clipId, data);
      await get().loadTracks();
      const secs = result.trackedSeconds.toFixed(1);
      set({
        zoomTrackNotice: {
          clipId,
          kind: "info",
          text: result.lost
            ? `Tracked for ${secs}s, then the object left the frame or became too small to follow.`
            : `Tracked for ${secs}s.`,
        },
      });
    } catch (e) {
      // The server sends { error } as the body; fall back to the raw text.
      let text = e instanceof Error ? e.message : String(e);
      try { text = JSON.parse(text).error ?? text; } catch { /* not JSON */ }
      set({ zoomTrackNotice: { clipId, kind: "error", text } });
    } finally {
      set({ zoomTrackingClipId: null });
    }
  },
  zoomUpscalingId: null,
  upscaleClipZoom: async (clipId, zoomId) => {
    if (get().zoomUpscalingId) return;
    set({ zoomUpscalingId: zoomId, zoomTrackNotice: null });
    try {
      const r = await api.upscaleClipZoom(zoomId);
      await get().loadTracks();
      set({
        zoomTrackNotice: {
          clipId,
          kind: "info",
          text: `Upscaled ${r.from.width}x${r.from.height} to ${r.to.width}x${r.to.height} in ${r.seconds}s${r.parts > 1 ? ` (${r.parts} parts, joined)` : ""}. The result is on the "Upscaled zooms" track above this clip.`,
        },
      });
    } catch (e) {
      let text = e instanceof Error ? e.message : String(e);
      try { text = JSON.parse(text).error ?? text; } catch { /* not JSON */ }
      set({ zoomTrackNotice: { clipId, kind: "error", text } });
    } finally {
      set({ zoomUpscalingId: null });
    }
  },
  removeClipZoomUpscale: async (zoomId) => {
    try {
      await api.removeClipZoomUpscale(zoomId);
      await get().loadTracks();
    } catch (e) {
      console.error("[store] removeClipZoomUpscale failed", e);
    }
  },
  suggestClipZooms: async (clipId) => {
    try {
      const result = await api.suggestClipZooms(clipId);
      return result.suggestions;
    } catch (e) {
      console.error("[store] suggestClipZooms failed", e);
      return null;
    }
  },

  // Hotspots
  hotspotPlaceMode: null,
  setHotspotPlaceMode: (m) => set({ hotspotPlaceMode: m }),
  selectedHotspotId: null,
  setSelectedHotspotId: (id) => set({ selectedHotspotId: id }),
  addHotspot: async (clipId, data) => {
    try {
      const created = await api.createHotspot(clipId, data);
      await get().loadTracks();
      return created;
    } catch (e) {
      console.error("[store] addHotspot failed", e);
      return null;
    }
  },
  updateHotspot: async (id, data) => {
    try {
      await api.updateHotspot(id, data);
      await get().loadTracks();
    } catch (e) {
      console.error("[store] updateHotspot failed", e);
    }
  },
  deleteHotspot: async (id) => {
    await api.deleteHotspot(id);
    if (get().selectedHotspotId === id) set({ selectedHotspotId: null });
    await get().loadTracks();
  },

  sceneDescriptions: {},
  analyzingSceneTrackIds: [],
  analyzeScenes: async (trackId: string) => {
    set((s) => ({ analyzingSceneTrackIds: [...s.analyzingSceneTrackIds, trackId] }));
    try {
      await api.analyzeScenes(trackId);
      await get().loadSceneDescriptions(trackId);
    } finally {
      set((s) => ({ analyzingSceneTrackIds: s.analyzingSceneTrackIds.filter((id) => id !== trackId) }));
    }
  },
  loadSceneDescriptions: async (trackId: string) => {
    const scenes = await api.listScenes(trackId);
    set((s) => ({ sceneDescriptions: { ...s.sceneDescriptions, [trackId]: scenes } }));
  },
});

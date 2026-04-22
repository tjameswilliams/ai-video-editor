import { useCallback, useRef, useState, useEffect, useMemo } from "react";

const LANE_HEIGHT = 52; // px per lane
import { useStore } from "../../store";
import { api } from "../../api/client";
import { VideoPreview } from "./VideoPreview";
import { InfographicPropertiesPanel } from "./InfographicPropertiesPanel";
import { InfographicLibrary } from "./InfographicLibrary";
import { TransitionPicker } from "./TransitionPicker";
import { TrackContextMenu } from "./TrackContextMenu";
import type { Track, Clip, Overlay, Transition } from "../../types";

/**
 * Auto-scroll helper for timeline dragging.
 * When the cursor is near the left/right edge of the scrollable container,
 * smoothly scrolls in that direction so the user can drag beyond the visible area.
 */
function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el;
  while (node) {
    if (node.scrollWidth > node.clientWidth) return node;
    node = node.parentElement;
  }
  return null;
}

function createAutoScroller(startElement: HTMLElement | null) {
  const scrollContainer = findScrollContainer(startElement);
  if (!scrollContainer) return { update: () => {}, stop: () => {}, scrollDelta: () => 0 };

  const EDGE_ZONE = 80; // px from edge to trigger scrolling
  const MAX_SPEED = 18; // max px per animation frame
  const startScrollLeft = scrollContainer.scrollLeft;
  let animFrameId: number | null = null;
  let clientX = 0;

  const tick = () => {
    const rect = scrollContainer.getBoundingClientRect();
    const distFromLeft = clientX - rect.left;
    const distFromRight = rect.right - clientX;

    if (distFromLeft < EDGE_ZONE && distFromLeft > 0) {
      const t = 1 - distFromLeft / EDGE_ZONE;
      scrollContainer.scrollLeft -= MAX_SPEED * t * t;
    } else if (distFromRight < EDGE_ZONE && distFromRight > 0) {
      const t = 1 - distFromRight / EDGE_ZONE;
      scrollContainer.scrollLeft += MAX_SPEED * t * t;
    }

    animFrameId = requestAnimationFrame(tick);
  };

  return {
    update(x: number) {
      clientX = x;
      if (animFrameId === null) {
        animFrameId = requestAnimationFrame(tick);
      }
    },
    stop() {
      if (animFrameId !== null) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
      }
    },
    /** How much the container has scrolled since drag started */
    scrollDelta() {
      return scrollContainer.scrollLeft - startScrollLeft;
    },
  };
}

/** Compute effective (output) duration of a clip accounting for speed ramps */
function clipEffectiveDur(c: Clip): number {
  const ts = c.trimStart || 0;
  const te = c.trimEnd || c.duration || 0;
  const rawDur = te - ts;
  const speed = c.speed || 1;
  if (speed === 1) return rawDur;
  const ri = c.speedRampIn || 0;
  const ro = c.speedRampOut || 0;
  if (ri === 0 && ro === 0) return rawDur / speed;
  let eri = ri, ero = ro;
  if (eri + ero > rawDur) { const s = rawDur / (eri + ero); eri *= s; ero *= s; }
  const rampDur = (d: number, s1: number, s2: number) => {
    if (d <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return d * Math.log(s2 / s1) / (s2 - s1);
  };
  return rampDur(eri, 1, speed) + (rawDur - eri - ero) / speed + rampDur(ero, speed, 1);
}

export function EditorPane() {
  const project = useStore((s) => s.project);
  const tracks = useStore((s) => s.tracks);
  const uploadTrack = useStore((s) => s.uploadTrack);
  const currentTime = useStore((s) => s.currentTime);
  const isPlaying = useStore((s) => s.isPlaying);
  const setIsPlaying = useStore((s) => s.setIsPlaying);
  const setCurrentTime = useStore((s) => s.setCurrentTime);
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const selectedClipId = useStore((s) => s.selectedClipId);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectClip = useStore((s) => s.selectClip);
  const deleteClip = useStore((s) => s.deleteClip);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const selectOverlay = useStore((s) => s.selectOverlay);
  const createOverlay = useStore((s) => s.createOverlay);
  const deleteOverlay = useStore((s) => s.deleteOverlay);
  const splitClip = useStore((s) => s.splitClip);
  const extractAudio = useStore((s) => s.extractAudio);
  const createTransition = useStore((s) => s.createTransition);
  const exportProject = useStore((s) => s.exportProject);
  const isExporting = useStore((s) => s.isExporting);
  const exportProgress = useStore((s) => s.exportProgress);
  const exportStage = useStore((s) => s.exportStage);
  const undo = useStore((s) => s.undo);
  const redo = useStore((s) => s.redo);
  const pendingEmptyTrackId = useStore((s) => s.pendingEmptyTrackId);
  const dismissEmptyTrack = useStore((s) => s.dismissEmptyTrack);
  const deleteTrack = useStore((s) => s.deleteTrack);

  const reorderTracks = useStore((s) => s.reorderTracks);

  const [pxPerSec, setPxPerSec] = useState(50);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const timelineRef = useRef<HTMLDivElement>(null);
  const [selectedTransition, setSelectedTransition] = useState<Transition | null>(null);
  const [confirmDeleteTrackId, setConfirmDeleteTrackId] = useState<string | null>(null);
  const [dragTrackId, setDragTrackId] = useState<string | null>(null);
  const [dropTargetIdx, setDropTargetIdx] = useState<number | null>(null);
  const clipboardRef = useRef<{ type: "clip"; clipId: string } | { type: "overlay"; overlayId: string } | null>(null);

  const handleDeleteTrack = useCallback((trackId: string) => {
    const track = tracks.find((t) => t.id === trackId);
    if (!track) return;
    const hasContent = track.clips.length > 0 || (track.overlays || []).length > 0;
    if (hasContent) {
      setConfirmDeleteTrackId(trackId);
    } else {
      deleteTrack(trackId);
    }
  }, [tracks, deleteTrack]);

  const hasVideoClips = tracks.some((t) => t.type === "video" && t.clips.length > 0);
  const hasOverlays = tracks.some((t) => t.type === "graphics" && (t.overlays || []).length > 0);
  const hasAnyClips = tracks.some((t) => t.clips.length > 0);

  // Compute total timeline duration (clips + overlays)
  const totalDuration = Math.max(10,
    ...tracks.flatMap((t) =>
      t.clips.map((c) => (c.offset || 0) + clipEffectiveDur(c))
    ),
    ...tracks.flatMap((t) => (t.overlays || []).map((o) => o.endTime)),
  );

  const imageExts = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico"]);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    if (!project) return;
    const files = Array.from(e.dataTransfer.files);
    for (const file of files) {
      const ext = file.name.split(".").pop()?.toLowerCase() || "";
      if (file.type.startsWith("image/") || imageExts.has(ext)) {
        // Upload as image overlay
        const { url } = await api.upload(file);
        const filePath = url.replace("/api/uploads/", "");
        await createOverlay({
          type: "image",
          name: file.name.replace(/\.[^.]+$/, ""),
          startTime: currentTime,
          endTime: currentTime + 5,
          x: 50, y: 50,
          width: 30, height: 30,
          properties: { filePath, objectFit: "contain" },
          enterAnimation: "fadeIn",
          exitAnimation: "fadeOut",
        });
      } else {
        await uploadTrack(file);
      }
    }
  }, [project, uploadTrack, createOverlay, currentTime]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }, []);

  // Zoom with scroll wheel on timeline
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setPxPerSec((prev) => Math.max(10, Math.min(300, prev - e.deltaY * 0.5)));
    }
  }, []);

  // Click on time ruler to seek
  const handleRulerClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const time = x / pxPerSec;
    setCurrentTime(Math.max(0, time));
  }, [pxPerSec, setCurrentTime]);

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if (e.code === "Space") {
        e.preventDefault();
        setIsPlaying(!isPlaying);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "z" && e.shiftKey) {
        e.preventDefault();
        redo();
      }
      // Copy selected item
      if ((e.metaKey || e.ctrlKey) && e.key === "c") {
        if (selectedOverlayId) {
          clipboardRef.current = { type: "overlay", overlayId: selectedOverlayId };
        } else if (selectedClipId) {
          clipboardRef.current = { type: "clip", clipId: selectedClipId };
        }
      }
      // Paste at playhead position
      if ((e.metaKey || e.ctrlKey) && e.key === "v") {
        const cb = clipboardRef.current;
        if (!cb || !project) return;
        e.preventDefault();
        const pasteTime = useStore.getState().currentTime;
        if (cb.type === "clip") {
          api.duplicateClip(cb.clipId, pasteTime).then(() => useStore.getState().loadTracks());
        } else if (cb.type === "overlay") {
          api.duplicateOverlay(cb.overlayId, pasteTime).then(() => useStore.getState().loadTracks());
        }
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (!(e.target instanceof HTMLInputElement)) {
          if (selectedOverlayId) {
            e.preventDefault();
            deleteOverlay(selectedOverlayId);
          } else if (selectedClipId) {
            e.preventDefault();
            deleteClip(selectedClipId);
          }
        }
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [isPlaying, setIsPlaying, undo, redo, selectedClipId, deleteClip, selectedOverlayId, deleteOverlay, project]);

  if (!project) {
    return (
      <div className="h-full flex items-center justify-center text-zinc-500 text-sm">
        Select or create a project to get started
      </div>
    );
  }

  const timelineWidth = Math.max(totalDuration * pxPerSec + 200, 800);

  return (
    <div className="h-full flex flex-row" onDrop={handleDrop} onDragOver={handleDragOver}>
      <div className="flex-1 flex flex-col min-w-0">
      {/* Video Preview Area */}
      <div className="h-1/2 border-b border-zinc-800 bg-black flex items-center justify-center">
        {hasVideoClips || hasOverlays ? (
          <VideoPreview />
        ) : (
          <div className="text-zinc-600 text-sm text-center px-4">
            <div className="text-2xl mb-2">Drop video or audio files here</div>
            <div>Supports MP4, MOV, WebM, MKV, WAV, MP3, and more</div>
          </div>
        )}
      </div>

      {/* Transport Controls */}
      <div className="h-10 flex items-center px-4 border-b border-zinc-800 bg-zinc-900 gap-3 shrink-0">
        <button
          onClick={() => setCurrentTime(0)}
          className="text-xs px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
          title="Go to start"
        >
          |&lt;
        </button>
        <button
          onClick={() => setIsPlaying(!isPlaying)}
          className={`text-sm px-4 py-1 rounded text-white ${
            isPlaying ? "bg-orange-600 hover:bg-orange-500" : "bg-blue-600 hover:bg-blue-500"
          }`}
        >
          {isPlaying ? "Pause" : "Play"}
        </button>
        <span className="text-xs text-zinc-400 font-mono min-w-[80px]">
          {formatTime(currentTime)}
        </span>
        <span className="text-[10px] text-zinc-600">/ {formatTime(totalDuration)}</span>

        <div className="flex-1" />

        {/* Zoom controls */}
        <span className="text-[10px] text-zinc-500">Zoom</span>
        <input
          type="range"
          min={10}
          max={300}
          value={pxPerSec}
          onChange={(e) => setPxPerSec(Number(e.target.value))}
          className="w-20 h-1 accent-blue-500"
        />

        <div className="w-px h-5 bg-zinc-700 mx-1" />

        <button
          onClick={() => createOverlay({
            type: "text",
            name: "Text",
            startTime: currentTime,
            endTime: currentTime + 5,
            x: 50, y: 80,
            width: 60, height: 8,
            properties: { text: "New Text", fontSize: 36, color: "#ffffff", backgroundColor: "transparent", shadow: "2px 2px 4px rgba(0,0,0,0.9)", textAlign: "center", padding: 8, borderRadius: 4 },
            enterAnimation: "fadeIn",
            exitAnimation: "fadeOut",
          })}
          className="text-[10px] px-2 py-1 rounded bg-purple-600/80 hover:bg-purple-500 text-white"
          title="Add text overlay"
        >
          + Text
        </button>
        <button
          onClick={() => createOverlay({
            type: "shape",
            name: "Shape",
            startTime: currentTime,
            endTime: currentTime + 5,
            x: 50, y: 50,
            width: 30, height: 20,
            properties: { shape: "rect", fillColor: "#3b82f680", strokeColor: "#3b82f6", strokeWidth: 2, borderRadius: 8 },
          })}
          className="text-[10px] px-2 py-1 rounded bg-orange-600/80 hover:bg-orange-500 text-white"
          title="Add shape overlay"
        >
          + Shape
        </button>
        <button
          onClick={() => setLibraryOpen((v) => !v)}
          className={`text-[10px] px-2 py-1 rounded text-white ${
            libraryOpen ? "bg-blue-600" : "bg-blue-600/80 hover:bg-blue-500"
          }`}
          title="Browse infographic library"
        >
          {libraryOpen ? "× Library" : "+ Library"}
        </button>

        <div className="w-px h-5 bg-zinc-700 mx-1" />

        {isExporting ? (
          <div className="flex items-center gap-2">
            <div className="w-24 h-1.5 bg-zinc-700 rounded-full overflow-hidden">
              <div
                className="h-full bg-blue-500 rounded-full transition-all duration-300"
                style={{ width: `${exportProgress}%` }}
              />
            </div>
            <span className="text-[10px] text-zinc-400">{exportStage}</span>
          </div>
        ) : (
          <button
            onClick={() => useStore.getState().setShowExportDialog(true)}
            disabled={!hasAnyClips}
            className="text-[10px] px-2 py-1 rounded bg-emerald-600/80 hover:bg-emerald-500 text-white disabled:opacity-40 disabled:cursor-not-allowed"
            title="Export video"
          >
            Export
          </button>
        )}
      </div>

      {/* Action Bar for selected clip/overlay */}
      {selectedClipId && !selectedOverlayId && <ClipActionBar clipId={selectedClipId} currentTime={currentTime} />}
      {selectedOverlayId && <OverlayActionBar overlayId={selectedOverlayId} />}

      {/* Clip Properties Panel */}
      {selectedClipId && !selectedOverlayId && <ClipPropertiesPanel clipId={selectedClipId} />}

      {/* Overlay Properties Panel */}
      {selectedOverlayId && <InfographicPropertiesPanel />}
      {selectedTransition && (
        <TransitionPicker
          transition={selectedTransition}
          onClose={() => setSelectedTransition(null)}
        />
      )}

      {/* Timeline */}
      <div
        ref={timelineRef}
        className="flex-1 overflow-auto bg-zinc-950"
        onWheel={handleWheel}
      >
        {tracks.length === 0 ? (
          <div className="h-full flex items-center justify-center text-zinc-600 text-sm">
            No tracks yet - drag and drop media files to add them
          </div>
        ) : (
          <div style={{ width: timelineWidth, minHeight: "100%" }}>
            {/* Time Ruler */}
            <div
              className="h-6 border-b border-zinc-800 relative cursor-pointer select-none sticky top-0 bg-zinc-900 z-10"
              onClick={handleRulerClick}
              style={{ marginLeft: 160 }}
            >
              <TimeRuler pxPerSec={pxPerSec} totalDuration={totalDuration + 5} />
              {/* Playhead on ruler */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-red-500 z-20 pointer-events-none"
                style={{ left: currentTime * pxPerSec }}
              />
            </div>

            {/* Track rows */}
            <div className="relative">
              {tracks.map((track, idx) => (
                <div
                  key={track.id}
                  draggable
                  onDragStart={(e) => {
                    setDragTrackId(track.id);
                    e.dataTransfer.setData("application/x-track-reorder", track.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragOver={(e) => {
                    if (!dragTrackId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = "move";
                    setDropTargetIdx(idx);
                  }}
                  onDragLeave={() => setDropTargetIdx(null)}
                  onDrop={(e) => {
                    if (!dragTrackId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (dragTrackId !== track.id) {
                      const fromIdx = tracks.findIndex((t) => t.id === dragTrackId);
                      if (fromIdx >= 0) {
                        const newOrder = tracks.map((t) => t.id);
                        newOrder.splice(fromIdx, 1);
                        newOrder.splice(idx, 0, dragTrackId);
                        reorderTracks(newOrder);
                      }
                    }
                    setDragTrackId(null);
                    setDropTargetIdx(null);
                  }}
                  onDragEnd={() => { setDragTrackId(null); setDropTargetIdx(null); }}
                >
                  {dropTargetIdx === idx && dragTrackId && dragTrackId !== track.id && (
                    <div className="h-0.5 bg-blue-500 -mt-px" />
                  )}
                  <TrackRow
                    track={track}
                    trackIndex={idx}
                    pxPerSec={pxPerSec}
                    currentTime={currentTime}
                    selectedTrackId={selectedTrackId}
                    selectedClipId={selectedClipId}
                    selectedOverlayId={selectedOverlayId}
                    onSelectTrack={selectTrack}
                    onSelectClip={selectClip}
                    onSelectOverlay={selectOverlay}
                    onSeek={setCurrentTime}
                    onSelectTransition={setSelectedTransition}
                    onDeleteTrack={handleDeleteTrack}
                  />
                </div>
              ))}

              {/* Playhead line across all tracks */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-red-500/60 pointer-events-none z-10"
                style={{ left: 160 + currentTime * pxPerSec }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Empty track prompt */}
      {pendingEmptyTrackId && (() => {
        const emptyTrack = tracks.find((t) => t.id === pendingEmptyTrackId);
        if (!emptyTrack) return null;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="bg-zinc-800 border border-zinc-700 rounded-lg p-4 shadow-xl max-w-sm">
              <p className="text-sm text-zinc-200 mb-3">
                Track "{emptyTrack.name}" is now empty. Delete it?
              </p>
              <div className="flex justify-end gap-2">
                <button
                  className="text-xs px-3 py-1.5 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600"
                  onClick={dismissEmptyTrack}
                >
                  Keep
                </button>
                <button
                  className="text-xs px-3 py-1.5 rounded bg-red-600 text-white hover:bg-red-500"
                  onClick={() => { deleteTrack(pendingEmptyTrackId); dismissEmptyTrack(); }}
                >
                  Delete Track
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Confirm delete non-empty track */}
      {confirmDeleteTrackId && (() => {
        const t = tracks.find((tr) => tr.id === confirmDeleteTrackId);
        if (!t) return null;
        const clipCount = t.clips.length;
        const overlayCount = (t.overlays || []).length;
        const parts = [clipCount && `${clipCount} clip${clipCount > 1 ? "s" : ""}`, overlayCount && `${overlayCount} overlay${overlayCount > 1 ? "s" : ""}`].filter(Boolean);
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
            <div className="bg-zinc-800 border border-zinc-700 rounded-lg p-4 shadow-xl max-w-sm">
              <p className="text-sm text-zinc-200 mb-1">
                Delete track "{t.name}"?
              </p>
              <p className="text-xs text-zinc-400 mb-3">
                This track contains {parts.join(" and ")} that will be permanently deleted.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  className="text-xs px-3 py-1.5 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600"
                  onClick={() => setConfirmDeleteTrackId(null)}
                >
                  Cancel
                </button>
                <button
                  className="text-xs px-3 py-1.5 rounded bg-red-600 text-white hover:bg-red-500"
                  onClick={() => { deleteTrack(confirmDeleteTrackId); setConfirmDeleteTrackId(null); }}
                >
                  Delete Track
                </button>
              </div>
            </div>
          </div>
        );
      })()}
      </div>
      {libraryOpen && (
        <InfographicLibrary onClose={() => setLibraryOpen(false)} />
      )}
    </div>
  );
}

function TrackRow({
  track,
  trackIndex,
  pxPerSec,
  currentTime,
  selectedTrackId,
  selectedClipId,
  selectedOverlayId,
  onSelectTrack,
  onSelectClip,
  onSelectOverlay,
  onSeek,
  onSelectTransition,
  onDeleteTrack,
}: {
  track: Track;
  trackIndex: number;
  pxPerSec: number;
  currentTime: number;
  selectedTrackId: string | null;
  selectedClipId: string | null;
  selectedOverlayId: string | null;
  onSelectTrack: (id: string) => void;
  onSelectClip: (id: string) => void;
  onSelectOverlay: (id: string | null) => void;
  onSeek: (t: number) => void;
  onSelectTransition: (t: Transition | null) => void;
  onDeleteTrack: (id: string) => void;
}) {
  const updateOverlay = useStore((s) => s.updateOverlay);
  const updateClip = useStore((s) => s.updateClip);
  const transcribingTrackIds = useStore((s) => s.transcribingTrackIds);
  const trackTranscriptions = useStore((s) => s.transcriptions[track.id]) || [];
  const analyzingSceneTrackIds = useStore((s) => s.analyzingSceneTrackIds);
  const sceneDescriptions = useStore((s) => s.sceneDescriptions);
  const isSelected = selectedTrackId === track.id;
  const isMuted = track.muted === 1;
  const isTranscribing = transcribingTrackIds.includes(track.id);
  const isAnalyzingScenes = analyzingSceneTrackIds.includes(track.id);
  const trackScenes = sceneDescriptions[track.id] || [];
  const isVideo = track.type === "video";
  const isGraphics = track.type === "graphics";
  const updateTrack = useStore((s) => s.updateTrack);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(track.name);

  // Compute lanes for overlapping items
  const { laneMap, laneCount } = useMemo(() => {
    type TimeItem = { id: string; start: number; end: number; order?: number };
    const items: TimeItem[] = [];

    if (isGraphics) {
      const sorted = [...(track.overlays || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      for (const o of sorted) {
        items.push({ id: o.id, start: o.startTime, end: o.endTime, order: o.order ?? 0 });
      }
    } else {
      for (const c of track.clips) {
        const off = c.offset || 0;
        const ts = c.trimStart || 0;
        const te = c.trimEnd || c.duration || 0;
        items.push({ id: c.id, start: off, end: off + clipEffectiveDur(c) });
      }
    }

    const lanes: number[][] = []; // lanes[laneIdx] = array of end times
    const map = new Map<string, number>();

    if (isGraphics) {
      // For graphics: assign lanes by order value so vertical position reflects z-order.
      // Items are already sorted by order. Group by unique order values.
      const orderToLane = new Map<number, number>();
      let nextLane = 0;
      for (const item of items) {
        const order = item.order ?? 0;
        if (!orderToLane.has(order)) {
          // Check if this order's items overlap with existing lane
          let lane = orderToLane.size;
          orderToLane.set(order, lane);
          if (lane >= lanes.length) lanes.push([]);
          nextLane = Math.max(nextLane, lane + 1);
        }
        const lane = orderToLane.get(order)!;
        if (lane >= lanes.length) lanes.push([]);
        lanes[lane].push(item.end);
        map.set(item.id, lane);
      }
    } else {
      items.sort((a, b) => a.start - b.start);
      for (const item of items) {
        let placed = false;
        for (let l = 0; l < lanes.length; l++) {
          const lastEnd = lanes[l][lanes[l].length - 1];
          if (item.start >= lastEnd - 0.01) {
            lanes[l].push(item.end);
            map.set(item.id, l);
            placed = true;
            break;
          }
        }
        if (!placed) {
          lanes.push([item.end]);
          map.set(item.id, lanes.length - 1);
        }
      }
    }

    return { laneMap: map, laneCount: Math.max(1, lanes.length) };
  }, [track.clips, track.overlays, isGraphics]);

  return (
    <div
      className={`flex items-stretch border-b ${
        isSelected ? "border-blue-500/40 bg-zinc-900/80" : "border-zinc-800/50"
      }`}
      data-track-id={track.id}
      onClick={() => onSelectTrack(track.id)}
    >
      {/* Track Header */}
      <div
        className="w-40 shrink-0 p-2 border-r border-zinc-800 bg-zinc-900"
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setCtxMenu({ x: e.clientX, y: e.clientY });
        }}
        title="Right-click for track options"
      >
        <div className="flex items-center gap-1.5">
          {/* Drag handle */}
          <span className="text-zinc-600 cursor-grab active:cursor-grabbing text-[10px] shrink-0 select-none" title="Drag to reorder layers">
            &#x2630;
          </span>
          {/* Layer number */}
          <span className="text-[9px] text-zinc-600 shrink-0 w-3 text-center" title={`Layer ${trackIndex + 1} (top = foreground)`}>
            {trackIndex + 1}
          </span>
          <div
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: track.color || (isVideo ? "#3b82f6" : isGraphics ? "#a855f7" : "#22c55e") }}
          />
          {renaming ? (
            <input
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { updateTrack(track.id, { name: nameDraft }); setRenaming(false); }
                if (e.key === "Escape") { setNameDraft(track.name); setRenaming(false); }
              }}
              onBlur={() => { updateTrack(track.id, { name: nameDraft }); setRenaming(false); }}
              className="flex-1 bg-zinc-950 border border-zinc-700 rounded px-1 text-xs text-zinc-200"
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span
              className="text-xs font-medium text-zinc-300 truncate flex-1"
              onDoubleClick={(e) => { e.stopPropagation(); setNameDraft(track.name); setRenaming(true); }}
            >
              {track.name}
            </span>
          )}
          <button
            className="text-zinc-600 hover:text-red-400 text-[10px] leading-none shrink-0 p-0.5 rounded hover:bg-zinc-800 transition-colors"
            title="Delete track"
            onClick={(e) => { e.stopPropagation(); onDeleteTrack(track.id); }}
          >
            ✕
          </button>
        </div>
        <div className="flex items-center gap-2 mt-1">
          <span className="text-[10px] text-zinc-500 uppercase">{track.type}</span>
          {isMuted && <span className="text-[10px] text-red-400" title="Muted">M</span>}
          {track.solo === 1 && <span className="text-[10px] text-yellow-400" title="Solo">S</span>}
          {track.visible === 0 && <span className="text-[10px] text-zinc-500" title="Hidden">H</span>}
          {track.locked === 1 && <span className="text-[10px] text-zinc-500" title="Locked">L</span>}
          {track.backdropEffect && track.backdropEffect !== "none" && (
            <span
              className="text-[10px] text-blue-400"
              title={`Backdrop: ${track.backdropEffect} @ ${Math.round((track.backdropIntensity ?? 0.5) * 100)}%`}
            >
              ◉{track.backdropEffect}
            </span>
          )}
          {isTranscribing && <span className="text-[10px] text-yellow-400 animate-pulse">Transcribing...</span>}
          {isAnalyzingScenes && <span className="text-[10px] text-cyan-400 animate-pulse">Analyzing...</span>}
        </div>
      </div>
      {ctxMenu && (
        <TrackContextMenu
          track={track}
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          onRequestRename={() => { setNameDraft(track.name); setRenaming(true); }}
          onRequestDelete={() => onDeleteTrack(track.id)}
        />
      )}

      {/* Clip / Overlay area */}
      <div
        className="flex-1 relative"
        style={{ minHeight: `${laneCount * LANE_HEIGHT}px` }}
        onClick={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = e.clientX - rect.left;
          onSeek(x / pxPerSec);
        }}
      >
        {/* Render clips (for video/audio tracks) */}
        {track.clips.map((clip) => {
          const offset = clip.offset || 0;
          const ts = clip.trimStart || 0;
          const te = clip.trimEnd || clip.duration || 0;
          const effectiveDur = clipEffectiveDur(clip);
          const isClipSelected = selectedClipId === clip.id;
          const isClipVideo = clip.type === "video";

          return (
            <ClipBlock
              key={clip.id}
              clip={clip}
              track={track}
              pxPerSec={pxPerSec}
              currentTime={currentTime}
              isSelected={isClipSelected}
              transcriptions={trackTranscriptions}
              lane={laneMap.get(clip.id) || 0}
              laneHeight={LANE_HEIGHT}
              onSelect={() => { onSelectOverlay(null); onSelectClip(clip.id); }}
              onMove={(newOffset) => updateClip(clip.id, { offset: newOffset })}
              onTrimStart={(ts) => updateClip(clip.id, { trimStart: ts })}
              onTrimEnd={(te) => updateClip(clip.id, { trimEnd: te })}
            />
          );
        })}

        {/* Render transition indicators */}
        {!isGraphics && (track.transitions || []).map((trans) => {
          const clipA = track.clips.find((c) => c.id === trans.clipAId);
          const clipB = track.clips.find((c) => c.id === trans.clipBId);
          if (!clipA || !clipB) return null;

          const clipAEnd = (clipA.offset || 0) + ((clipA.trimEnd || clipA.duration || 0) - (clipA.trimStart || 0)) / (clipA.speed || 1);
          const clipBStart = clipB.offset || 0;
          // Position the indicator at the boundary between clips
          const midPoint = (clipAEnd + clipBStart) / 2;
          const indicatorWidth = Math.max(trans.duration * pxPerSec, 20);

          return (
            <div
              key={trans.id}
              className="absolute top-0 bottom-0 flex items-center justify-center pointer-events-none z-[6]"
              style={{
                left: `${midPoint * pxPerSec - indicatorWidth / 2}px`,
                width: `${indicatorWidth}px`,
              }}
            >
              <div className="w-full h-full bg-gradient-to-r from-yellow-500/20 via-yellow-500/40 to-yellow-500/20 border-x border-yellow-500/30 flex items-center justify-center">
                <span
                  className="text-[8px] text-yellow-300 font-medium select-none pointer-events-auto cursor-pointer px-1.5 py-1 rounded hover:bg-yellow-500/20"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectTransition(trans);
                  }}
                >
                  {trans.type === "crossfade" ? "X" : trans.type.charAt(0).toUpperCase()}
                </span>
              </div>
            </div>
          );
        })}

        {/* Scene description markers */}
        {!isGraphics && trackScenes.map((scene) => (
          <div
            key={scene.id}
            className="absolute top-0 z-[4] group"
            style={{ left: `${scene.time * pxPerSec - 4}px` }}
            title={scene.description || "Scene"}
          >
            <div className="w-2 h-2 rotate-45 bg-cyan-400 border border-cyan-300 mt-0.5 mx-auto" />
            <div className="hidden group-hover:block absolute top-3 left-1/2 -translate-x-1/2 bg-zinc-800 border border-zinc-600 rounded px-2 py-1 text-[9px] text-zinc-200 whitespace-nowrap max-w-[200px] truncate z-50 shadow-lg pointer-events-none">
              {scene.description || "Scene"}
            </div>
          </div>
        ))}

        {/* Render overlays (for graphics tracks) */}
        {isGraphics && (track.overlays || []).map((overlay) => (
          <OverlayBlock
            key={overlay.id}
            overlay={overlay}
            pxPerSec={pxPerSec}
            isSelected={selectedOverlayId === overlay.id}
            lane={laneMap.get(overlay.id) || 0}
            laneHeight={LANE_HEIGHT}
            laneCount={laneCount}
            onSelect={() => { onSelectClip(""); onSelectOverlay(overlay.id); }}
            onUpdateTiming={(startTime, endTime) => updateOverlay(overlay.id, { startTime, endTime })}
            onUpdateOrder={(order) => updateOverlay(overlay.id, { order })}
            siblingOverlays={(track.overlays || []).filter((o) => o.id !== overlay.id && (laneMap.get(o.id) || 0) === (laneMap.get(overlay.id) || 0))}
          />
        ))}
      </div>
    </div>
  );
}

function ClipActionBar({ clipId, currentTime }: { clipId: string; currentTime: number }) {
  const tracks = useStore((s) => s.tracks);
  const splitClip = useStore((s) => s.splitClip);
  const deleteClip = useStore((s) => s.deleteClip);
  const extractAudio = useStore((s) => s.extractAudio);
  const freezeFrame = useStore((s) => s.freezeFrame);
  const toggleClipLock = useStore((s) => s.toggleClipLock);
  const transcribeTrack = useStore((s) => s.transcribeTrack);
  const transcribingTrackIds = useStore((s) => s.transcribingTrackIds);
  const analyzeScenes = useStore((s) => s.analyzeScenes);
  const analyzingSceneTrackIds = useStore((s) => s.analyzingSceneTrackIds);
  const createTransition = useStore((s) => s.createTransition);

  const track = tracks.find((t) => t.clips.some((c) => c.id === clipId));
  const clip = track?.clips.find((c) => c.id === clipId);
  if (!track || !clip) return null;

  const offset = clip.offset || 0;
  const effectiveDur = clipEffectiveDur(clip);
  const isClipVideo = clip.type === "video";
  const isTranscribing = transcribingTrackIds.includes(track.id);
  const isAnalyzingScenes = analyzingSceneTrackIds.includes(track.id);

  const timelinePos = currentTime - offset;
  const canSplit = timelinePos > 0.05 && timelinePos < effectiveDur - 0.05;
  const splitTime = timelinePos * (clip.speed || 1);

  // Find adjacent clips for transition options
  const sortedClips = [...track.clips].sort((a, b) => (a.offset || 0) - (b.offset || 0));
  const clipIdx = sortedClips.findIndex((c) => c.id === clip.id);
  const prevClip = clipIdx > 0 ? sortedClips[clipIdx - 1] : null;
  const nextClip = clipIdx < sortedClips.length - 1 ? sortedClips[clipIdx + 1] : null;
  const existingTransitions = track.transitions || [];
  const hasTransBefore = prevClip && existingTransitions.some((t) =>
    t.clipAId === prevClip.id && t.clipBId === clip.id);
  const hasTransAfter = nextClip && existingTransitions.some((t) =>
    t.clipAId === clip.id && t.clipBId === nextClip.id);

  const btnBase = "text-[10px] px-2 py-1 rounded transition-colors";
  const btnEnabled = "bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white";
  const btnDisabled = "bg-zinc-800/50 text-zinc-600 cursor-not-allowed";
  const btnDanger = "bg-zinc-800 text-red-400 hover:bg-red-500/20 hover:text-red-300";

  return (
    <div className="flex items-center gap-1 px-4 py-1.5 border-b border-zinc-800 bg-zinc-900/95 overflow-x-auto shrink-0">
      <span className="text-[10px] text-zinc-500 mr-1 shrink-0">Clip:</span>
      <button
        className={`${btnBase} ${canSplit ? btnEnabled : btnDisabled}`}
        disabled={!canSplit}
        onClick={() => splitClip(track.id, clip.id, splitTime)}
        title="Split clip at current playhead position"
      >
        Split at Playhead
      </button>
      <button
        className={`${btnBase} ${canSplit && isClipVideo ? btnEnabled : btnDisabled}`}
        disabled={!canSplit || !isClipVideo}
        onClick={() => freezeFrame(clip.id, splitTime)}
        title="Create freeze frame at playhead"
      >
        Freeze Frame
      </button>

      <div className="w-px h-4 bg-zinc-700 mx-0.5" />

      <button
        className={`${btnBase} ${prevClip && !hasTransBefore ? btnEnabled : btnDisabled}`}
        disabled={!prevClip || !!hasTransBefore}
        onClick={() => prevClip && createTransition(prevClip.id, clip.id)}
        title="Add transition before this clip"
      >
        + Trans Before
      </button>
      <button
        className={`${btnBase} ${nextClip && !hasTransAfter ? btnEnabled : btnDisabled}`}
        disabled={!nextClip || !!hasTransAfter}
        onClick={() => nextClip && createTransition(clip.id, nextClip.id)}
        title="Add transition after this clip"
      >
        + Trans After
      </button>

      <div className="w-px h-4 bg-zinc-700 mx-0.5" />

      <button
        className={`${btnBase} ${isClipVideo ? btnEnabled : btnDisabled}`}
        disabled={!isClipVideo}
        onClick={() => extractAudio(clip.id)}
        title="Extract audio to separate track"
      >
        Extract Audio
      </button>
      <button
        className={`${btnBase} ${isTranscribing ? btnDisabled : btnEnabled}`}
        disabled={isTranscribing}
        onClick={() => transcribeTrack(track.id)}
        title="Transcribe audio"
      >
        {isTranscribing ? "Transcribing..." : "Transcribe"}
      </button>
      {isClipVideo && (
        <button
          className={`${btnBase} ${isAnalyzingScenes ? btnDisabled : btnEnabled}`}
          disabled={isAnalyzingScenes}
          onClick={() => analyzeScenes(track.id)}
          title="Analyze scenes in video"
        >
          {isAnalyzingScenes ? "Analyzing..." : "Analyze Scenes"}
        </button>
      )}

      {clip.linkedClipId && (
        <>
          <div className="w-px h-4 bg-zinc-700 mx-0.5" />
          <button
            className={`${btnBase} ${btnEnabled}`}
            onClick={() => toggleClipLock(clip.id)}
            title={clip.locked ? "Unlock from video" : "Lock to video"}
          >
            {clip.locked ? "Unlock" : "Lock to Video"}
          </button>
        </>
      )}

      <div className="flex-1" />

      <button
        className={`${btnBase} ${btnDanger}`}
        onClick={() => deleteClip(clip.id)}
        title="Delete this clip"
      >
        Delete Clip
      </button>
    </div>
  );
}

function OverlayActionBar({ overlayId }: { overlayId: string }) {
  const deleteOverlay = useStore((s) => s.deleteOverlay);

  return (
    <div className="flex items-center gap-1 px-4 py-1.5 border-b border-zinc-800 bg-zinc-900/95 shrink-0">
      <span className="text-[10px] text-zinc-500 mr-1">Overlay:</span>
      <div className="flex-1" />
      <button
        className="text-[10px] px-2 py-1 rounded bg-zinc-800 text-red-400 hover:bg-red-500/20 hover:text-red-300 transition-colors"
        onClick={() => deleteOverlay(overlayId)}
        title="Delete this overlay"
      >
        Delete Overlay
      </button>
    </div>
  );
}

function ClipPropertiesPanel({ clipId }: { clipId: string }) {
  const tracks = useStore((s) => s.tracks);
  const updateClip = useStore((s) => s.updateClip);

  const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
  if (!clip) return null;

  const speed = clip.speed || 1;
  const fadeIn = clip.fadeIn || 0;
  const fadeOut = clip.fadeOut || 0;
  const volume = clip.volume ?? 1;
  const preservePitch = clip.preservePitch !== 0;

  return (
    <div className="border-t border-zinc-800 bg-zinc-900 p-3 max-h-48 overflow-y-auto">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-zinc-300">Clip Properties</span>
        <span className="text-[10px] text-zinc-500 truncate ml-2">{clip.fileName}</span>
      </div>

      <div className="grid grid-cols-4 gap-x-3 gap-y-1.5 text-[10px]">
        {/* Volume */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Volume</label>
          <div className="flex items-center gap-1">
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={volume}
              onChange={(e) => updateClip(clipId, { volume: Number(e.target.value) })}
              className="flex-1 h-1 accent-emerald-500"
            />
            <span className="text-zinc-300 w-8 text-right">{Math.round(volume * 100)}%</span>
          </div>
          {clip.audioMuted ? (
            <span className="text-[9px] text-amber-400 mt-0.5 block">Audio extracted</span>
          ) : null}
        </div>

        {/* Speed */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Speed</label>
          <div className="flex items-center gap-1">
            <input
              type="range"
              min={0.25}
              max={4}
              step={0.05}
              value={speed}
              onChange={(e) => updateClip(clipId, { speed: Number(e.target.value) })}
              className="flex-1 h-1 accent-cyan-500"
            />
            <span className="text-zinc-300 w-8 text-right">{speed.toFixed(2)}x</span>
          </div>
          <div className="flex gap-1 mt-1">
            {[0.25, 0.5, 1, 1.5, 2, 4].map((s) => (
              <button
                key={s}
                onClick={() => updateClip(clipId, { speed: s })}
                className={`text-[9px] px-1 py-0.5 rounded ${speed === s ? "bg-cyan-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
              >
                {s}x
              </button>
            ))}
          </div>
        </div>

        {/* Fade In */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Fade In</label>
          <div className="flex items-center gap-1">
            <input
              type="range"
              min={0}
              max={5}
              step={0.1}
              value={fadeIn}
              onChange={(e) => updateClip(clipId, { fadeIn: Number(e.target.value) })}
              className="flex-1 h-1 accent-blue-500"
            />
            <span className="text-zinc-300 w-6 text-right">{fadeIn.toFixed(1)}s</span>
          </div>
        </div>

        {/* Fade Out */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Fade Out</label>
          <div className="flex items-center gap-1">
            <input
              type="range"
              min={0}
              max={5}
              step={0.1}
              value={fadeOut}
              onChange={(e) => updateClip(clipId, { fadeOut: Number(e.target.value) })}
              className="flex-1 h-1 accent-blue-500"
            />
            <span className="text-zinc-300 w-6 text-right">{fadeOut.toFixed(1)}s</span>
          </div>
        </div>
      </div>

      {/* Speed ramp & pitch controls — only relevant when speed != 1 */}
      {speed !== 1 && (
        <>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px] mt-2">
            {/* Speed Ramp In */}
            <div>
              <label className="text-zinc-500 block mb-0.5">Speed Ramp In</label>
              <div className="flex items-center gap-1">
                <input
                  type="range"
                  min={0}
                  max={5}
                  step={0.1}
                  value={clip.speedRampIn || 0}
                  onChange={(e) => updateClip(clipId, { speedRampIn: Number(e.target.value) })}
                  className="flex-1 h-1 accent-purple-500"
                />
                <span className="text-zinc-300 w-6 text-right">{(clip.speedRampIn || 0).toFixed(1)}s</span>
              </div>
            </div>

            {/* Speed Ramp Out */}
            <div>
              <label className="text-zinc-500 block mb-0.5">Speed Ramp Out</label>
              <div className="flex items-center gap-1">
                <input
                  type="range"
                  min={0}
                  max={5}
                  step={0.1}
                  value={clip.speedRampOut || 0}
                  onChange={(e) => updateClip(clipId, { speedRampOut: Number(e.target.value) })}
                  className="flex-1 h-1 accent-purple-500"
                />
                <span className="text-zinc-300 w-6 text-right">{(clip.speedRampOut || 0).toFixed(1)}s</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 mt-2">
            <input
              type="checkbox"
              checked={preservePitch}
              onChange={(e) => updateClip(clipId, { preservePitch: e.target.checked ? 1 : 0 })}
              className="accent-cyan-500"
            />
            <span className="text-[10px] text-zinc-400">Preserve audio pitch</span>
          </div>
        </>
      )}

      {/* Chroma Key (Green Screen) — only for video clips */}
      {clip.type === "video" && (
        <div className="mt-2 pt-2 border-t border-zinc-800">
          <div className="flex items-center gap-2 mb-1.5">
            <input
              type="checkbox"
              checked={!!clip.chromaKeyEnabled}
              onChange={(e) => updateClip(clipId, { chromaKeyEnabled: e.target.checked ? 1 : 0 })}
              className="accent-green-500"
            />
            <span className="text-[10px] font-semibold text-zinc-300">Chroma Key (Green Screen)</span>
          </div>

          {!!clip.chromaKeyEnabled && (
            <div className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-[10px]">
              {/* Key Color */}
              <div>
                <label className="text-zinc-500 block mb-0.5">Key Color</label>
                <div className="flex items-center gap-1">
                  <input
                    type="color"
                    value={clip.chromaKeyColor || "#00ff00"}
                    onChange={(e) => updateClip(clipId, { chromaKeyColor: e.target.value })}
                    className="w-6 h-5 rounded border border-zinc-700 bg-transparent cursor-pointer"
                  />
                  <span className="text-zinc-400">{clip.chromaKeyColor || "#00ff00"}</span>
                </div>
              </div>

              {/* Tolerance (Similarity) */}
              <div>
                <label className="text-zinc-500 block mb-0.5">Tolerance</label>
                <div className="flex items-center gap-1">
                  <input
                    type="range"
                    min={0.01}
                    max={1}
                    step={0.01}
                    value={clip.chromaKeySimilarity ?? 0.3}
                    onChange={(e) => updateClip(clipId, { chromaKeySimilarity: Number(e.target.value) })}
                    className="flex-1 h-1 accent-green-500"
                  />
                  <span className="text-zinc-300 w-7 text-right">{((clip.chromaKeySimilarity ?? 0.3) * 100).toFixed(0)}%</span>
                </div>
              </div>

              {/* Edge Softness (Blend) */}
              <div>
                <label className="text-zinc-500 block mb-0.5">Softness</label>
                <div className="flex items-center gap-1">
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={clip.chromaKeyBlend ?? 0.05}
                    onChange={(e) => updateClip(clipId, { chromaKeyBlend: Number(e.target.value) })}
                    className="flex-1 h-1 accent-green-500"
                  />
                  <span className="text-zinc-300 w-7 text-right">{((clip.chromaKeyBlend ?? 0.05) * 100).toFixed(0)}%</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ClipBlock({
  clip,
  track,
  pxPerSec,
  currentTime,
  isSelected,
  transcriptions,
  lane,
  laneHeight,
  onSelect,
  onMove,
  onTrimStart,
  onTrimEnd,
}: {
  clip: import("../../types").Clip;
  track: Track;
  pxPerSec: number;
  currentTime: number;
  isSelected: boolean;
  transcriptions: import("../../types").Transcription[];
  lane: number;
  laneHeight: number;
  onSelect: () => void;
  onMove: (offset: number) => void;
  onTrimStart: (trimStart: number) => void;
  onTrimEnd: (trimEnd: number) => void;
}) {
  const offset = clip.offset || 0;
  const ts = clip.trimStart || 0;
  const te = clip.trimEnd || clip.duration || 0;
  const clipSpeed = clip.speed || 1;
  const effectiveDur = clipEffectiveDur(clip);
  const isClipVideo = clip.type === "video";
  const totalDuration = clip.duration || 0;
  const clipTranscriptions = transcriptions.filter(
    (t) => t.endTime > ts && t.startTime < te
  );

  const updateClipStore = useStore((s) => s.updateClip);
  const moveClipToTrack = useStore((s) => s.moveClipToTrack);
  const allTracks = useStore((s) => s.tracks);
  const isDraggingRef = useRef(false);

  const handleMoveDrag = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    isDraggingRef.current = true;
    const startX = e.clientX;
    const startY = e.clientY;
    const origOffset = offset;
    const isRipple = e.ctrlKey || e.metaKey;
    let movedToTrack = false;
    const scroller = createAutoScroller(e.currentTarget as HTMLElement);

    const subsequentClips = isRipple
      ? track.clips
          .filter((c) => c.id !== clip.id && (c.offset || 0) >= origOffset + effectiveDur - 0.01)
          .map((c) => ({ id: c.id, origOffset: c.offset || 0 }))
      : [];

    const onMouseMove = (ev: MouseEvent) => {
      scroller.update(ev.clientX);
      const dx = ev.clientX - startX + scroller.scrollDelta();
      const dt = dx / pxPerSec;
      const newOffset = Math.max(0, origOffset + dt);
      const roundedOffset = Math.round(newOffset * 10) / 10;
      onMove(roundedOffset);

      if (isRipple) {
        for (const sc of subsequentClips) {
          const newScOffset = Math.max(0, sc.origOffset + dt);
          updateClipStore(sc.id, { offset: Math.round(newScOffset * 10) / 10 });
        }
      }
    };
    const onMouseUp = (ev: MouseEvent) => {
      scroller.stop();
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);

      // Check for cross-track drop: find which track row the cursor is over
      const dy = ev.clientY - startY;
      if (Math.abs(dy) > 20) {
        const el = document.elementFromPoint(ev.clientX, ev.clientY);
        if (el) {
          // Walk up to find a track row element with data-track-id
          let node: HTMLElement | null = el as HTMLElement;
          while (node && !node.dataset?.trackId) {
            node = node.parentElement;
          }
          if (node?.dataset?.trackId && node.dataset.trackId !== track.id) {
            const targetTrack = allTracks.find((t) => t.id === node!.dataset.trackId);
            if (targetTrack && targetTrack.type === track.type) {
              movedToTrack = true;
              moveClipToTrack(clip.id, targetTrack.id);
            }
          }
        }
      }

      setTimeout(() => { isDraggingRef.current = false; }, 50);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }, [offset, effectiveDur, pxPerSec, onMove, clip.id, track, allTracks, updateClipStore, moveClipToTrack]);

  const handleEdgeDrag = useCallback((edge: "left" | "right", e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    isDraggingRef.current = true;
    const startX = e.clientX;
    const origTs = ts;
    const origTe = te;
    const origOffset = offset;
    const scroller = createAutoScroller(e.currentTarget as HTMLElement);

    const onMouseMove = (ev: MouseEvent) => {
      scroller.update(ev.clientX);
      const dx = ev.clientX - startX + scroller.scrollDelta();
      const dt = dx / pxPerSec;

      if (edge === "left") {
        const newTs = Math.max(0, Math.min(origTs + dt, origTe - 0.1));
        const delta = newTs - origTs;
        onTrimStart(Math.round(newTs * 10) / 10);
        onMove(Math.round((origOffset + delta) * 10) / 10);
      } else {
        const newTe = Math.max(origTs + 0.1, Math.min(origTe + dt, totalDuration));
        onTrimEnd(Math.round(newTe * 10) / 10);
      }
    };
    const onMouseUp = () => {
      scroller.stop();
      setTimeout(() => { isDraggingRef.current = false; }, 50);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }, [ts, te, offset, totalDuration, pxPerSec, onTrimStart, onTrimEnd, onMove]);

  return (
    <div
      className={`absolute rounded group ${
        isClipVideo
          ? "bg-blue-600/30 border border-blue-500/40"
          : "bg-green-600/30 border border-green-500/40"
      } ${isSelected ? "ring-1 ring-white/50 shadow-lg" : "hover:brightness-125"}`}
      style={{
        left: `${offset * pxPerSec}px`,
        width: `${Math.max(effectiveDur * pxPerSec, 4)}px`,
        top: `${lane * laneHeight + 2}px`,
        height: `${laneHeight - 4}px`,
      }}
      onClick={(e) => { e.stopPropagation(); onSelect(); }}
    >
      {/* Left trim handle */}
      <div
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-l"
        onMouseDown={(e) => handleEdgeDrag("left", e)}
      />

      {/* Center drag area (move) */}
      <div
        className="absolute left-1.5 right-1.5 top-0 bottom-0 cursor-grab active:cursor-grabbing z-[5]"
        onMouseDown={handleMoveDrag}
      />

      {/* Right trim handle */}
      <div
        className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-r"
        onMouseDown={(e) => handleEdgeDrag("right", e)}
      />

      {/* Label */}
      {effectiveDur * pxPerSec > 40 && (
        <div className="absolute inset-x-2 inset-y-0 flex items-center overflow-hidden pointer-events-none">
          {clip.linkedClipId && (
            <span className={`text-[9px] mr-1 ${clip.locked ? "text-amber-400" : "text-zinc-500"}`} title={clip.locked ? "Locked to video" : "Unlocked"}>
              {clip.locked ? "\u{1F512}" : "\u{1F513}"}
            </span>
          )}
          {clipSpeed !== 1 && (
            <span className="text-[9px] mr-1 text-cyan-400 font-medium">
              {clipSpeed}x{(clip.speedRampIn || clip.speedRampOut) ? " ~" : ""}
            </span>
          )}
          <span className="text-[10px] text-zinc-200 truncate">{clip.fileName}</span>
        </div>
      )}

      {/* Fade indicators */}
      {clip.fadeIn && clip.fadeIn > 0 && (
        <div className="absolute left-0 top-0 bottom-0 pointer-events-none"
          style={{ width: Math.min(clip.fadeIn / effectiveDur * 100, 50) + "%" }}>
          <div className="w-full h-full bg-gradient-to-r from-white/20 to-transparent" />
        </div>
      )}
      {clip.fadeOut && clip.fadeOut > 0 && (
        <div className="absolute right-0 top-0 bottom-0 pointer-events-none"
          style={{ width: Math.min(clip.fadeOut / effectiveDur * 100, 50) + "%" }}>
          <div className="w-full h-full bg-gradient-to-l from-white/20 to-transparent" />
        </div>
      )}

      {/* Waveform */}
      {!isClipVideo && clip.waveformData && effectiveDur * pxPerSec > 20 && (
        <WaveformMini waveformData={clip.waveformData} />
      )}

      {/* Transcription strip */}
      {clipTranscriptions.length > 0 && effectiveDur * pxPerSec > 20 && (
        <div className="absolute left-0 right-0 bottom-0 h-5 bg-zinc-900/60 border-t border-zinc-700/30 overflow-hidden pointer-events-none">
          {clipTranscriptions.map((t) => {
            const clipWidth = effectiveDur * pxPerSec;
            const localStart = Math.max(0, (t.startTime - ts) / clipSpeed);
            const localEnd = Math.min(effectiveDur, (t.endTime - ts) / clipSpeed);
            const left = (localStart / effectiveDur) * clipWidth;
            const segWidth = ((localEnd - localStart) / effectiveDur) * clipWidth;
            if (segWidth < 4) return null;
            const speakerColors: Record<string, string> = {
              "0": "rgba(59,130,246,0.3)", "1": "rgba(168,85,247,0.3)",
              "2": "rgba(34,197,94,0.3)", "3": "rgba(249,115,22,0.3)",
              A: "rgba(59,130,246,0.3)", B: "rgba(168,85,247,0.3)",
            };
            const bg = t.speaker ? (speakerColors[t.speaker] || "rgba(100,100,100,0.3)") : "rgba(100,100,100,0.2)";
            return (
              <div
                key={t.id}
                className="absolute top-0 bottom-0 flex items-center overflow-hidden border-r border-zinc-800/30"
                style={{ left, width: segWidth, backgroundColor: bg }}
              >
                {segWidth > 30 && (
                  <span className="text-[8px] text-zinc-300 px-0.5 truncate">{t.text}</span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function OverlayBlock({
  overlay,
  pxPerSec,
  isSelected,
  lane,
  laneHeight,
  laneCount,
  onSelect,
  onUpdateTiming,
  onUpdateOrder,
  siblingOverlays,
}: {
  overlay: Overlay;
  pxPerSec: number;
  isSelected: boolean;
  lane: number;
  laneHeight: number;
  laneCount: number;
  onSelect: () => void;
  onUpdateTiming: (startTime: number, endTime: number) => void;
  onUpdateOrder: (order: number) => void;
  siblingOverlays: Overlay[];
}) {
  const updateOverlayStore = useStore((s) => s.updateOverlay);
  const overlayDraggingRef = useRef(false);
  const duration = overlay.endTime - overlay.startTime;
  const props = typeof overlay.properties === "string"
    ? JSON.parse(overlay.properties) : overlay.properties;

  const bgColors = {
    text: "rgba(168,85,247,0.3)",
    shape: "rgba(249,115,22,0.3)",
    image: "rgba(20,184,166,0.3)",
  };
  const borderColors = {
    text: "rgba(168,85,247,0.5)",
    shape: "rgba(249,115,22,0.5)",
    image: "rgba(20,184,166,0.5)",
  };

  const handleEdgeDrag = useCallback((edge: "left" | "right", e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    overlayDraggingRef.current = true;
    const startX = e.clientX;
    const origStart = overlay.startTime;
    const origEnd = overlay.endTime;
    const scroller = createAutoScroller(e.currentTarget as HTMLElement);

    const onMove = (ev: MouseEvent) => {
      scroller.update(ev.clientX);
      const dx = ev.clientX - startX + scroller.scrollDelta();
      const dt = dx / pxPerSec;

      if (edge === "left") {
        const newStart = Math.max(0, Math.min(origStart + dt, origEnd - 0.1));
        onUpdateTiming(Math.round(newStart * 10) / 10, origEnd);
      } else {
        const newEnd = Math.max(origStart + 0.1, origEnd + dt);
        onUpdateTiming(origStart, Math.round(newEnd * 10) / 10);
      }
    };

    const onUp = () => {
      scroller.stop();
      setTimeout(() => { overlayDraggingRef.current = false; }, 50);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [overlay.startTime, overlay.endTime, pxPerSec, onUpdateTiming]);

  const handleMoveDrag = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    overlayDraggingRef.current = true;
    const startX = e.clientX;
    const startY = e.clientY;
    const origStart = overlay.startTime;
    const origEnd = overlay.endTime;
    const dur = origEnd - origStart;
    const origLane = lane;
    let currentLane = origLane;
    const isRipple = e.ctrlKey || e.metaKey;
    const scroller = createAutoScroller(e.currentTarget as HTMLElement);
    const subsequent = isRipple
      ? siblingOverlays
          .filter((o) => o.startTime >= origEnd - 0.01)
          .map((o) => ({ id: o.id, origStart: o.startTime, origEnd: o.endTime }))
      : [];

    const onMove = (ev: MouseEvent) => {
      scroller.update(ev.clientX);
      const dx = ev.clientX - startX + scroller.scrollDelta();
      const dy = ev.clientY - startY;
      const dt = dx / pxPerSec;
      const newStart = Math.max(0, origStart + dt);
      onUpdateTiming(Math.round(newStart * 10) / 10, Math.round((newStart + dur) * 10) / 10);

      if (isRipple) {
        for (const so of subsequent) {
          const ns = Math.max(0, so.origStart + dt);
          const ne = so.origEnd + (ns - so.origStart);
          updateOverlayStore(so.id, {
            startTime: Math.round(ns * 10) / 10,
            endTime: Math.round(ne * 10) / 10,
          });
        }
      }

      // Track vertical movement for lane/order changes
      const laneOffset = Math.round(dy / laneHeight);
      currentLane = Math.max(0, Math.min(laneCount - 1, origLane + laneOffset));
    };

    const onUp = () => {
      scroller.stop();
      // If lane changed, update the order to match the new lane position
      if (currentLane !== origLane) {
        onUpdateOrder(Math.max(0, currentLane));
      }
      setTimeout(() => { overlayDraggingRef.current = false; }, 50);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [overlay.startTime, overlay.endTime, pxPerSec, laneHeight, laneCount, lane, onUpdateTiming, onUpdateOrder, siblingOverlays, updateOverlayStore]);

  return (
    <div
      className={`absolute rounded group
        ${isSelected ? "ring-1 ring-white/50 shadow-lg" : "hover:brightness-125"}`}
      style={{
        left: `${overlay.startTime * pxPerSec}px`,
        width: `${Math.max(duration * pxPerSec, 4)}px`,
        top: `${lane * laneHeight + 2}px`,
        height: `${laneHeight - 4}px`,
        backgroundColor: bgColors[overlay.type] || bgColors.text,
        borderWidth: 1,
        borderStyle: "solid",
        borderColor: borderColors[overlay.type] || borderColors.text,
      }}
      onClick={(e) => { e.stopPropagation(); onSelect(); }}
    >
      {/* Left drag handle */}
      <div
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-l"
        onMouseDown={(e) => handleEdgeDrag("left", e)}
      />

      {/* Center drag area (move) */}
      <div
        className="absolute left-1.5 right-1.5 top-0 bottom-0 cursor-grab active:cursor-grabbing z-[5]"
        onMouseDown={handleMoveDrag}
      />

      {/* Right drag handle */}
      <div
        className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-r"
        onMouseDown={(e) => handleEdgeDrag("right", e)}
      />

      {/* Label */}
      {duration * pxPerSec > 30 && (
        <div className="absolute inset-x-2 inset-y-0 flex items-center overflow-hidden pointer-events-none">
          <span className="text-[10px] text-zinc-200 truncate">
            {overlay.type === "text" ? (props.text as string || overlay.name) : overlay.name || overlay.type}
          </span>
        </div>
      )}
    </div>
  );
}

function TimeRuler({ pxPerSec, totalDuration }: { pxPerSec: number; totalDuration: number }) {
  const marks: { time: number; label: string; major: boolean }[] = [];

  let interval = 1;
  if (pxPerSec < 20) interval = 10;
  else if (pxPerSec < 40) interval = 5;
  else if (pxPerSec < 80) interval = 2;
  else if (pxPerSec >= 150) interval = 0.5;

  for (let t = 0; t <= totalDuration; t += interval) {
    const roundedT = Math.round(t * 10) / 10;
    const major = roundedT % (interval >= 1 ? 5 : 1) === 0;
    marks.push({ time: roundedT, label: major ? formatTimeShort(roundedT) : "", major });
  }

  return (
    <>
      {marks.map((mark) => (
        <div
          key={mark.time}
          className="absolute top-0 flex flex-col items-center"
          style={{ left: mark.time * pxPerSec }}
        >
          <div className={`w-px ${mark.major ? "h-4 bg-zinc-500" : "h-2 bg-zinc-700"}`} />
          {mark.label && (
            <span className="text-[9px] text-zinc-500 mt-0.5 select-none">{mark.label}</span>
          )}
        </div>
      ))}
    </>
  );
}

function WaveformMini({ waveformData }: { waveformData: string }) {
  let peaks: number[];
  try { peaks = JSON.parse(waveformData); } catch { return null; }
  if (!peaks || peaks.length === 0) return null;

  const height = 40;
  const width = peaks.length;
  const mid = height / 2;

  const pathD = peaks
    .map((p, i) => `M${i},${mid - p * mid}L${i},${mid + p * mid}`)
    .join("");

  return (
    <svg
      className="absolute inset-0 w-full h-full opacity-40"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
    >
      <path d={pathD} stroke="currentColor" strokeWidth="1" fill="none" className="text-green-400" />
    </svg>
  );
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 100);
  return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}.${ms.toString().padStart(2, "0")}`;
}

function formatTimeShort(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return s > 0 ? `${m}:${s.toString().padStart(2, "0")}` : `${m}m`;
}

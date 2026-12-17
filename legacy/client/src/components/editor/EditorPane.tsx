import { useCallback, useRef, useState, useEffect, useMemo } from "react";

const LANE_HEIGHT = 52; // px per lane
const THUMB_COUNT = 20; // mirrors default in server/lib/thumbnails.ts
const thumbUrl = (clipId: string, i: number) =>
  `/api/thumbnails/${clipId}/${String(i + 1).padStart(4, "0")}.jpg`;

const OVERLAY_THUMB_COUNT = 10; // mirrors server/lib/overlayThumbnails.ts
const overlayThumbUrl = (overlayId: string, i: number, version: string) =>
  `/api/overlay-thumbnails/${overlayId}/${String(i + 1).padStart(4, "0")}.jpg?v=${encodeURIComponent(version)}`;
import { useStore } from "../../store";
import { api } from "../../api/client";
import { VideoPreview } from "./VideoPreview";
import { InfographicPropertiesPanel } from "./InfographicPropertiesPanel";
import { InfographicLibrary } from "./InfographicLibrary";
import { TransitionPicker } from "./TransitionPicker";
import { TrackContextMenu } from "./TrackContextMenu";
import { StyleguideBuilderPane } from "../styleguide/StyleguideBuilderPane";
import { RemotionEditorPane } from "./remotion/RemotionEditorPane";
import { RegenerateAssetPopover } from "./RegenerateAssetPopover";
import { RecordModal } from "./RecordModal";
import { AudioRecordModal } from "./AudioRecordModal";
import { DownsampleDialog } from "./DownsampleDialog";
import { EffectsPanel } from "./EffectsPanel";
import { parseResolution, exceedsResolution } from "../../lib/projectPresets";
import { fitCanvasBox, coverCanvasBox, matchesCanvasBox } from "../../lib/canvasFrameFit";
import { Icon } from "../ui/Icon";
import { saveCurrentFrame } from "../../lib/saveFrame";
import { useMenuPosition } from "../../lib/useMenuPosition";
import type { Track, Clip, ClipZoom, Hotspot, HotspotKind, Overlay, Transition, AssetProvenance, ReactionSource, ReactionSession } from "../../types";

/** Track that clip-hunt drops candidates on; its clips seed the reaction queue.
 *  Mirrors REVIEW_TRACK_NAME in server/lib/subAgent.ts. */
const REVIEW_TRACK_NAME = "🔎 Clip Review";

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
  const editingComponentHash = useStore((s) => s.editingComponentHash);
  const editingScope = useStore((s) => s.editingScope);
  const activeStyleguideId = useStore((s) => s.activeStyleguideId);
  // Only intercept here for overlay-scoped editing - styleguide-scoped editing
  // swaps inside StyleguideBuilderPane so the user lands back on the
  // animations tab when they're done, not the project timeline.
  if (editingComponentHash && editingScope === "overlay") return <RemotionEditorPane />;
  if (activeStyleguideId) return <StyleguideBuilderPane />;
  return <ProjectEditorPane />;
}

function ProjectEditorPane() {
  const project = useStore((s) => s.project);
  const tracks = useStore((s) => s.tracks);
  const assets = useStore((s) => s.assets);
  const uploadTrack = useStore((s) => s.uploadTrack);
  const uploadReaction = useStore((s) => s.uploadReaction);
  const currentTime = useStore((s) => s.currentTime);
  const isPlaying = useStore((s) => s.isPlaying);
  const setIsPlaying = useStore((s) => s.setIsPlaying);
  const setCurrentTime = useStore((s) => s.setCurrentTime);
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const selectedClipId = useStore((s) => s.selectedClipId);
  const selectedClipIds = useStore((s) => s.selectedClipIds);
  const stitchClips = useStore((s) => s.stitchClips);
  const selectTrack = useStore((s) => s.selectTrack);
  const selectClip = useStore((s) => s.selectClip);
  const deleteClip = useStore((s) => s.deleteClip);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const selectOverlay = useStore((s) => s.selectOverlay);
  const createOverlay = useStore((s) => s.createOverlay);

  // Reaction queue: video clips from tracks marked as reaction sources - either
  // the AI clip-hunt review track OR any track the user flags via its context
  // menu. Ordered top-to-bottom by track, then left-to-right by offset. When
  // non-empty, the recorder opens in reaction mode (play each while recording).
  const reactionSources = useMemo<ReactionSource[]>(() => {
    const sourceTracks = tracks
      .filter((t) => t.reactionSource === 1 || t.name === REVIEW_TRACK_NAME)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    if (sourceTracks.length === 0) return [];
    const byPath = new Map(assets.map((a) => [a.filePath, a] as const));
    return sourceTracks.flatMap((t) =>
      [...t.clips]
        .filter((c) => c.type === "video")
        .sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))
        .map((c) => {
          const asset = byPath.get(c.filePath);
          const trimStart = c.trimStart ?? 0;
          const trimEnd = c.trimEnd ?? c.duration ?? 0;
          const label = String(asset?.description || asset?.prompt || c.fileName || "clip").slice(0, 80);
          return {
            sourceClipId: c.id,
            label,
            filePath: c.filePath,
            trimStart,
            trimEnd,
            duration: Math.max(0, trimEnd - trimStart),
            thumbnailUrl: c.thumbnailsPath ? thumbUrl(c.id, 0) : undefined,
          };
        }),
    );
  }, [tracks, assets]);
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
  const [showRecord, setShowRecord] = useState(false);
  const [showAudioRecord, setShowAudioRecord] = useState(false);
  const [frameSave, setFrameSave] = useState<
    { state: "saving" } | { state: "saved" | "error"; detail: string } | null
  >(null);
  const frameSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleSaveFrame = useCallback(async () => {
    if (frameSaveTimer.current) clearTimeout(frameSaveTimer.current);
    setFrameSave({ state: "saving" });
    try {
      const res = await saveCurrentFrame();
      setFrameSave({
        state: "saved",
        detail: res.mode === "desktop"
          ? `Saved to ${res.path}`
          : `Downloaded ${res.fileName} (browser mode: video layers only, overlays not included)`,
      });
    } catch (err) {
      setFrameSave({ state: "error", detail: err instanceof Error ? err.message : String(err) });
    }
    frameSaveTimer.current = setTimeout(() => setFrameSave(null), 3000);
  }, []);
  const [clipMenu, setClipMenu] = useState<{ x: number; y: number; clipIds: string[] } | null>(null);
  const [stitching, setStitching] = useState(false);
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
        <button
          onClick={handleSaveFrame}
          disabled={!(hasVideoClips || hasOverlays) || frameSave?.state === "saving"}
          className="text-[10px] px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
          title={frameSave && frameSave.state !== "saving" ? frameSave.detail : "Save the current frame as a JPG to your Downloads folder"}
        >
          <Icon name="image" size={10} />
          {frameSave?.state === "saving" ? "Saving..." :
            frameSave?.state === "saved" ? "Saved to Downloads" :
            frameSave?.state === "error" ? "Save failed" :
            "Save frame"}
        </button>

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
        <button
          onClick={() => setShowRecord(true)}
          className="text-[10px] px-2 py-1 rounded bg-red-600/80 hover:bg-red-500 text-white flex items-center gap-1"
          title="Record from camera / microphone"
        >
          <span className="w-1.5 h-1.5 rounded-full bg-white" /> Record
        </button>
        <button
          onClick={() => setShowAudioRecord(true)}
          className="text-[10px] px-2 py-1 rounded bg-red-600/80 hover:bg-red-500 text-white flex items-center gap-1"
          title="Record audio only from a microphone"
        >
          <Icon name="mic" size={10} /> Record audio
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
                    selectedClipIds={selectedClipIds}
                    selectedOverlayId={selectedOverlayId}
                    onSelectTrack={selectTrack}
                    onSelectClip={selectClip}
                    onSelectOverlay={selectOverlay}
                    onSeek={setCurrentTime}
                    onSelectTransition={setSelectedTransition}
                    onDeleteTrack={handleDeleteTrack}
                    onOpenClipMenu={(x, y, ids) => setClipMenu({ x, y, clipIds: ids })}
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
      {showRecord && (
        <RecordModal
          targetResolution={project?.resolution ?? undefined}
          reactionSources={reactionSources.length ? reactionSources : undefined}
          onClose={() => setShowRecord(false)}
          onSave={async (file: File, session?: ReactionSession) => {
            // With captured segments, slice the take into synced Reaction (PiP) +
            // Source tracks; otherwise it's a plain recording.
            if (session && session.segments.length) {
              await uploadReaction(file, session);
            } else {
              await uploadTrack(file);
            }
          }}
        />
      )}
      {showAudioRecord && (
        <AudioRecordModal
          onClose={() => setShowAudioRecord(false)}
          onSave={async (file: File) => { await uploadTrack(file); }}
        />
      )}
      {clipMenu && (
        <ClipContextMenu
          x={clipMenu.x}
          y={clipMenu.y}
          clipIds={clipMenu.clipIds}
          busy={stitching}
          onClose={() => setClipMenu(null)}
          onStitch={async () => {
            setStitching(true);
            try { await stitchClips(clipMenu.clipIds); }
            finally { setStitching(false); setClipMenu(null); }
          }}
        />
      )}
    </div>
  );
}

/**
 * Right-click menu for one or more selected clips. Its headline action is
 * "Stitch" - combine the selected clips into one (lossless when they're
 * contiguous pieces of the same source, otherwise a re-encoded concat). Only
 * enabled for 2+ video clips on the same track.
 */
function ClipContextMenu({
  x, y, clipIds, busy, onStitch, onClose,
}: {
  x: number; y: number; clipIds: string[]; busy: boolean;
  onStitch: () => void; onClose: () => void;
}) {
  const tracks = useStore((s) => s.tracks);
  const { ref, style } = useMenuPosition<HTMLDivElement>(x, y);
  useEffect(() => {
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [onClose]);

  const picked = clipIds
    .map((id) => tracks.flatMap((t) => t.clips.map((c) => ({ c, trackId: t.id }))).find((a) => a.c.id === id))
    .filter(Boolean) as { c: Clip; trackId: string }[];
  const sameTrack = picked.length >= 2 && picked.every((p) => p.trackId === picked[0].trackId);
  const allVideo = picked.every((p) => p.c.type === "video");
  const canStitch = sameTrack && allVideo && !busy;
  const reason = picked.length < 2 ? "Shift-click to select 2+ clips"
    : !sameTrack ? "Clips must be on the same track"
    : !allVideo ? "Only video clips can be stitched" : "";

  return (
    <div
      ref={ref}
      className="fixed z-[60] min-w-[190px] bg-zinc-900 border border-zinc-700 rounded shadow-xl py-1 text-xs text-zinc-200"
      style={style}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        disabled={!canStitch}
        onClick={() => { if (canStitch) onStitch(); }}
        className="w-full text-left px-3 py-1.5 flex items-center gap-2 hover:bg-zinc-800 disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-default"
      >
        <Icon name="layers" size={12} />
        {busy ? "Stitching…" : `Stitch ${picked.length || clipIds.length} clips`}
      </button>
      {reason && <div className="px-3 py-1 text-[10px] text-zinc-500 leading-snug">{reason}</div>}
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
  selectedClipIds,
  selectedOverlayId,
  onSelectTrack,
  onSelectClip,
  onSelectOverlay,
  onSeek,
  onSelectTransition,
  onDeleteTrack,
  onOpenClipMenu,
}: {
  track: Track;
  trackIndex: number;
  pxPerSec: number;
  currentTime: number;
  selectedTrackId: string | null;
  selectedClipId: string | null;
  selectedClipIds: string[];
  selectedOverlayId: string | null;
  onSelectTrack: (id: string) => void;
  onSelectClip: (id: string | null, additive?: boolean) => void;
  onSelectOverlay: (id: string | null) => void;
  onSeek: (t: number) => void;
  onSelectTransition: (t: Transition | null) => void;
  onDeleteTrack: (id: string) => void;
  onOpenClipMenu: (x: number, y: number, clipIds: string[]) => void;
}) {
  const updateOverlay = useStore((s) => s.updateOverlay);
  const updateClip = useStore((s) => s.updateClip);
  const transcribingTrackIds = useStore((s) => s.transcribingTrackIds);
  const trackTranscriptions = useStore((s) => s.transcriptions[track.id]) || [];
  const analyzingSceneTrackIds = useStore((s) => s.analyzingSceneTrackIds);
  const isDownsamplingTrack = useStore((s) => s.downsamplingTrackIds.includes(track.id));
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
          {isDownsamplingTrack && <span className="text-[10px] text-orange-400 animate-pulse">Downsampling...</span>}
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
          const isClipSelected = selectedClipIds.includes(clip.id);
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
              onSelect={(additive) => { onSelectOverlay(null); onSelectClip(clip.id, additive); }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                // Right-clicking a clip outside the current multi-selection makes
                // it the selection; inside it keeps the group so you can stitch.
                const ids = selectedClipIds.includes(clip.id) ? selectedClipIds : [clip.id];
                if (!selectedClipIds.includes(clip.id)) { onSelectOverlay(null); onSelectClip(clip.id); }
                onOpenClipMenu(e.clientX, e.clientY, ids);
              }}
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

// Custom-speed field bounds. The slider/presets cover the common 0.25–4× range;
// the numeric field can go beyond for e.g. heavily sped-up long recordings. The
// render pipeline handles arbitrary speeds (setpts for video, chained atempo for
// audio - see server/lib/video.ts), so these are just sane UI guardrails.
const MIN_SPEED_INPUT = 0.1;
const MAX_SPEED_INPUT = 20;

/** Trim float noise for display, e.g. 1.7500001 → "1.75", 2 → "2". */
function formatSpeed(s: number): string {
  return String(Math.round(s * 100) / 100);
}

function ClipPropertiesPanel({ clipId }: { clipId: string }) {
  const tracks = useStore((s) => s.tracks);
  const updateClip = useStore((s) => s.updateClip);
  const currentTime = useStore((s) => s.currentTime);
  const project = useStore((s) => s.project);

  const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
  const clipTrack = tracks.find((t) => t.clips.some((c) => c.id === clipId));
  const addEffectWindow = useStore((s) => s.addEffectWindow);
  const updateEffectWindow = useStore((s) => s.updateEffectWindow);
  const deleteEffectWindow = useStore((s) => s.deleteEffectWindow);
  const speed = clip?.speed || 1;

  // Editable custom-speed field. Buffer keystrokes locally and only persist on
  // commit (blur/Enter) so a server write + timeline ripple doesn't fire on
  // every character. Re-sync when the speed changes elsewhere (slider, presets,
  // or switching clips).
  const [speedDraft, setSpeedDraft] = useState(() => formatSpeed(speed));
  useEffect(() => { setSpeedDraft(formatSpeed(speed)); }, [speed, clipId]);

  if (!clip) return null;

  const commitSpeed = (raw: string) => {
    const v = parseFloat(raw);
    if (!Number.isFinite(v) || v <= 0) {
      setSpeedDraft(formatSpeed(speed)); // reject invalid, restore last good value
      return;
    }
    const clamped = Math.min(MAX_SPEED_INPUT, Math.max(MIN_SPEED_INPUT, v));
    updateClip(clipId, { speed: clamped });
    setSpeedDraft(formatSpeed(clamped));
  };

  const fadeIn = clip.fadeIn || 0;
  const fadeOut = clip.fadeOut || 0;
  const volume = clip.volume ?? 1;
  const preservePitch = clip.preservePitch !== 0;

  // Frame presets, expressed through the canvas transform (canvasX/Y/W/H)
  // so the preview and the FFmpeg export both honor them. Fit shrinks the
  // clip until it is fully visible (a vertical phone clip pillarboxes on a
  // horizontal project); Fill covers the frame and crops the overflow.
  const frameRes = parseResolution(project?.resolution);
  const fitBox =
    clip.type === "video" ? fitCanvasBox(clip, frameRes.width, frameRes.height) : null;
  const coverBox =
    clip.type === "video" ? coverCanvasBox(clip, frameRes.width, frameRes.height) : null;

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
              value={Math.min(4, speed)}
              onChange={(e) => updateClip(clipId, { speed: Number(e.target.value) })}
              className="flex-1 h-1 accent-cyan-500"
            />
            <input
              type="number"
              min={MIN_SPEED_INPUT}
              max={MAX_SPEED_INPUT}
              step={0.05}
              value={speedDraft}
              onChange={(e) => setSpeedDraft(e.target.value)}
              onBlur={(e) => commitSpeed(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { commitSpeed((e.target as HTMLInputElement).value); (e.target as HTMLInputElement).blur(); }
              }}
              title="Custom speed - type any value"
              className="w-11 text-right tabular-nums bg-zinc-800 text-zinc-200 rounded px-1 py-0.5 outline-none focus:ring-1 focus:ring-cyan-500"
            />
            <span className="text-zinc-400">x</span>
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

      {/* Speed ramp & pitch controls - only relevant when speed != 1 */}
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

      {/* Transform: flip / rotate / reverse. Fixes upside-down or mirrored
          phone imports; reverse plays the video backwards while its audio
          keeps playing forward on export. */}
      {clip.type === "video" && (
        <div className="mt-2 pt-2 border-t border-zinc-800">
          <span className="text-[10px] font-semibold text-zinc-300 block mb-1.5">Transform</span>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[10px]">
            <div className="flex items-center gap-1">
              <span className="text-zinc-500 mr-0.5">Flip</span>
              <button
                onClick={() => updateClip(clipId, { flipH: clip.flipH ? 0 : 1 })}
                title="Flip horizontally (un-mirror)"
                className={`text-[9px] px-1.5 py-0.5 rounded ${clip.flipH ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
              >
                Horizontal
              </button>
              <button
                onClick={() => updateClip(clipId, { flipV: clip.flipV ? 0 : 1 })}
                title="Flip vertically"
                className={`text-[9px] px-1.5 py-0.5 rounded ${clip.flipV ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
              >
                Vertical
              </button>
            </div>
            <div className="flex items-center gap-1">
              <span className="text-zinc-500 mr-0.5">Rotate</span>
              {[0, 90, 180, 270].map((deg) => (
                <button
                  key={deg}
                  onClick={() => updateClip(clipId, { rotation: deg })}
                  title={deg === 0 ? "No rotation" : `Rotate ${deg} degrees clockwise`}
                  className={`text-[9px] px-1.5 py-0.5 rounded ${(clip.rotation || 0) === deg ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
                >
                  {deg}&deg;
                </button>
              ))}
            </div>
            {fitBox && coverBox && (
              <div className="flex items-center gap-1">
                <span className="text-zinc-500 mr-0.5">Frame</span>
                <button
                  onClick={() => updateClip(clipId, fitBox)}
                  title="Shrink to fit: show the whole clip inside the frame, aspect preserved"
                  className={`text-[9px] px-1.5 py-0.5 rounded ${matchesCanvasBox(clip, fitBox) ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
                >
                  Fit
                </button>
                <button
                  onClick={() => updateClip(clipId, coverBox)}
                  title="Crop to fill: cover the whole frame, cropping the overflow"
                  className={`text-[9px] px-1.5 py-0.5 rounded ${matchesCanvasBox(clip, coverBox) ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"}`}
                >
                  Fill
                </button>
                <button
                  onClick={() =>
                    updateClip(clipId, { canvasX: 50, canvasY: 50, canvasWidth: 100, canvasHeight: 100 })
                  }
                  title="Reset position and size to the full frame"
                  className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                >
                  Reset
                </button>
              </div>
            )}
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={!!clip.reverse}
                onChange={(e) => updateClip(clipId, { reverse: e.target.checked ? 1 : 0 })}
                className="accent-amber-500"
              />
              <span className="text-zinc-400">Reverse video</span>
              {!!clip.reverse && (
                <span className="text-[9px] text-zinc-500">audio stays forward</span>
              )}
            </label>
          </div>
        </div>
      )}

      {/* Source resolution + downsample. Shrinks the source file itself so
          heavy 4K/phone footage can be pre-scaled to the working resolution
          (e.g. before VL model analysis). */}
      {clip.type === "video" && !!clip.width && !!clip.height && (
        <ClipResolutionRow clip={clip} />
      )}

      {/* GPU effects (chroma key, chromatic aberration, VHS, CRT). Rendered by
          WebGL in the preview and baked to an H.264 intermediate for export.
          Track-level settings apply unless the clip enables the effect itself. */}
      {clip.type === "video" && (
        <EffectsPanel
          values={clip}
          inheritedFrom={clipTrack}
          onChange={(patch) => updateClip(clipId, patch)}
          timing={{
            windows: clip.effectWindows ?? [],
            timeBase: "clip",
            defaultSpan: { start: 0, end: Math.max(0.5, Math.round(clipEffectiveDuration(clip) * 100) / 100) },
            onAdd: (effect, span) => addEffectWindow({ clipId }, { effect, startTime: span.start, endTime: span.end }),
            onUpdate: (id, patch) => updateEffectWindow(id, patch),
            onDelete: (id) => deleteEffectWindow(id),
          }}
        />
      )}

      {/* Hotspots - only for video clips. Manual user-placed annotations
          that drive derived zoom regions automatically. */}
      {clip.type === "video" && (
        <HotspotsSection clip={clip} />
      )}

      {/* Zoom cuts - only for video clips */}
      {clip.type === "video" && (
        <ZoomCutsSection clip={clip} currentTime={currentTime} />
      )}

      {/* If this clip's file came from an AI generator, surface the prompt
          and a Regenerate button. Hidden for user uploads. */}
      <ClipProvenancePanel clipId={clipId} />
    </div>
  );
}

/**
 * "Source WxH" row with downsample controls. The primary button appears when
 * the clip's source is larger than the project resolution (orientation-aware)
 * and shrinks it to fit in one click; the dialog offers standard presets and
 * custom targets. The re-encode replaces the source file in place.
 */
function ClipResolutionRow({ clip }: { clip: Clip }) {
  const project = useStore((s) => s.project);
  const downsampleClip = useStore((s) => s.downsampleClip);
  const busy = useStore((s) => s.downsamplingClipIds.includes(clip.id));
  const [showDialog, setShowDialog] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectRes = parseResolution(project?.resolution);
  const w = clip.width as number;
  const h = clip.height as number;
  const oversized = exceedsResolution({ width: w, height: h }, projectRes);

  const quickDownsample = async () => {
    setError(null);
    try {
      await downsampleClip(clip.id, projectRes.width, projectRes.height);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="mt-2 pt-2 border-t border-zinc-800">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px]">
        <span className="font-semibold text-zinc-300">Source</span>
        <span className="text-zinc-400 tabular-nums">{w}x{h}</span>
        {oversized && (
          <button
            onClick={quickDownsample}
            disabled={busy}
            title="Re-encode the source file to fit the project resolution (aspect preserved, cannot be undone)"
            className="text-[9px] px-1.5 py-0.5 rounded bg-orange-600 hover:bg-orange-500 text-white disabled:opacity-50"
          >
            {busy ? "Downsampling..." : `Downsample to ${projectRes.width}x${projectRes.height}`}
          </button>
        )}
        <button
          onClick={() => setShowDialog(true)}
          disabled={busy}
          title="Downsample to a standard or custom resolution"
          className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
        >
          {busy && !oversized ? "Downsampling..." : oversized ? "Other..." : "Downsample..."}
        </button>
      </div>
      {error && <div className="text-[9px] text-red-400 mt-1">{error}</div>}
      {showDialog && <DownsampleDialog clip={clip} onClose={() => setShowDialog(false)} />}
    </div>
  );
}

function ClipProvenancePanel({ clipId }: { clipId: string }) {
  const projectId = useStore((s) => s.project?.id);
  const [provenance, setProvenance] = useState<AssetProvenance | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setLoading(true);
    api
      .getAssetProvenance(projectId, { clipId })
      .then((res) => { if (!cancelled) setProvenance(res.provenance); })
      .catch(() => { if (!cancelled) setProvenance(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, clipId]);

  if (loading || !provenance) return null;
  return (
    <RegenerateAssetPopover
      provenance={provenance}
      onRegenerated={() => {
        if (!projectId) return;
        api.getAssetProvenance(projectId, { clipId })
          .then((r) => setProvenance(r.provenance))
          .catch(() => {});
      }}
    />
  );
}

const HOTSPOT_KINDS: { value: HotspotKind; label: string; color: string }[] = [
  { value: "click", label: "Click", color: "#10b981" },
  { value: "typing", label: "Typing", color: "#0ea5e9" },
  { value: "scroll", label: "Scroll", color: "#a855f7" },
  { value: "look", label: "Look", color: "#f59e0b" },
];

function HotspotsSection({ clip }: { clip: Clip }) {
  const hotspotPlaceMode = useStore((s) => s.hotspotPlaceMode);
  const setHotspotPlaceMode = useStore((s) => s.setHotspotPlaceMode);
  const selectedHotspotId = useStore((s) => s.selectedHotspotId);
  const setSelectedHotspotId = useStore((s) => s.setSelectedHotspotId);
  const updateHotspot = useStore((s) => s.updateHotspot);
  const deleteHotspot = useStore((s) => s.deleteHotspot);

  const hotspots = (clip.hotspots ?? []).slice().sort((a, b) => a.time - b.time);
  const derivedZoomCount = (clip.zooms ?? []).filter((z) => z.sourceHotspotIds != null).length;

  const placeActive = !!hotspotPlaceMode?.active;
  const placeKind: HotspotKind = hotspotPlaceMode?.kind ?? "click";

  const togglePlace = useCallback(() => {
    if (placeActive) setHotspotPlaceMode(null);
    else setHotspotPlaceMode({ active: true, kind: placeKind });
  }, [placeActive, placeKind, setHotspotPlaceMode]);

  const setKind = useCallback((kind: HotspotKind) => {
    // Changing the kind preserves the current placement state - it must not
    // force placement mode on when it was off.
    setHotspotPlaceMode({ active: placeActive, kind });
  }, [placeActive, setHotspotPlaceMode]);

  const selected = useMemo(
    () => hotspots.find((h) => h.id === selectedHotspotId) ?? null,
    [hotspots, selectedHotspotId],
  );

  return (
    <div className="mt-2 pt-2 border-t border-zinc-800">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold text-zinc-300">Hotspots</span>
        <button
          type="button"
          onClick={togglePlace}
          className={`text-[10px] px-2 py-0.5 rounded ${placeActive ? "bg-amber-600 text-white" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"}`}
          title={placeActive ? "Click on the preview to drop a hotspot" : "Enable to place hotspots by clicking the preview"}
        >
          {placeActive ? "Placing… (click to stop)" : "+ Place hotspots"}
        </button>
      </div>

      <div className="flex items-center gap-1.5 mb-1.5 text-[10px]">
        <span className="text-zinc-500">Kind:</span>
        {HOTSPOT_KINDS.map((k) => (
          <button
            key={k.value}
            type="button"
            onClick={() => setKind(k.value)}
            className={`px-1.5 py-0.5 rounded text-[10px] ${placeKind === k.value ? "text-white" : "text-zinc-300 bg-zinc-800 hover:bg-zinc-700"}`}
            style={placeKind === k.value ? { background: k.color } : undefined}
          >
            {k.label}
          </button>
        ))}
      </div>

      <div className="text-[10px] text-zinc-500 mb-1.5">
        {hotspots.length} hotspot{hotspots.length === 1 ? "" : "s"} → {derivedZoomCount} zoom region{derivedZoomCount === 1 ? "" : "s"}
        {hotspots.length > 0 && (
          <> · click a tick on the clip or a dot in the preview to edit</>
        )}
      </div>

      {selected && (
        <SelectedHotspotEditor
          hotspot={selected}
          onUpdate={(data) => updateHotspot(selected.id, data)}
          onDelete={async () => {
            await deleteHotspot(selected.id);
            setSelectedHotspotId(null);
          }}
        />
      )}
    </div>
  );
}

function SelectedHotspotEditor({
  hotspot,
  onUpdate,
  onDelete,
}: {
  hotspot: Hotspot;
  onUpdate: (data: Partial<Hotspot>) => void;
  onDelete: () => void;
}) {
  const num = (v: number | null | undefined, fallback: number) =>
    typeof v === "number" ? v : fallback;
  const onNumber = (key: keyof Hotspot) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = Number(e.target.value);
      if (!Number.isFinite(n)) return;
      onUpdate({ [key]: n } as Partial<Hotspot>);
    };

  return (
    <div className="rounded bg-zinc-950 border border-zinc-800 p-1.5 mt-1">
      <div className="flex items-center justify-between text-[10px] text-zinc-300 mb-1">
        <span>Selected: <span className="font-semibold">{hotspot.kind}</span> @ {hotspot.time.toFixed(2)}s</span>
        <button
          type="button"
          onClick={onDelete}
          className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-red-700 text-zinc-200"
        >
          Delete
        </button>
      </div>

      <div className="grid grid-cols-[repeat(6,_minmax(0,1fr))] gap-1 text-[10px]">
        <div>
          <label className="text-zinc-500 block">Kind</label>
          <select
            value={hotspot.kind}
            onChange={(e) => onUpdate({ kind: e.target.value as HotspotKind })}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          >
            {HOTSPOT_KINDS.map((k) => (
              <option key={k.value} value={k.value}>{k.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="text-zinc-500 block">Time</label>
          <input
            type="number" step={0.1} min={0}
            value={hotspot.time.toFixed(2)}
            onChange={onNumber("time")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
        <div>
          <label className="text-zinc-500 block">Scale</label>
          <input
            type="number" step={0.1} min={1} max={6}
            value={num(hotspot.scale, 2.3).toFixed(1)}
            onChange={onNumber("scale")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
        <div>
          <label className="text-zinc-500 block">Hold</label>
          <input
            type="number" step={0.1} min={0.5}
            value={num(hotspot.holdAfter, 1.5).toFixed(1)}
            onChange={onNumber("holdAfter")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
        <div>
          <label className="text-zinc-500 block">In</label>
          <input
            type="number" step={0.05} min={0}
            value={num(hotspot.transitionIn, 0.3).toFixed(2)}
            onChange={onNumber("transitionIn")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
        <div>
          <label className="text-zinc-500 block">Out</label>
          <input
            type="number" step={0.05} min={0}
            value={num(hotspot.transitionOut, 0.55).toFixed(2)}
            onChange={onNumber("transitionOut")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-1 text-[10px] mt-1">
        <div>
          <label className="text-zinc-500 block">Target X%</label>
          <input
            type="number" step={1} min={0} max={100}
            value={num(hotspot.targetX, 50).toFixed(0)}
            onChange={onNumber("targetX")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
        <div>
          <label className="text-zinc-500 block">Target Y%</label>
          <input
            type="number" step={1} min={0} max={100}
            value={num(hotspot.targetY, 50).toFixed(0)}
            onChange={onNumber("targetY")}
            className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200"
          />
        </div>
      </div>
    </div>
  );
}

function HotspotTicks({
  hotspots,
  effectiveDur,
}: {
  hotspots: Hotspot[];
  effectiveDur: number;
}) {
  const selectedHotspotId = useStore((s) => s.selectedHotspotId);
  const setSelectedHotspotId = useStore((s) => s.setSelectedHotspotId);
  if (effectiveDur <= 0) return null;
  return (
    <div className="absolute left-0 right-0 bottom-0 h-1.5 pointer-events-none z-[7]">
      {hotspots.map((h) => {
        if (h.enabled === 0) return null;
        const leftPct = Math.max(0, Math.min(100, (h.time / effectiveDur) * 100));
        const isSel = h.id === selectedHotspotId;
        const color = HOTSPOT_KINDS.find((k) => k.value === h.kind)?.color ?? "#10b981";
        return (
          <button
            key={h.id}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setSelectedHotspotId(h.id);
            }}
            title={`${h.kind} hotspot @ ${h.time.toFixed(2)}s`}
            className="absolute bottom-0"
            style={{
              left: `${leftPct}%`,
              width: isSel ? 4 : 2,
              marginLeft: isSel ? -2 : -1,
              height: isSel ? 8 : 6,
              background: color,
              border: "none",
              padding: 0,
              cursor: "pointer",
              pointerEvents: "auto",
              boxShadow: isSel ? `0 0 0 1px white` : undefined,
            }}
          />
        );
      })}
    </div>
  );
}

function ZoomCutsSection({ clip, currentTime }: { clip: Clip; currentTime: number }) {
  const addClipZoom = useStore((s) => s.addClipZoom);
  const updateClipZoom = useStore((s) => s.updateClipZoom);
  const deleteClipZoom = useStore((s) => s.deleteClipZoom);
  const suggestClipZooms = useStore((s) => s.suggestClipZooms);
  const pendingZoomTargetId = useStore((s) => s.pendingZoomTargetId);
  const setPendingZoomTargetId = useStore((s) => s.setPendingZoomTargetId);

  const zoomTrackPickClipId = useStore((s) => s.zoomTrackPickClipId);
  const setZoomTrackPickClipId = useStore((s) => s.setZoomTrackPickClipId);
  const zoomTrackingClipId = useStore((s) => s.zoomTrackingClipId);
  const zoomTrackNotice = useStore((s) => s.zoomTrackNotice);
  const isPickingTrack = zoomTrackPickClipId === clip.id;
  const isTracking = zoomTrackingClipId === clip.id;
  const trackNotice = zoomTrackNotice?.clipId === clip.id ? zoomTrackNotice : null;

  const [suggesting, setSuggesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const zooms = (clip.zooms ?? []).slice().sort((a, b) => a.startTime - b.startTime);

  const clipOffset = clip.offset || 0;
  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  const speed = clip.speed || 1;
  // Approximate effective duration (no ramp adjustment for UI guess)
  const effDur = (trimEnd - trimStart) / speed;

  const addAtCurrent = useCallback(async () => {
    setError(null);
    const localT = Math.max(0, Math.min(effDur, currentTime - clipOffset));
    // Best-practice region: 0.5s pre-roll, ~1.5s hold-after the playhead so
    // a click+UI-response is covered. Asymmetric 0.3 in / 0.5 out.
    const preRoll = 0.5;
    const holdAfter = 1.5;
    let start = localT - preRoll;
    let end = localT + holdAfter;
    if (start < 0) { end += -start; start = 0; }
    if (end > effDur) { start = Math.max(0, start - (end - effDur)); end = effDur; }
    const created = await addClipZoom(clip.id, {
      startTime: start,
      endTime: end,
      transitionIn: 0.3,
      transitionOut: 0.5,
      targetX: 50,
      targetY: 50,
      scale: 2.0,
      easing: "easeInOut",
    });
    if (!created) setError("Could not add zoom (check console for overlap or duration error).");
  }, [clip.id, currentTime, clipOffset, effDur, addClipZoom]);

  const runSuggest = useCallback(async () => {
    setError(null);
    setSuggesting(true);
    try {
      const suggestions = await suggestClipZooms(clip.id);
      if (!suggestions) {
        setError("Suggestion failed - see console.");
        return;
      }
      // Insert each suggestion sequentially, ignoring overlap errors
      for (const s of suggestions) {
        await addClipZoom(clip.id, {
          startTime: s.startTime,
          endTime: s.endTime,
          transitionIn: s.transitionIn ?? 0.4,
          transitionOut: s.transitionOut ?? 0.4,
          targetX: s.targetX ?? 50,
          targetY: s.targetY ?? 50,
          scale: s.scale ?? 2,
          easing: s.easing ?? "easeInOut",
        });
      }
      if (suggestions.length === 0) setError("No interesting zoom moments found.");
    } finally {
      setSuggesting(false);
    }
  }, [clip.id, suggestClipZooms, addClipZoom]);

  return (
    <div className="mt-2 pt-2 border-t border-zinc-800">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold text-zinc-300">Zoom Cuts</span>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={addAtCurrent}
            className="text-[10px] px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
          >
            + At Playhead
          </button>
          <button
            type="button"
            onClick={() => setZoomTrackPickClipId(isPickingTrack ? null : clip.id)}
            disabled={isTracking}
            title="Follow a moving object: park the playhead where the object is visible, click this, then click the object in the preview"
            className={`text-[10px] px-2 py-0.5 rounded disabled:opacity-50 ${isPickingTrack ? "bg-amber-600 text-white" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"}`}
          >
            {isTracking ? "Tracking…" : isPickingTrack ? "Cancel" : "Track Object"}
          </button>
          <button
            type="button"
            onClick={runSuggest}
            disabled={suggesting}
            className="text-[10px] px-2 py-0.5 rounded bg-purple-700 hover:bg-purple-600 disabled:opacity-50 text-zinc-50"
          >
            {suggesting ? "Suggesting…" : "Suggest"}
          </button>
        </div>
      </div>
      {error && (
        <div className="text-[10px] text-amber-400 mb-1">{error}</div>
      )}
      {isPickingTrack && (
        <div className="text-[10px] text-amber-300 mb-1">
          Click the object in the preview. Tracking starts at the playhead and runs until the object leaves the frame.
        </div>
      )}
      {isTracking && (
        <div className="text-[10px] text-zinc-400 mb-1">
          Tracking the object. This can take a minute or more, and the first run downloads the tracking model.
        </div>
      )}
      {trackNotice && !isTracking && (
        <div className={`text-[10px] mb-1 ${trackNotice.kind === "error" ? "text-amber-400" : "text-emerald-400"}`}>
          {trackNotice.text}
        </div>
      )}
      {zooms.length === 0 ? (
        <div className="text-[10px] text-zinc-500 italic">
          No zoom cuts. Click "+ At Playhead" or "Suggest" (AI vision) to add.
        </div>
      ) : (
        <div className="space-y-1">
          {zooms.map((z) => z.sourceHotspotIds != null
            ? <DerivedZoomRow key={z.id} zoom={z} />
            : (
              <ZoomRegionRow
                key={z.id}
                zoom={z}
                isPickingTarget={pendingZoomTargetId === z.id}
                onPickTarget={() => setPendingZoomTargetId(pendingZoomTargetId === z.id ? null : z.id)}
                onUpdate={(data) => updateClipZoom(z.id, data)}
                onDelete={async () => {
                  await deleteClipZoom(z.id);
                  // The server drops the upscaled clip with its zoom.
                  if (z.upscaledClipId) await useStore.getState().loadTracks();
                }}
              />
            )
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Read-only summary row for hotspot-derived zooms. Shows the times/scale/target
 * but doesn't let the user edit them directly - those edits would be wiped on
 * the next regenerate. An "Edit hotspot" button selects the source hotspot so
 * the user lands in the SelectedHotspotEditor where their changes actually stick.
 */
function DerivedZoomRow({ zoom }: { zoom: ClipZoom }) {
  const setSelectedHotspotId = useStore((s) => s.setSelectedHotspotId);
  const sourceIds: string[] = zoom.sourceHotspotIds
    ? (() => { try { return JSON.parse(zoom.sourceHotspotIds!); } catch { return []; } })()
    : [];
  const firstId = sourceIds[0];
  const merged = sourceIds.length > 1;

  const goToHotspot = useCallback(() => {
    if (!firstId) return;
    setSelectedHotspotId(firstId);
  }, [firstId, setSelectedHotspotId]);

  return (
    <div className="rounded bg-zinc-950/60 border border-purple-900/40 px-1.5 py-1 text-[10px]">
      <div className="flex items-center justify-between mb-0.5">
        <span className="text-purple-300/80">
          📌 from hotspot{merged ? `s (×${sourceIds.length})` : ""}
        </span>
        <button
          type="button"
          onClick={goToHotspot}
          disabled={!firstId}
          className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-50"
          title={merged
            ? "Open the first contributing hotspot. Edit it (or each contributor) to change the merged zoom."
            : "Open this hotspot in the editor - change Hold to extend the zoom"}
        >
          Edit hotspot
        </button>
      </div>
      <div className="grid grid-cols-[repeat(5,_minmax(0,1fr))] gap-1 text-zinc-500">
        <div>Start <span className="text-zinc-300">{zoom.startTime.toFixed(2)}s</span></div>
        <div>End <span className="text-zinc-300">{zoom.endTime.toFixed(2)}s</span></div>
        <div>Scale <span className="text-zinc-300">{(zoom.scale ?? 2).toFixed(1)}x</span></div>
        <div>X <span className="text-zinc-300">{(zoom.targetX ?? 50).toFixed(0)}%</span></div>
        <div>Y <span className="text-zinc-300">{(zoom.targetY ?? 50).toFixed(0)}%</span></div>
      </div>
    </div>
  );
}

function ZoomRegionRow({
  zoom,
  isPickingTarget,
  onPickTarget,
  onUpdate,
  onDelete,
}: {
  zoom: ClipZoom;
  isPickingTarget: boolean;
  onPickTarget: () => void;
  onUpdate: (data: Partial<ClipZoom>) => void;
  onDelete: () => void;
}) {
  const num = (v: number | null | undefined, fallback: number) =>
    typeof v === "number" ? v : fallback;
  const onNumber = (key: keyof ClipZoom, parser: (n: number) => number = (n) => n) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const n = Number(e.target.value);
      if (!Number.isFinite(n)) return;
      onUpdate({ [key]: parser(n) } as Partial<ClipZoom>);
    };
  const isTracked = !!zoom.trackPath;
  const upscalingId = useStore((s) => s.zoomUpscalingId);
  const upscaleClipZoom = useStore((s) => s.upscaleClipZoom);
  const removeClipZoomUpscale = useStore((s) => s.removeClipZoomUpscale);
  const isUpscaling = upscalingId === zoom.id;
  const isUpscaled = !!zoom.upscaledClipId;

  return (
    <div className="grid grid-cols-[repeat(7,_minmax(0,1fr))_auto] gap-1 items-center text-[10px]">
      <div>
        <label className="text-zinc-500 block">Start</label>
        <input type="number" step={0.1} min={0}
          value={zoom.startTime.toFixed(2)}
          onChange={onNumber("startTime")}
          className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
      </div>
      <div>
        <label className="text-zinc-500 block">End</label>
        <input type="number" step={0.1} min={0}
          value={zoom.endTime.toFixed(2)}
          onChange={onNumber("endTime")}
          className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
      </div>
      <div>
        <label className="text-zinc-500 block">Scale</label>
        <input type="number" step={0.1} min={1} max={10}
          value={num(zoom.scale, 2).toFixed(1)}
          onChange={onNumber("scale")}
          className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
      </div>
      <div>
        <label className="text-zinc-500 block">In</label>
        <input type="number" step={0.05} min={0}
          value={num(zoom.transitionIn, 0.4).toFixed(2)}
          onChange={onNumber("transitionIn")}
          className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
      </div>
      <div>
        <label className="text-zinc-500 block">Out</label>
        <input type="number" step={0.05} min={0}
          value={num(zoom.transitionOut, 0.4).toFixed(2)}
          onChange={onNumber("transitionOut")}
          className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
      </div>
      {isTracked ? (
        <>
          <div>
            <label className="text-zinc-500 block" title="Keep the object at this % of the frame. 0 = hold Scale; otherwise Scale is the maximum zoom.">Fill%</label>
            <input type="number" step={5} min={0} max={100}
              value={num(zoom.trackFill, 0).toFixed(0)}
              onChange={onNumber("trackFill")}
              className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
          </div>
          <div>
            <label className="text-zinc-500 block" title="Camera smoothing in seconds. Higher is steadier but slower to follow.">Smooth</label>
            <input type="number" step={0.05} min={0} max={2}
              value={num(zoom.trackSmoothing, 0.1).toFixed(2)}
              onChange={onNumber("trackSmoothing")}
              className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
          </div>
        </>
      ) : (
        <>
          <div>
            <label className="text-zinc-500 block">X%</label>
            <input type="number" step={1} min={0} max={100}
              value={num(zoom.targetX, 50).toFixed(0)}
              onChange={onNumber("targetX")}
              className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
          </div>
          <div>
            <label className="text-zinc-500 block">Y%</label>
            <input type="number" step={1} min={0} max={100}
              value={num(zoom.targetY, 50).toFixed(0)}
              onChange={onNumber("targetY")}
              className="w-full bg-zinc-800 rounded px-1 py-0.5 text-zinc-200" />
          </div>
        </>
      )}
      <div className="flex flex-col gap-0.5 pt-3">
        {isTracked ? (
          <span
            className="text-[9px] px-1.5 py-0.5 rounded bg-emerald-900/60 text-emerald-300 text-center"
            title="This zoom follows a tracked object"
          >
            Tracked
          </span>
        ) : (
          <button
            type="button"
            onClick={onPickTarget}
            className={`text-[9px] px-1.5 py-0.5 rounded ${isPickingTarget ? "bg-amber-600 text-white" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"}`}
            title={isPickingTarget ? "Click in preview to set target" : "Set target via preview click"}
          >
            {isPickingTarget ? "Click ↑" : "Target"}
          </button>
        )}
        <button
          type="button"
          disabled={!!upscalingId}
          onClick={() => (isUpscaled ? removeClipZoomUpscale(zoom.id) : upscaleClipZoom(zoom.clipId, zoom.id))}
          className={`text-[9px] px-1.5 py-0.5 rounded disabled:opacity-60 ${
            isUpscaled ? "bg-teal-900/70 hover:bg-red-700 text-teal-200" : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
          }`}
          title={
            isUpscaled
              ? "An AI-upscaled copy covers this zoom. Click to remove it. Redo the upscale after changing the zoom."
              : "Sharpen this zoom with AI upscaling through ComfyUI (SeedVR2). Takes a minute or more."
          }
        >
          {isUpscaling ? "Upscaling..." : isUpscaled ? "Upscaled" : "Upscale"}
        </button>
        <button
          type="button"
          onClick={onDelete}
          className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-800 hover:bg-red-700 text-zinc-200"
        >
          Del
        </button>
      </div>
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
  onContextMenu,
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
  onSelect: (additive: boolean) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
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
  const [hover, setHover] = useState<{ x: number; y: number; srcT: number } | null>(null);

  const handleHoverMove = useCallback((e: React.MouseEvent) => {
    if (isDraggingRef.current) { setHover(null); return; }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const localX = e.clientX - rect.left + 6; // +6 for drag-area's left-1.5 offset vs clip root
    const rawSrc = ts + (localX / pxPerSec) * clipSpeed;
    const srcT = Math.max(ts, Math.min(te, rawSrc));
    setHover({ x: e.clientX, y: rect.top, srcT });
  }, [ts, te, pxPerSec, clipSpeed]);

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
      onClick={(e) => { e.stopPropagation(); onSelect(e.shiftKey); }}
      onContextMenu={onContextMenu}
    >
      {/* Filmstrip (video only) */}
      {isClipVideo && clip.thumbnailsPath && totalDuration > 0 && (
        <div className="absolute inset-0 overflow-hidden rounded pointer-events-none z-0">
          {Array.from({ length: THUMB_COUNT }).map((_, i) => {
            const srcT = ((i + 0.5) / THUMB_COUNT) * totalDuration;
            if (srcT < ts || srcT >= te) return null;
            const leftPx = ((srcT - ts) / clipSpeed) * pxPerSec;
            const cellPx = (totalDuration / THUMB_COUNT / clipSpeed) * pxPerSec;
            return (
              <img
                key={i}
                src={thumbUrl(clip.id, i)}
                loading="lazy"
                draggable={false}
                className="absolute top-0 bottom-0 object-cover opacity-80"
                style={{ left: leftPx - cellPx / 2, width: cellPx, height: "100%" }}
              />
            );
          })}
          <div className="absolute inset-0 bg-black/25" />
        </div>
      )}

      {/* Left trim handle */}
      <div
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-l"
        onMouseDown={(e) => handleEdgeDrag("left", e)}
      />

      {/* Center drag area (move) */}
      <div
        className="absolute left-1.5 right-1.5 top-0 bottom-0 cursor-grab active:cursor-grabbing z-[5]"
        onMouseDown={handleMoveDrag}
        onMouseMove={handleHoverMove}
        onMouseLeave={() => setHover(null)}
      />

      {/* Right trim handle */}
      <div
        className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-r"
        onMouseDown={(e) => handleEdgeDrag("right", e)}
      />

      {/* Label */}
      {effectiveDur * pxPerSec > 40 && (
        <div className="absolute inset-x-2 inset-y-0 flex items-center overflow-hidden pointer-events-none z-[6]">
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

      {/* Hotspot ticks (video clips only) */}
      {isClipVideo && clip.hotspots && clip.hotspots.length > 0 && (
        <HotspotTicks hotspots={clip.hotspots} effectiveDur={effectiveDur} />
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

      {/* Hover preview popup (video only) */}
      {hover && isClipVideo && clip.thumbnailsPath && totalDuration > 0 && (
        <div
          className="fixed z-50 pointer-events-none bg-zinc-800 border border-zinc-700 rounded shadow-lg overflow-hidden"
          style={{
            left: Math.max(8, hover.x - 80),
            top: hover.y - 110,
            width: 160,
          }}
        >
          <img
            src={thumbUrl(
              clip.id,
              Math.min(THUMB_COUNT - 1, Math.max(0, Math.floor((hover.srcT / totalDuration) * THUMB_COUNT)))
            )}
            draggable={false}
            className="w-full h-[90px] object-cover bg-black"
          />
          <div className="px-2 py-1 text-[10px] text-zinc-200 font-mono text-center">
            {formatTime(hover.srcT)}
          </div>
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
  const [hover, setHover] = useState<{ x: number; y: number; localT: number } | null>(null);
  const canThumb = !!overlay.component && duration > 0;

  const handleHoverMove = useCallback((e: React.MouseEvent) => {
    if (overlayDraggingRef.current) { setHover(null); return; }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const localX = e.clientX - rect.left + 6; // +6 for drag-area's left-1.5 offset
    const rawLocalT = (localX / pxPerSec);
    const localT = Math.max(0, Math.min(duration, rawLocalT));
    setHover({ x: e.clientX, y: rect.top, localT });
  }, [pxPerSec, duration]);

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
      {/* Filmstrip */}
      {canThumb && (
        <div className="absolute inset-0 overflow-hidden rounded pointer-events-none z-0">
          {Array.from({ length: OVERLAY_THUMB_COUNT }).map((_, i) => {
            const localT = ((i + 0.5) / OVERLAY_THUMB_COUNT) * duration;
            const leftPx = localT * pxPerSec;
            const cellPx = (duration / OVERLAY_THUMB_COUNT) * pxPerSec;
            return (
              <img
                key={i}
                src={overlayThumbUrl(overlay.id, i, overlay.updatedAt)}
                loading="lazy"
                draggable={false}
                className="absolute top-0 bottom-0 object-cover opacity-80"
                style={{ left: leftPx - cellPx / 2, width: cellPx, height: "100%" }}
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = "none"; }}
              />
            );
          })}
          <div className="absolute inset-0 bg-black/25" />
        </div>
      )}

      {/* Left drag handle */}
      <div
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-l"
        onMouseDown={(e) => handleEdgeDrag("left", e)}
      />

      {/* Center drag area (move) */}
      <div
        className="absolute left-1.5 right-1.5 top-0 bottom-0 cursor-grab active:cursor-grabbing z-[5]"
        onMouseDown={handleMoveDrag}
        onMouseMove={handleHoverMove}
        onMouseLeave={() => setHover(null)}
      />

      {/* Right drag handle */}
      <div
        className="absolute right-0 top-0 bottom-0 w-1.5 cursor-col-resize z-10 hover:bg-white/20 rounded-r"
        onMouseDown={(e) => handleEdgeDrag("right", e)}
      />

      {/* Label */}
      {duration * pxPerSec > 30 && (
        <div className="absolute inset-x-2 inset-y-0 flex items-center overflow-hidden pointer-events-none z-[6]">
          <span className="text-[10px] text-zinc-200 truncate">
            {overlay.type === "text" ? (props.text as string || overlay.name) : overlay.name || overlay.type}
          </span>
        </div>
      )}

      {/* Hover preview popup */}
      {hover && canThumb && (
        <div
          className="fixed z-50 pointer-events-none bg-zinc-800 border border-zinc-700 rounded shadow-lg overflow-hidden"
          style={{
            left: Math.max(8, hover.x - 80),
            top: hover.y - 110,
            width: 160,
          }}
        >
          <img
            src={overlayThumbUrl(
              overlay.id,
              Math.min(OVERLAY_THUMB_COUNT - 1, Math.max(0, Math.floor((hover.localT / duration) * OVERLAY_THUMB_COUNT))),
              overlay.updatedAt,
            )}
            draggable={false}
            className="w-full h-[90px] object-cover bg-black"
          />
          <div className="px-2 py-1 text-[10px] text-zinc-200 font-mono text-center">
            {formatTime(overlay.startTime + hover.localT)}
          </div>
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

/** Clip-output length in seconds (trim and constant speed applied). */
function clipEffectiveDuration(clip: Clip): number {
  const rawDur = (clip.trimEnd || clip.duration || 0) - (clip.trimStart || 0);
  return rawDur / (clip.speed || 1);
}

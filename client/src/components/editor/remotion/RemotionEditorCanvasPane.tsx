import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../../../store";
import { InfographicLayer } from "../InfographicLayer";
import { PreviewErrorBoundary } from "./PreviewErrorBoundary";
import { CanvasSelection } from "./CanvasSelection";
import type { Overlay } from "../../../types";

const HANDLE = "w-2 h-2 bg-blue-500 border border-white rounded-sm absolute z-20";

export function RemotionEditorCanvasPane() {
  const project = useStore((s) => s.project);
  const tracks = useStore((s) => s.tracks);
  const editingComponentHash = useStore((s) => s.editingComponentHash);
  const editingScope = useStore((s) => s.editingScope);
  const editingOverlayId = useStore((s) => s.editingOverlayId);
  const editingStyleguideAnimationDuration = useStore(
    (s) => s.editingStyleguideAnimationDuration,
  );
  const updateOverlay = useStore((s) => s.updateOverlay);
  const scrub = useStore((s) => s.remotionEditorScrub);
  const setScrub = useStore((s) => s.setRemotionEditorScrub);
  const isPlaying = useStore((s) => s.remotionEditorIsPlayingPreview);
  const setIsPlaying = useStore((s) => s.setRemotionEditorIsPlayingPreview);
  const seekVersion = useStore((s) => s.remotionEditorSeekVersion);
  const previewVersion = useStore((s) => s.remotionEditorPreviewVersion);
  const reloadPreview = useStore((s) => s.reloadRemotionEditorPreview);
  const setSelectedElement = useStore((s) => s.setRemotionEditorSelectedElement);

  // In overlay scope we use the real overlay row so handle drags persist back
  // to the timeline. In styleguide-animation scope there's no overlay — we
  // synthesize a full-frame anchor whose only job is to feed InfographicLayer
  // a component id + duration; nothing here writes to a DB row.
  const overlay = useMemo<Overlay | null>(() => {
    if (editingScope === "styleguide-animation" && editingComponentHash) {
      const dur = Math.max(0.1, editingStyleguideAnimationDuration ?? 3);
      return makeSyntheticOverlay(editingComponentHash, dur);
    }
    if (!editingOverlayId) return null;
    for (const t of tracks) {
      const o = (t.overlays ?? []).find((ov) => ov.id === editingOverlayId);
      if (o) return o;
    }
    return null;
  }, [
    editingScope,
    editingComponentHash,
    editingStyleguideAnimationDuration,
    tracks,
    editingOverlayId,
  ]);

  const allowOverlayHandles = editingScope === "overlay";

  const [outputWidth, outputHeight] = useMemo(() => {
    const res = project?.resolution || "1920x1080";
    const [w, h] = res.split("x").map(Number);
    return [w || 1920, h || 1080];
  }, [project?.resolution]);
  const fps = useMemo(() => project?.frameRate || 30, [project?.frameRate]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      setContainerSize({ width, height });
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // Letterbox a 16:9 (or project-aspect) frame inside the container.
  const aspect = outputWidth / outputHeight;
  const PADDING = 24;
  const availW = Math.max(0, containerSize.width - PADDING * 2);
  const availH = Math.max(0, containerSize.height - PADDING * 2 - 56); // reserve scrubber row
  let frameW = availW;
  let frameH = availW / aspect;
  if (frameH > availH) {
    frameH = availH;
    frameW = availH * aspect;
  }

  const overlayDuration = overlay
    ? Math.max(0.1, overlay.endTime - overlay.startTime)
    : 0;

  const overlayBoxStyle = overlay
    ? {
        left: `${overlay.x - overlay.width / 2}%`,
        top: `${overlay.y - overlay.height / 2}%`,
        width: `${overlay.width}%`,
        height: `${overlay.height}%`,
        position: "absolute" as const,
      }
    : null;

  const handleDragStart = useCallback(
    (e: React.MouseEvent) => {
      if (!overlay || frameW === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const startOX = overlay.x;
      const startOY = overlay.y;
      const onMove = (ev: MouseEvent) => {
        const dx = ((ev.clientX - startX) / frameW) * 100;
        const dy = ((ev.clientY - startY) / frameH) * 100;
        updateOverlay(overlay.id, {
          x: Math.max(0, Math.min(100, startOX + dx)),
          y: Math.max(0, Math.min(100, startOY + dy)),
        });
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [overlay, frameW, frameH, updateOverlay],
  );

  const handleResizeStart = useCallback(
    (edge: string, e: React.MouseEvent) => {
      if (!overlay || frameW === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const start = {
        x: overlay.x,
        y: overlay.y,
        w: overlay.width,
        h: overlay.height,
      };
      const onMove = (ev: MouseEvent) => {
        const dx = ((ev.clientX - startX) / frameW) * 100;
        const dy = ((ev.clientY - startY) / frameH) * 100;
        let { x, y, w, h } = start;
        if (edge.includes("e")) w = Math.max(2, start.w + dx);
        if (edge.includes("w")) {
          w = Math.max(2, start.w - dx);
          x = start.x + dx / 2;
        }
        if (edge.includes("s")) h = Math.max(2, start.h + dy);
        if (edge.includes("n")) {
          h = Math.max(2, start.h - dy);
          y = start.y + dy / 2;
        }
        updateOverlay(overlay.id, { x, y, width: w, height: h });
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [overlay, frameW, frameH, updateOverlay],
  );

  if (!overlay || !overlay.component?.startsWith("custom.")) {
    return (
      <div className="h-full flex items-center justify-center bg-zinc-950 text-zinc-500 text-xs">
        No custom overlay selected.
      </div>
    );
  }

  return (
    <div ref={containerRef} className="h-full flex flex-col bg-zinc-950 relative">
      <div className="text-[11px] bg-zinc-900/60 border-b border-zinc-800 px-3 py-1 shrink-0 flex items-center justify-between gap-3">
        <span className="text-zinc-500">
          Live preview compiled fresh on every save. Click Reload if it looks stale.
        </span>
        <button
          onClick={reloadPreview}
          className="px-2 py-0.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
          title="Re-fetch the freshly-compiled module and remount the player."
        >
          Reload preview
        </button>
      </div>

      <div className="flex-1 min-h-0 flex items-center justify-center p-6 relative">
        <div
          className="relative bg-black"
          style={{ width: frameW, height: frameH }}
          onMouseDown={() => setSelectedElement(null)}
        >
          {overlayBoxStyle && (
            <div style={overlayBoxStyle} className="pointer-events-none">
              {/* Player itself can't receive pointer events (pointerEvents: none in InfographicLayer),
                  so element selection is handled by CanvasSelection layered above.
                  Keying on previewVersion forces a full remount on Reload — picks up
                  HMR-fresh registry in dev and re-fetches the smoke poster in packaged mode. */}
              <PreviewErrorBoundary key={previewVersion}>
                <InfographicLayer
                  overlay={overlay}
                  currentTime={overlay.startTime + scrub}
                  isPlaying={isPlaying}
                  seekVersion={seekVersion}
                  outputWidth={outputWidth}
                  outputHeight={outputHeight}
                  fps={fps}
                  cacheBust={previewVersion}
                  // Always use the dynamic-compile path in the editor —
                  // the bundled component reference goes stale the moment
                  // the LLM patches the source. The dynamic module is
                  // recompiled fresh from disk on every reload.
                  forceDynamic
                />
              </PreviewErrorBoundary>
            </div>
          )}
          {overlayBoxStyle && allowOverlayHandles && (
            <div
              className="absolute outline outline-2 outline-blue-500/70 pointer-events-auto cursor-move"
              style={overlayBoxStyle}
              onMouseDown={handleDragStart}
            >
              <div className={HANDLE} style={{ top: -4, left: -4, cursor: "nw-resize" }}
                onMouseDown={(e) => handleResizeStart("nw", e)} />
              <div className={HANDLE} style={{ top: -4, right: -4, cursor: "ne-resize" }}
                onMouseDown={(e) => handleResizeStart("ne", e)} />
              <div className={HANDLE} style={{ bottom: -4, left: -4, cursor: "sw-resize" }}
                onMouseDown={(e) => handleResizeStart("sw", e)} />
              <div className={HANDLE} style={{ bottom: -4, right: -4, cursor: "se-resize" }}
                onMouseDown={(e) => handleResizeStart("se", e)} />
              <div className="absolute h-1 cursor-n-resize z-20"
                style={{ top: -2, left: 8, right: 8 }}
                onMouseDown={(e) => handleResizeStart("n", e)} />
              <div className="absolute h-1 cursor-s-resize z-20"
                style={{ bottom: -2, left: 8, right: 8 }}
                onMouseDown={(e) => handleResizeStart("s", e)} />
              <div className="absolute w-1 cursor-w-resize z-20"
                style={{ left: -2, top: 8, bottom: 8 }}
                onMouseDown={(e) => handleResizeStart("w", e)} />
              <div className="absolute w-1 cursor-e-resize z-20"
                style={{ right: -2, top: 8, bottom: 8 }}
                onMouseDown={(e) => handleResizeStart("e", e)} />
            </div>
          )}
          <CanvasSelection
            overlay={overlay}
            frameStyle={overlayBoxStyle}
          />
        </div>
      </div>

      <Scrubber
        scrub={scrub}
        duration={overlayDuration}
        isPlaying={isPlaying}
        onScrubChange={setScrub}
        onPlayPauseToggle={() => setIsPlaying(!isPlaying)}
      />
    </div>
  );
}

/**
 * Build a placeholder Overlay covering the full frame for styleguide-animation
 * scope, where there's no DB row to anchor to. Only the fields that
 * InfographicLayer actually reads are populated.
 */
function makeSyntheticOverlay(hash: string, durationSeconds: number): Overlay {
  return {
    id: `__sg_anim_preview_${hash}`,
    trackId: "__editor_preview__",
    type: "shape",
    component: `custom.${hash}`,
    schemaVersion: null,
    name: "Styleguide Animation Preview",
    startTime: 0,
    endTime: durationSeconds,
    x: 50,
    y: 50,
    width: 100,
    height: 100,
    rotation: 0,
    opacity: 1,
    anchorX: 0.5,
    anchorY: 0.5,
    properties: {},
    enterAnimation: "none",
    exitAnimation: "none",
    enterDuration: 0,
    exitDuration: 0,
    keyframes: [],
    order: 0,
    createdAt: "",
    updatedAt: "",
  };
}

function Scrubber({
  scrub,
  duration,
  isPlaying,
  onScrubChange,
  onPlayPauseToggle,
}: {
  scrub: number;
  duration: number;
  isPlaying: boolean;
  onScrubChange: (t: number) => void;
  onPlayPauseToggle: () => void;
}) {
  return (
    <div className="h-12 px-4 flex items-center gap-3 border-t border-zinc-800 bg-zinc-900 shrink-0">
      <button
        onClick={onPlayPauseToggle}
        className="text-xs px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-100 w-16"
      >
        {isPlaying ? "Pause" : "Play"}
      </button>
      <input
        type="range"
        min={0}
        max={duration}
        step={duration / 240}
        value={Math.min(scrub, duration)}
        onChange={(e) => onScrubChange(Number(e.target.value))}
        className="flex-1"
      />
      <span className="text-[11px] text-zinc-500 w-20 text-right tabular-nums">
        {scrub.toFixed(2)}s / {duration.toFixed(2)}s
      </span>
    </div>
  );
}

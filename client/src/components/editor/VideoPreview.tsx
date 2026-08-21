import { useRef, useEffect, useMemo, useCallback, useState } from "react";
import { useStore } from "../../store";
import { api } from "../../api/client";
import type { Clip, Track, Overlay, ClipZoom, Hotspot, HotspotKind } from "../../types";
import { getActiveOverlays, computeOverlayBoxStyle } from "../../lib/overlayRenderer";
import { createChromaKeyProcessor } from "../../lib/chromaKey";
import { InfographicLayer } from "./InfographicLayer";
import { CanvasItemMenu, type CanvasItemRef } from "./CanvasItemMenu";
import { inferComponentId } from "../../lib/inferComponent";
import { resolveBackdrop, backdropToCssFilter, backdropTintOverlay } from "infographics/backdrop";
import { evaluateZoomAt, type ZoomRegion, type ZoomEasing } from "infographics/zoom";

/**
 * Append `?v=<version>` to a media URL so an in-place regeneration (which
 * overwrites the same file path) busts the browser/video element cache.
 * Skips empty versions to keep upload URLs untouched on first load.
 */
function withVersion(url: string, version?: string | null): string {
  if (!version) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}v=${encodeURIComponent(version)}`;
}

function clipZoomsToRegions(zooms: ClipZoom[] | undefined): ZoomRegion[] {
  if (!zooms || zooms.length === 0) return [];
  return zooms.map((z) => ({
    id: z.id,
    startTime: z.startTime,
    endTime: z.endTime,
    transitionIn: z.transitionIn ?? 0.4,
    transitionOut: z.transitionOut ?? 0.4,
    targetX: z.targetX ?? 50,
    targetY: z.targetY ?? 50,
    scale: z.scale ?? 2,
    easing: ((z.easing as ZoomEasing) ?? "easeInOut"),
    order: z.order ?? 0,
  }));
}

/**
 * Convert a click on a positioned wrapper into (x%, y%) of its bounding rect.
 * Shared by zoom-target picking and hotspot placement.
 */
function getPreviewClickPct(
  e: React.MouseEvent,
  el: HTMLDivElement | null,
): { x: number; y: number } | null {
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)),
    y: Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100)),
  };
}

const HOTSPOT_COLORS: Record<HotspotKind, string> = {
  click: "#10b981",   // emerald-500
  typing: "#0ea5e9",  // sky-500
  scroll: "#a855f7",  // purple-500
  look: "#f59e0b",    // amber-500
};

/** Show hotspot dots when scrubbed within this many seconds of the hotspot's time. */
const HOTSPOT_DOT_VISIBLE_WINDOW = 0.5;

/**
 * Compute the effective (output) duration of a clip with optional speed ramps.
 */
function computeEffectiveDuration(
  rawDur: number, speed: number, rampIn: number, rampOut: number
): number {
  if (speed === 1) return rawDur;
  let ri = rampIn, ro = rampOut;
  if (ri + ro > rawDur) { const s = rawDur / (ri + ro); ri *= s; ro *= s; }
  const mid = rawDur - ri - ro;
  const rampDur = (d: number, s1: number, s2: number) => {
    if (d <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return d * Math.log(s2 / s1) / (s2 - s1);
  };
  return rampDur(ri, 1, speed) + mid / speed + rampDur(ro, speed, 1);
}

/**
 * Convert output time (relative to clip start) to source time, accounting for speed ramps.
 * Inverse of the output-time function used in FFmpeg setpts.
 */
function outputToSourceTime(
  outT: number, rawDur: number, speed: number, rampIn: number, rampOut: number
): number {
  if (speed === 1) return outT;
  let ri = rampIn, ro = rampOut;
  if (ri + ro > rawDur) { const s = rawDur / (ri + ro); ri *= s; ro *= s; }

  const rampOutDur = (d: number, s1: number, s2: number) => {
    if (d <= 0) return 0;
    if (Math.abs(s2 - s1) < 0.001) return d / s1;
    return d * Math.log(s2 / s1) / (s2 - s1);
  };

  const T_ri = rampOutDur(ri, 1, speed);
  const midSrc = rawDur - ri - ro;
  const T_mid = midSrc / speed;
  const T_roStart = T_ri + T_mid;

  if (ri > 0 && outT < T_ri) {
    // Inverse of: outT = ri/(speed-1) * ln(1 + (speed-1)*srcT/ri)
    // srcT = ri/(speed-1) * (exp(outT*(speed-1)/ri) - 1)
    if (Math.abs(speed - 1) < 0.001) return outT;
    return ri / (speed - 1) * (Math.exp(outT * (speed - 1) / ri) - 1);
  }

  if (outT < T_roStart) {
    // Middle section: outT = T_ri + (srcT - ri) / speed
    return ri + (outT - T_ri) * speed;
  }

  // Ramp-out: inverse of outT = T_roStart + ro/(1-speed) * ln(1 + (1-speed)*(srcT-roStart)/(speed*ro))
  const roStart = rawDur - ro;
  if (ro > 0 && Math.abs(speed - 1) > 0.001) {
    const relOut = outT - T_roStart;
    return roStart + speed * ro / (1 - speed) * (Math.exp(relOut * (1 - speed) / ro) - 1);
  }
  return roStart + (outT - T_roStart) * speed;
}

/**
 * Get the instantaneous speed at a given output time position within a clip.
 * Used to set HTML5 video playbackRate during preview.
 */
function getInstantaneousSpeed(
  outT: number, rawDur: number, speed: number, rampIn: number, rampOut: number
): number {
  if (speed === 1) return 1;
  let ri = rampIn, ro = rampOut;
  if (ri + ro > rawDur) { const s = rawDur / (ri + ro); ri *= s; ro *= s; }

  // Convert output time to source time to determine which section we're in
  const srcT = outputToSourceTime(outT, rawDur, speed, ri, ro);

  if (ri > 0 && srcT < ri) {
    // Ramp-in: linear interpolation from 1 to speed
    return 1 + (speed - 1) * (srcT / ri);
  }
  const roStart = rawDur - ro;
  if (ro > 0 && srcT > roStart) {
    // Ramp-out: linear interpolation from speed to 1
    return speed + (1 - speed) * ((srcT - roStart) / ro);
  }
  return speed;
}

function findActiveClip(
  clips: Clip[],
  currentTime: number
): { clip: Clip; localTime: number } | null {
  for (const clip of clips) {
    if (clip.type !== "video") continue;
    const offset = clip.offset || 0;
    const trimStart = clip.trimStart || 0;
    const trimEnd = clip.trimEnd || clip.duration || 0;
    const speed = clip.speed || 1;
    const ri = clip.speedRampIn || 0;
    const ro = clip.speedRampOut || 0;
    const rawDur = trimEnd - trimStart;
    const effectiveDuration = computeEffectiveDuration(rawDur, speed, ri, ro);
    const clipEnd = offset + effectiveDuration;

    if (currentTime >= offset && currentTime < clipEnd) {
      const outT = currentTime - offset;
      const sourceT = (ri > 0 || ro > 0)
        ? outputToSourceTime(outT, rawDur, speed, ri, ro)
        : outT * speed;
      // Reversed clips play the trimmed segment back to front, so the source
      // position runs from trimEnd down to trimStart as output time advances.
      const localTime = clip.reverse
        ? Math.max(trimStart, trimEnd - sourceT)
        : trimStart + sourceT;
      return { clip, localTime };
    }
  }
  return null;
}

export function VideoPreview() {
  const tracks = useStore((s) => s.tracks);
  const project = useStore((s) => s.project);
  const currentTime = useStore((s) => s.currentTime);
  const isPlaying = useStore((s) => s.isPlaying);
  const seekVersion = useStore((s) => s.seekVersion);

  // Parse output resolution for overlay scaling
  const [outputWidth, outputHeight] = useMemo(() => {
    const res = project?.resolution || "1920x1080";
    const [w, h] = res.split("x").map(Number);
    return [w || 1920, h || 1080];
  }, [project?.resolution]);
  const fps = useMemo(() => project?.frameRate || 30, [project?.frameRate]);

  const containerRef = useRef<HTMLDivElement>(null);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [canvasMenu, setCanvasMenu] = useState<
    { x: number; y: number; items: CanvasItemRef[] } | null
  >(null);

  // Right-click on the canvas → list every clip/overlay stacked under the
  // cursor (topmost first) so items hidden beneath a full-frame layer are
  // still reachable. Uses elementsFromPoint against the actual painted DOM,
  // so it honors z-order, canvas positioning, and zoom transforms. Runs in
  // the capture phase to win over per-item onContextMenu handlers.
  const handleCanvasContextMenu = useCallback((e: React.MouseEvent) => {
    if (typeof document === "undefined") return;
    const stack = document.elementsFromPoint(e.clientX, e.clientY);
    const seen = new Set<string>();
    const items: CanvasItemRef[] = [];
    for (const el of stack) {
      const wrap = (el as HTMLElement).closest?.(
        "[data-canvas-item-id]",
      ) as HTMLElement | null;
      if (!wrap) continue;
      const id = wrap.getAttribute("data-canvas-item-id");
      const kind = wrap.getAttribute("data-canvas-item-kind");
      if (!id || (kind !== "clip" && kind !== "overlay") || seen.has(id)) continue;
      seen.add(id);
      items.push({ id, kind });
    }
    if (items.length === 0) return; // empty area - leave the native menu alone
    e.preventDefault();
    e.stopPropagation();
    setCanvasMenu({ x: e.clientX, y: e.clientY, items });
  }, []);

  // Track container size for overlay positioning
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      setContainerSize({ width, height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // All visible tracks (video + graphics) in timeline order for unified z-index layering
  const visibleTracks = useMemo(() => {
    return tracks
      .filter((t) => (t.type === "video" || t.type === "graphics") && t.visible !== 0)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }, [tracks]);

  // Flat list for checking if any video clip is active (for "no clip" message)
  const allVideoClips = useMemo(() => {
    return visibleTracks
      .filter((t) => t.type === "video" && t.clips.length > 0)
      .flatMap((t) => t.clips)
      .filter((c) => c.type === "video");
  }, [visibleTracks]);

  // Collect all audio clips across audible audio tracks. Solo on any
  // video/audio track silences every other non-soloed track.
  const allAudioClips = useMemo(() => {
    const anySolo = tracks.some(
      (t) => (t.type === "audio" || t.type === "video") && t.solo === 1,
    );
    return tracks
      .filter((t) =>
        t.type === "audio" &&
        t.muted !== 1 &&
        (!anySolo || t.solo === 1) &&
        t.clips.length > 0,
      )
      .flatMap((t) => t.clips.map((c) => ({ ...c, trackVolume: t.volume ?? 1 })));
  }, [tracks]);

  const anyActiveClip = useMemo(() => {
    return findActiveClip(allVideoClips, currentTime) !== null;
  }, [allVideoClips, currentTime]);

  const allOverlays = useMemo(() => {
    return visibleTracks
      .filter((t) => t.type === "graphics")
      .flatMap((t) => t.overlays || []);
  }, [visibleTracks]);

  const hasContent = allVideoClips.length > 0 || allOverlays.length > 0 || allAudioClips.length > 0;

  if (!hasContent) {
    return null;
  }

  // Unified z-index: top of timeline (lowest order/index) = highest z-index = foreground
  const totalLayers = visibleTracks.length;

  return (
    <div
      ref={containerRef}
      className="h-full w-full flex items-center justify-center bg-black relative"
      onContextMenuCapture={handleCanvasContextMenu}
    >
      {/* Render all visible tracks in layer order - video and graphics interleaved */}
      {visibleTracks.map((track, idx) => {
        const zIndex = totalLayers - idx;

        if (track.type === "video" && track.clips.length > 0) {
          return (
            <VideoTrackLayer
              key={track.id}
              track={track}
              currentTime={currentTime}
              isPlaying={isPlaying}
              seekVersion={seekVersion}
              zIndex={zIndex}
              isBottomLayer={idx === totalLayers - 1}
              containerSize={containerSize}
            />
          );
        }

        if (track.type === "graphics") {
          const trackOverlays = track.overlays || [];
          const activeTrackOverlays = getActiveOverlays(trackOverlays, currentTime)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          if (activeTrackOverlays.length === 0 || containerSize.width === 0) return null;

          return (
            <div key={track.id} className="absolute inset-0 overflow-hidden" style={{ zIndex }}>
              {activeTrackOverlays.map((overlay, overlayIdx) => (
                <DraggableOverlay
                  key={overlay.id}
                  overlay={overlay}
                  currentTime={currentTime}
                  isPlaying={isPlaying}
                  seekVersion={seekVersion}
                  containerSize={containerSize}
                  outputWidth={outputWidth}
                  outputHeight={outputHeight}
                  fps={fps}
                  overlayZIndex={overlayIdx + 1}
                />
              ))}
            </div>
          );
        }

        return null;
      })}

      {/* Audio track playback */}
      {allAudioClips.map((clip) => (
        <AudioClipPlayer
          key={clip.id}
          clip={clip}
          trackVolume={clip.trackVolume}
          currentTime={currentTime}
          isPlaying={isPlaying}
          seekVersion={seekVersion}
        />
      ))}
      {!anyActiveClip && allVideoClips.length > 0 && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80">
          <span className="text-zinc-500 text-sm">No clip at current position</span>
        </div>
      )}

      {canvasMenu && (
        <CanvasItemMenu
          x={canvasMenu.x}
          y={canvasMenu.y}
          items={canvasMenu.items}
          onClose={() => setCanvasMenu(null)}
        />
      )}
    </div>
  );
}

/**
 * Renders a single video track layer. Handles clip loading, seeking,
 * play/pause sync, canvas positioning, and optional chroma key processing.
 */
function VideoTrackLayer({
  track,
  currentTime,
  isPlaying,
  seekVersion,
  zIndex,
  isBottomLayer,
  containerSize,
}: {
  track: Track;
  currentTime: number;
  isPlaying: boolean;
  seekVersion: number;
  zIndex: number;
  isBottomLayer: boolean;
  containerSize: { width: number; height: number };
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const posRef = useRef<HTMLDivElement>(null);
  const chromaProcessorRef = useRef<ReturnType<typeof createChromaKeyProcessor> | null>(null);
  const loadedClipIdRef = useRef<string | null>(null);
  // The <video> src actually loaded. Keyed on file URL (not clip id) so that a
  // single file sliced into several contiguous clips - a reaction take split
  // into commentary/PiP segments, or silence-removed pieces - plays straight
  // through instead of reloading (and stalling) at every clip boundary.
  const loadedSrcRef = useRef<string | null>(null);
  const lastSeekVersionRef = useRef(seekVersion);
  const updateClip = useStore((s) => s.updateClip);
  const selectClip = useStore((s) => s.selectClip);
  const selectedClipId = useStore((s) => s.selectedClipId);
  const pendingZoomTargetId = useStore((s) => s.pendingZoomTargetId);
  const setPendingZoomTargetId = useStore((s) => s.setPendingZoomTargetId);
  const updateClipZoom = useStore((s) => s.updateClipZoom);
  const hotspotPlaceMode = useStore((s) => s.hotspotPlaceMode);
  const addHotspot = useStore((s) => s.addHotspot);
  const selectedHotspotId = useStore((s) => s.selectedHotspotId);
  const setSelectedHotspotId = useStore((s) => s.setSelectedHotspotId);

  const videoClips = useMemo(() => {
    return track.clips.filter((c) => c.type === "video");
  }, [track.clips]);

  const getLocalTime = useCallback((time: number) => {
    return findActiveClip(videoClips, time);
  }, [videoClips]);

  const activeResult = getLocalTime(currentTime);
  const activeClip = activeResult?.clip ?? null;
  const activeClipId = activeClip?.id ?? null;
  const hasChromaKey = !!(activeClip?.chromaKeyEnabled);
  const isSelected = activeClip ? selectedClipId === activeClip.id : false;

  // Canvas position values (percentage-based, defaults to centered full-size)
  const cx = activeClip?.canvasX ?? 50;
  const cy = activeClip?.canvasY ?? 50;
  const cw = activeClip?.canvasWidth ?? 100;
  const ch = activeClip?.canvasHeight ?? 100;

  // Zoom-cut evaluation at the current clip-output time. activeResult.localTime
  // is source-time (for video.currentTime); for zoom we need output-time.
  const outT = activeClip ? currentTime - (activeClip.offset || 0) : 0;
  const zoomState = useMemo(() => {
    if (!activeClip) {
      return { scale: 1, targetXPct: 50, targetYPct: 50, centerXPct: 50, centerYPct: 50 };
    }
    return evaluateZoomAt(clipZoomsToRegions(activeClip.zooms), outT);
  }, [activeClip, outT]);
  const isZoomTargeting = pendingZoomTargetId !== null && activeClip
    ? (activeClip.zooms ?? []).some((z) => z.id === pendingZoomTargetId)
    : false;
  const isPlacingHotspot = !!hotspotPlaceMode?.active && !!activeClip;

  // Hotspots visible at the current playhead - render as small dots on the preview.
  const visibleHotspots = useMemo<Hotspot[]>(() => {
    if (!activeClip || !activeClip.hotspots) return [];
    return activeClip.hotspots.filter(
      (h) =>
        h.enabled !== 0 &&
        Math.abs(h.time - outT) <= HOTSPOT_DOT_VISIBLE_WINDOW,
    );
  }, [activeClip, outT]);

  // Click capture for "set zoom target" mode - converts a click on the
  // posStyle div to a (x%, y%) within the clip's content rect and writes
  // it back to the pending zoom region. With object-fit: contain the
  // letterbox is approximate, but ≈ matches FFmpeg crop coordinates for
  // screen recordings (source aspect ≈ project aspect).
  const handleZoomTargetClick = useCallback(async (e: React.MouseEvent) => {
    if (!isZoomTargeting || !pendingZoomTargetId) return;
    e.stopPropagation();
    e.preventDefault();
    const pct = getPreviewClickPct(e, posRef.current);
    if (!pct) return;
    await updateClipZoom(pendingZoomTargetId, { targetX: pct.x, targetY: pct.y });
    setPendingZoomTargetId(null);
  }, [isZoomTargeting, pendingZoomTargetId, updateClipZoom, setPendingZoomTargetId]);

  // Click capture for hotspot placement - drops a hotspot at (currentTime
  // relative to clip) with the kind currently selected in the editor panel.
  // Stays in place mode for multi-placement (toggled off via the panel).
  const handleHotspotPlaceClick = useCallback(async (e: React.MouseEvent) => {
    if (!isPlacingHotspot || !activeClip || !hotspotPlaceMode) return;
    e.stopPropagation();
    e.preventDefault();
    const pct = getPreviewClickPct(e, posRef.current);
    if (!pct) return;
    await addHotspot(activeClip.id, {
      time: outT,
      targetX: pct.x,
      targetY: pct.y,
      kind: hotspotPlaceMode.kind,
    });
  }, [isPlacingHotspot, activeClip, hotspotPlaceMode, outT, addHotspot]);

  // Drag handler for moving video on canvas
  const handleDragStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return; // ignore right/middle click (right-click opens the layer menu)
    if (!activeClip) return;
    if (isZoomTargeting) return; // suppress drag while picking zoom target
    if (isPlacingHotspot) return; // suppress drag while placing hotspots
    e.stopPropagation();
    e.preventDefault();
    selectClip(activeClip.id);

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const origX = activeClip.canvasX ?? 50;
    const origY = activeClip.canvasY ?? 50;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startMouseX;
      const dy = ev.clientY - startMouseY;
      const pctDx = (dx / containerSize.width) * 100;
      const pctDy = (dy / containerSize.height) * 100;
      const newX = Math.max(0, Math.min(100, origX + pctDx));
      const newY = Math.max(0, Math.min(100, origY + pctDy));
      updateClip(activeClip.id, {
        canvasX: Math.round(newX * 10) / 10,
        canvasY: Math.round(newY * 10) / 10,
      });
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [activeClip, containerSize, updateClip, selectClip]);

  // Resize handler
  const handleResizeStart = useCallback((edge: string, e: React.MouseEvent) => {
    if (e.button !== 0) return; // ignore right/middle click
    if (!activeClip) return;
    e.stopPropagation();
    e.preventDefault();

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const origW = activeClip.canvasWidth ?? 100;
    const origH = activeClip.canvasHeight ?? 100;
    const origX = activeClip.canvasX ?? 50;
    const origY = activeClip.canvasY ?? 50;

    const onMove = (ev: MouseEvent) => {
      const dx = ((ev.clientX - startMouseX) / containerSize.width) * 100;
      const dy = ((ev.clientY - startMouseY) / containerSize.height) * 100;

      const updates: Record<string, number> = {};

      if (edge.includes("e")) {
        updates.canvasWidth = Math.round(Math.max(5, origW + dx) * 10) / 10;
      }
      if (edge.includes("w")) {
        const newW = Math.max(5, origW - dx);
        updates.canvasWidth = Math.round(newW * 10) / 10;
        updates.canvasX = Math.round((origX + (origW - newW) * 0.5) * 10) / 10;
      }
      if (edge.includes("s")) {
        updates.canvasHeight = Math.round(Math.max(5, origH + dy) * 10) / 10;
      }
      if (edge.includes("n")) {
        const newH = Math.max(5, origH - dy);
        updates.canvasHeight = Math.round(newH * 10) / 10;
        updates.canvasY = Math.round((origY + (origH - newH) * 0.5) * 10) / 10;
      }

      updateClip(activeClip.id, updates);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [activeClip, containerSize, updateClip]);

  // Manage chroma key processor lifecycle
  useEffect(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;

    if (hasChromaKey && video && canvas) {
      if (!chromaProcessorRef.current) {
        chromaProcessorRef.current = createChromaKeyProcessor(video, canvas, {
          color: activeClip!.chromaKeyColor || "#00ff00",
          similarity: activeClip!.chromaKeySimilarity ?? 0.3,
          blend: activeClip!.chromaKeyBlend ?? 0.05,
        });
        chromaProcessorRef.current.start();
      } else {
        chromaProcessorRef.current.updateOptions({
          color: activeClip!.chromaKeyColor || "#00ff00",
          similarity: activeClip!.chromaKeySimilarity ?? 0.3,
          blend: activeClip!.chromaKeyBlend ?? 0.05,
        });
      }
    } else {
      if (chromaProcessorRef.current) {
        chromaProcessorRef.current.stop();
        chromaProcessorRef.current = null;
      }
    }

    return () => {
      if (chromaProcessorRef.current) {
        chromaProcessorRef.current.stop();
        chromaProcessorRef.current = null;
      }
    };
  }, [hasChromaKey, activeClip?.chromaKeyColor, activeClip?.chromaKeySimilarity, activeClip?.chromaKeyBlend]);

  // Unified clip loading + seeking
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const result = getLocalTime(useStore.getState().currentTime);

    if (!result) {
      if (loadedClipIdRef.current) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        loadedClipIdRef.current = null;
        loadedSrcRef.current = null;
      }
      lastSeekVersionRef.current = seekVersion;
      return;
    }

    // Append updatedAt so the regenerate-in-place flow forces a fresh fetch
    // (the file was overwritten on disk; URL alone wouldn't change).
    const newSrc = withVersion(api.mediaUrl(result.clip.filePath), result.clip.updatedAt);
    const needsNewSource = loadedSrcRef.current !== newSrc;

    if (needsNewSource) {
      video.src = newSrc;
      loadedSrcRef.current = newSrc;
      loadedClipIdRef.current = result.clip.id;
      video.load();

      video.addEventListener("loadedmetadata", () => {
        video.currentTime = result.localTime;
        const c = result.clip;
        const ri = c.speedRampIn || 0;
        const ro = c.speedRampOut || 0;
        const rawDur = (c.trimEnd || c.duration || 0) - (c.trimStart || 0);
        const outT = useStore.getState().currentTime - (c.offset || 0);
        video.playbackRate = (ri > 0 || ro > 0)
          ? getInstantaneousSpeed(outT, rawDur, c.speed || 1, ri, ro)
          : (c.speed || 1);
        if (isPlaying && !c.reverse) {
          video.play().catch(() => {});
        }
      }, { once: true });
    } else {
      // Same underlying file - a contiguous slice of an already-loaded clip
      // (reaction commentary↔PiP, or silence-removed pieces). Don't reload; that
      // stalls playback. Just adopt the new clip, refresh its playback rate, and
      // correct the position only on an explicit scrub or a real (non-contiguous)
      // jump - smooth continuous playback needs no seek.
      loadedClipIdRef.current = result.clip.id;
      const c = result.clip;
      const ri = c.speedRampIn || 0;
      const ro = c.speedRampOut || 0;
      const rawDur = (c.trimEnd || c.duration || 0) - (c.trimStart || 0);
      const outT = useStore.getState().currentTime - (c.offset || 0);
      video.playbackRate = (ri > 0 || ro > 0)
        ? getInstantaneousSpeed(outT, rawDur, c.speed || 1, ri, ro)
        : (c.speed || 1);
      const scrubbed = seekVersion !== lastSeekVersionRef.current;
      if (video.readyState >= 1 && (scrubbed || Math.abs(video.currentTime - result.localTime) > 0.35)) {
        video.currentTime = result.localTime;
      }
    }

    lastSeekVersionRef.current = seekVersion;
  }, [activeClipId, seekVersion, getLocalTime]);

  // Play/pause sync
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (isPlaying && activeClip && !activeClip.reverse) {
      const result = getLocalTime(useStore.getState().currentTime);
      if (result && result.clip.id === loadedClipIdRef.current && video.readyState >= 1) {
        video.currentTime = result.localTime;
      }
      const ri = activeClip.speedRampIn || 0;
      const ro = activeClip.speedRampOut || 0;
      const rawDur = (activeClip.trimEnd || activeClip.duration || 0) - (activeClip.trimStart || 0);
      const outT = useStore.getState().currentTime - (activeClip.offset || 0);
      video.playbackRate = (ri > 0 || ro > 0)
        ? getInstantaneousSpeed(outT, rawDur, activeClip.speed || 1, ri, ro)
        : (activeClip.speed || 1);
      video.play().catch(() => {});
    } else {
      video.pause();
      if (activeClip) {
        const result = getLocalTime(useStore.getState().currentTime);
        if (result && result.clip.id === loadedClipIdRef.current && video.readyState >= 1) {
          video.currentTime = result.localTime;
        }
      }
    }
  }, [isPlaying]);

  // Reversed playback: HTML5 video can't play at a negative rate, so while a
  // reversed clip is active during playback we keep the element paused and
  // scrub its currentTime from the advancing playhead. The clip's embedded
  // audio is silent in preview under reverse (export keeps it forward). When
  // the playhead moves from a reversed clip onto a normal one that shares the
  // same loaded file, resume normal play() here since the loading effect only
  // starts playback for freshly loaded sources.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isPlaying || !activeClip) return;
    if (!activeClip.reverse) {
      if (video.paused && loadedClipIdRef.current === activeClip.id && video.readyState >= 2) {
        video.play().catch(() => {});
      }
      return;
    }
    if (!video.paused) video.pause();
    const result = getLocalTime(currentTime);
    if (result && result.clip.id === loadedClipIdRef.current && video.readyState >= 1 && !video.seeking) {
      video.currentTime = result.localTime;
    }
  }, [currentTime, isPlaying, activeClip, getLocalTime]);

  // Sync muted/volume. Honors track-level mute, track-level solo (silences
  // every non-soloed audible track once any track is soloed), track volume,
  // clip-level audioMuted, and clip volume. Mirrors the filter applied to
  // allAudioClips in the VideoPreview parent so audio + video tracks behave
  // consistently.
  const anySolo = useStore((s) =>
    s.tracks.some((t) => (t.type === "video" || t.type === "audio") && t.solo === 1),
  );
  const isSolo = track.solo === 1;
  const trackMuted = track.muted === 1;
  const trackVolume = track.volume ?? 1;
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!activeClip) return;
    const effectivelyMuted =
      trackMuted || !!activeClip.audioMuted || (anySolo && !isSolo);
    video.muted = effectivelyMuted;
    const clipVol = Math.max(0, Math.min(1, activeClip.volume ?? 1));
    const combined = Math.max(0, Math.min(1, trackVolume * clipVol));
    video.volume = combined;
  }, [
    activeClip?.id,
    activeClip?.audioMuted,
    activeClip?.volume,
    trackMuted,
    trackVolume,
    anySolo,
    isSolo,
  ]);

  if (!activeClip) return null;

  // Compute positioned style from canvas properties
  const posStyle: React.CSSProperties = {
    position: "absolute",
    left: `${cx - cw / 2}%`,
    top: `${cy - ch / 2}%`,
    width: `${cw}%`,
    height: `${ch}%`,
    cursor: (isZoomTargeting || isPlacingHotspot) ? "crosshair" : "grab",
    outline: isSelected ? "2px solid rgba(59,130,246,0.7)" : undefined,
    outlineOffset: 2,
    overflow: "hidden",
  };

  // Zoom transform applied to the video (and chroma canvas mirror).
  // "Move-to-center" semantics: the target point translates to the center
  // of the visible area as the zoom scales up, matching how Screen Studio
  // (and our FFmpeg crop+scale) behave. With overflow:hidden on the
  // wrapper, this gives a clean magnifying-glass result.
  //
  // Math: scale around the element center, then translate so the clamped
  // window center (zoomState.centerXPct, centerYPct of source) ends up at
  // (50%, 50%) of container. translate(%) is relative to the element's
  // pre-transform size (= container size).
  const zoomTransform = zoomState.scale > 1.001
    ? (() => {
        const dx = (50 - zoomState.centerXPct) * zoomState.scale;
        const dy = (50 - zoomState.centerYPct) * zoomState.scale;
        return {
          transform: `translate(${dx}%, ${dy}%) scale(${zoomState.scale})`,
          transformOrigin: "50% 50%",
        } as React.CSSProperties;
      })()
    : null;

  // Orientation fixes (flip/rotate) composed with the zoom transform. CSS
  // applies the rightmost function first, so flips act on the source pixels,
  // then rotation, then the zoom pan/scale - the same order as the FFmpeg
  // export chain (hflip/vflip -> transpose -> scale -> zoom crop).
  const flipH = !!activeClip.flipH;
  const flipV = !!activeClip.flipV;
  const rotationDeg = (((activeClip.rotation || 0) % 360) + 360) % 360;
  const transformPieces: string[] = [];
  if (zoomTransform) {
    const dx = (50 - zoomState.centerXPct) * zoomState.scale;
    const dy = (50 - zoomState.centerYPct) * zoomState.scale;
    transformPieces.push(`translate(${dx}%, ${dy}%) scale(${zoomState.scale})`);
  }
  if (rotationDeg !== 0) {
    transformPieces.push(`rotate(${rotationDeg}deg)`);
    if (rotationDeg % 180 === 90) {
      // A sideways rotation swaps the content's aspect. Export normalizes this
      // with scale+pad (contain); mimic that by shrinking the rotated content
      // so its bounding box fits back inside the wrapper.
      const wrapW = containerSize.width * cw / 100;
      const wrapH = containerSize.height * ch / 100;
      const vw = activeClip.width || 16;
      const vh = activeClip.height || 9;
      if (wrapW > 0 && wrapH > 0 && vw > 0 && vh > 0) {
        const s = Math.min(wrapW / vw, wrapH / vh);
        const fit = Math.min(wrapW / (s * vh), wrapH / (s * vw));
        if (Number.isFinite(fit) && Math.abs(fit - 1) > 0.001) {
          transformPieces.push(`scale(${fit})`);
        }
      }
    }
  }
  if (flipH) transformPieces.push("scaleX(-1)");
  if (flipV) transformPieces.push("scaleY(-1)");
  const clipTransform: React.CSSProperties | null = transformPieces.length > 0
    ? { transform: transformPieces.join(" "), transformOrigin: "50% 50%" }
    : null;

  const handleStyle = "w-2 h-2 bg-blue-500 border border-white rounded-sm absolute z-10";

  // Resolve per-track / per-clip backdrop look for the preview.
  const backdrop = resolveBackdrop(track, activeClip ?? undefined);
  const cssFilter = backdropToCssFilter(backdrop);
  const tintStyle = backdropTintOverlay(backdrop);
  const videoBaseStyle: React.CSSProperties = hasChromaKey
    ? { position: "absolute", opacity: 0, pointerEvents: "none" }
    : {};
  if (cssFilter) videoBaseStyle.filter = cssFilter;
  const videoStyle: React.CSSProperties = { ...videoBaseStyle, ...(clipTransform ?? {}) };
  const canvasStyle: React.CSSProperties = {
    ...(cssFilter ? { filter: cssFilter } : {}),
    ...(clipTransform ?? {}),
  };

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ zIndex }}>
      <div
        ref={posRef}
        data-canvas-item-id={activeClip.id}
        data-canvas-item-kind="clip"
        style={posStyle}
        onMouseDown={handleDragStart}
        onClick={
          isZoomTargeting ? handleZoomTargetClick :
          isPlacingHotspot ? handleHotspotPlaceClick :
          undefined
        }
      >
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          style={videoStyle}
          playsInline
        />
        {hasChromaKey && (
          <canvas
            ref={canvasRef}
            className="w-full h-full object-contain"
            style={canvasStyle}
          />
        )}
        {tintStyle && <div style={tintStyle} />}

        {/* Hotspot dots - visible when scrubbed within ±0.5s of a hotspot */}
        {visibleHotspots.map((h) => {
          const isSel = h.id === selectedHotspotId;
          const color = HOTSPOT_COLORS[h.kind];
          const size = isSel ? 18 : 12;
          return (
            <button
              key={h.id}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setSelectedHotspotId(h.id);
              }}
              title={`${h.kind} @ ${h.time.toFixed(2)}s${h.label ? ` - ${h.label}` : ""}`}
              style={{
                position: "absolute",
                left: `${h.targetX}%`,
                top: `${h.targetY}%`,
                width: size,
                height: size,
                marginLeft: -size / 2,
                marginTop: -size / 2,
                borderRadius: "50%",
                background: color,
                border: isSel ? "2px solid white" : "1px solid rgba(255,255,255,0.7)",
                boxShadow: isSel ? `0 0 0 2px ${color}` : "0 0 4px rgba(0,0,0,0.6)",
                zIndex: 5,
                cursor: "pointer",
                padding: 0,
              }}
            />
          );
        })}

        {/* Resize handles - shown when selected */}
        {isSelected && (
          <>
            <div className={handleStyle} style={{ top: -4, left: -4, cursor: "nw-resize" }} onMouseDown={(e) => handleResizeStart("nw", e)} />
            <div className={handleStyle} style={{ top: -4, right: -4, cursor: "ne-resize" }} onMouseDown={(e) => handleResizeStart("ne", e)} />
            <div className={handleStyle} style={{ bottom: -4, left: -4, cursor: "sw-resize" }} onMouseDown={(e) => handleResizeStart("sw", e)} />
            <div className={handleStyle} style={{ bottom: -4, right: -4, cursor: "se-resize" }} onMouseDown={(e) => handleResizeStart("se", e)} />
            <div className="absolute top-0 left-2 right-2 h-1 cursor-n-resize z-10" style={{ top: -2 }} onMouseDown={(e) => handleResizeStart("n", e)} />
            <div className="absolute bottom-0 left-2 right-2 h-1 cursor-s-resize z-10" style={{ bottom: -2 }} onMouseDown={(e) => handleResizeStart("s", e)} />
            <div className="absolute top-2 bottom-2 left-0 w-1 cursor-w-resize z-10" style={{ left: -2 }} onMouseDown={(e) => handleResizeStart("w", e)} />
            <div className="absolute top-2 bottom-2 right-0 w-1 cursor-e-resize z-10" style={{ right: -2 }} onMouseDown={(e) => handleResizeStart("e", e)} />
          </>
        )}
      </div>
    </div>
  );
}

function AudioClipPlayer({
  clip,
  trackVolume,
  currentTime,
  isPlaying,
  seekVersion,
}: {
  clip: Clip;
  trackVolume: number;
  currentTime: number;
  isPlaying: boolean;
  seekVersion: number;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const loadedSrcRef = useRef<string | null>(null);
  const lastSeekRef = useRef(seekVersion);

  const offset = clip.offset || 0;
  const trimStart = clip.trimStart || 0;
  const trimEnd = clip.trimEnd || clip.duration || 0;
  const speed = clip.speed || 1;
  const effectiveDur = (trimEnd - trimStart) / speed;
  const clipEnd = offset + effectiveDur;
  const isActive = currentTime >= offset && currentTime < clipEnd;

  // Load source and sync time
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    const src = withVersion(api.mediaUrl(clip.filePath), clip.updatedAt);
    if (loadedSrcRef.current !== src) {
      audio.src = src;
      loadedSrcRef.current = src;
      audio.load();
    }

    if (isActive) {
      const outT = currentTime - offset;
      const sourceT = trimStart + outT * speed;
      audio.volume = Math.max(0, Math.min(1, (clip.volume ?? 1) * trackVolume));
      audio.playbackRate = speed;

      if (isPlaying) {
        if (Math.abs(audio.currentTime - sourceT) > 0.3 || seekVersion !== lastSeekRef.current) {
          audio.currentTime = sourceT;
        }
        audio.play().catch(() => {});
      } else {
        audio.pause();
        audio.currentTime = sourceT;
      }
    } else {
      audio.pause();
    }

    lastSeekRef.current = seekVersion;
  }, [currentTime, isPlaying, seekVersion, isActive, clip.filePath, clip.updatedAt, clip.volume, trackVolume, offset, trimStart, speed]);

  return <audio ref={audioRef} preload="auto" style={{ display: "none" }} />;
}

function DraggableOverlay({
  overlay,
  currentTime,
  isPlaying,
  seekVersion,
  containerSize,
  outputWidth,
  outputHeight,
  fps,
  overlayZIndex,
}: {
  overlay: Overlay;
  currentTime: number;
  isPlaying: boolean;
  seekVersion: number;
  containerSize: { width: number; height: number };
  outputWidth: number;
  outputHeight: number;
  fps: number;
  overlayZIndex?: number;
}) {
  const updateOverlay = useStore((s) => s.updateOverlay);
  const selectOverlay = useStore((s) => s.selectOverlay);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const isSelected = selectedOverlayId === overlay.id;

  const style = computeOverlayBoxStyle(overlay, currentTime, containerSize.width, containerSize.height);
  if (overlayZIndex !== undefined) {
    style.zIndex = overlayZIndex;
  }
  const componentId = overlay.component ?? inferComponentId(overlay);
  const overlayForPlayer: Overlay = overlay.component
    ? overlay
    : { ...overlay, component: componentId };

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    if (e.button !== 0) return; // ignore right/middle click (right-click opens the layer menu)
    e.stopPropagation();
    e.preventDefault();
    selectOverlay(overlay.id);

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const origX = overlay.x;
    const origY = overlay.y;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startMouseX;
      const dy = ev.clientY - startMouseY;
      const pctDx = (dx / containerSize.width) * 100;
      const pctDy = (dy / containerSize.height) * 100;
      const newX = Math.max(0, Math.min(100, origX + pctDx));
      const newY = Math.max(0, Math.min(100, origY + pctDy));
      updateOverlay(overlay.id, {
        x: Math.round(newX * 10) / 10,
        y: Math.round(newY * 10) / 10,
      });
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [overlay.id, overlay.x, overlay.y, containerSize, updateOverlay, selectOverlay]);

  const handleResizeStart = useCallback((edge: string, e: React.MouseEvent) => {
    if (e.button !== 0) return; // ignore right/middle click
    e.stopPropagation();
    e.preventDefault();

    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const origW = overlay.width;
    const origH = overlay.height;
    const origX = overlay.x;
    const origY = overlay.y;

    const onMove = (ev: MouseEvent) => {
      const dx = ((ev.clientX - startMouseX) / containerSize.width) * 100;
      const dy = ((ev.clientY - startMouseY) / containerSize.height) * 100;

      const updates: Record<string, number> = {};

      if (edge.includes("e")) {
        updates.width = Math.round(Math.max(5, origW + dx) * 10) / 10;
      }
      if (edge.includes("w")) {
        const newW = Math.max(5, origW - dx);
        updates.width = Math.round(newW * 10) / 10;
        updates.x = Math.round((origX + (origW - newW) * (overlay.anchorX ?? 0.5)) * 10) / 10;
      }
      if (edge.includes("s")) {
        updates.height = Math.round(Math.max(2, origH + dy) * 10) / 10;
      }
      if (edge.includes("n")) {
        const newH = Math.max(2, origH - dy);
        updates.height = Math.round(newH * 10) / 10;
        updates.y = Math.round((origY + (origH - newH) * (overlay.anchorY ?? 0.5)) * 10) / 10;
      }

      updateOverlay(overlay.id, updates);
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [overlay.id, overlay.width, overlay.height, overlay.x, overlay.y, overlay.anchorX, overlay.anchorY, containerSize, updateOverlay]);

  const handleStyle = "w-2 h-2 bg-blue-500 border border-white rounded-sm absolute z-10";

  const isCustomComponent = (overlay.component ?? "").startsWith("custom.");

  return (
    <div
      data-canvas-item-id={overlay.id}
      data-canvas-item-kind="overlay"
      style={{
        ...style,
        pointerEvents: "auto",
        cursor: "grab",
        outline: isSelected ? "2px solid rgba(59,130,246,0.7)" : undefined,
        outlineOffset: 2,
      }}
      onMouseDown={handleDragStart}
      title={isCustomComponent ? "Right-click for layer menu (edit code)" : undefined}
    >
      <InfographicLayer
        overlay={overlayForPlayer}
        currentTime={currentTime}
        isPlaying={isPlaying}
        seekVersion={seekVersion}
        outputWidth={outputWidth}
        outputHeight={outputHeight}
        fps={fps}
      />

      {/* Resize handles - shown when selected */}
      {isSelected && (
        <>
          {/* Corners */}
          <div className={handleStyle} style={{ top: -4, left: -4, cursor: "nw-resize" }} onMouseDown={(e) => handleResizeStart("nw", e)} />
          <div className={handleStyle} style={{ top: -4, right: -4, cursor: "ne-resize" }} onMouseDown={(e) => handleResizeStart("ne", e)} />
          <div className={handleStyle} style={{ bottom: -4, left: -4, cursor: "sw-resize" }} onMouseDown={(e) => handleResizeStart("sw", e)} />
          <div className={handleStyle} style={{ bottom: -4, right: -4, cursor: "se-resize" }} onMouseDown={(e) => handleResizeStart("se", e)} />
          {/* Edges */}
          <div className="absolute top-0 left-2 right-2 h-1 cursor-n-resize z-10" style={{ top: -2 }} onMouseDown={(e) => handleResizeStart("n", e)} />
          <div className="absolute bottom-0 left-2 right-2 h-1 cursor-s-resize z-10" style={{ bottom: -2 }} onMouseDown={(e) => handleResizeStart("s", e)} />
          <div className="absolute top-2 bottom-2 left-0 w-1 cursor-w-resize z-10" style={{ left: -2 }} onMouseDown={(e) => handleResizeStart("w", e)} />
          <div className="absolute top-2 bottom-2 right-0 w-1 cursor-e-resize z-10" style={{ right: -2 }} onMouseDown={(e) => handleResizeStart("e", e)} />
        </>
      )}
    </div>
  );
}

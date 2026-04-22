import { useRef, useEffect, useMemo, useCallback, useState } from "react";
import { useStore } from "../../store";
import { api } from "../../api/client";
import type { Clip, Track, Overlay } from "../../types";
import { getActiveOverlays, computeOverlayBoxStyle } from "../../lib/overlayRenderer";
import { createChromaKeyProcessor } from "../../lib/chromaKey";
import { InfographicLayer } from "./InfographicLayer";
import { inferComponentId } from "../../lib/inferComponent";
import { resolveBackdrop, backdropToCssFilter, backdropTintOverlay } from "infographics/backdrop";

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
      const localTime = trimStart + sourceT;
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
    <div ref={containerRef} className="h-full w-full flex items-center justify-center bg-black relative">
      {/* Render all visible tracks in layer order — video and graphics interleaved */}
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
  const chromaProcessorRef = useRef<ReturnType<typeof createChromaKeyProcessor> | null>(null);
  const loadedClipIdRef = useRef<string | null>(null);
  const lastSeekVersionRef = useRef(seekVersion);
  const updateClip = useStore((s) => s.updateClip);
  const selectClip = useStore((s) => s.selectClip);
  const selectedClipId = useStore((s) => s.selectedClipId);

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

  // Drag handler for moving video on canvas
  const handleDragStart = useCallback((e: React.MouseEvent) => {
    if (!activeClip) return;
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
      }
      lastSeekVersionRef.current = seekVersion;
      return;
    }

    const needsNewSource = loadedClipIdRef.current !== result.clip.id;

    if (needsNewSource) {
      video.src = api.mediaUrl(result.clip.filePath);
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
        if (isPlaying) {
          video.play().catch(() => {});
        }
      }, { once: true });
    } else if (seekVersion !== lastSeekVersionRef.current) {
      if (video.readyState >= 1) {
        video.currentTime = result.localTime;
      }
    }

    lastSeekVersionRef.current = seekVersion;
  }, [activeClipId, seekVersion, getLocalTime]);

  // Play/pause sync
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    if (isPlaying && activeClip) {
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
    cursor: "grab",
    outline: isSelected ? "2px solid rgba(59,130,246,0.7)" : undefined,
    outlineOffset: 2,
  };

  const handleStyle = "w-2 h-2 bg-blue-500 border border-white rounded-sm absolute z-10";

  // Resolve per-track / per-clip backdrop look for the preview.
  const backdrop = resolveBackdrop(track, activeClip ?? undefined);
  const cssFilter = backdropToCssFilter(backdrop);
  const tintStyle = backdropTintOverlay(backdrop);
  const videoBaseStyle: React.CSSProperties = hasChromaKey
    ? { position: "absolute", opacity: 0, pointerEvents: "none" }
    : {};
  if (cssFilter) videoBaseStyle.filter = cssFilter;

  return (
    <div className="absolute inset-0 overflow-hidden" style={{ zIndex }}>
      <div style={posStyle} onMouseDown={handleDragStart}>
        <video
          ref={videoRef}
          className="w-full h-full object-contain"
          style={videoBaseStyle}
          playsInline
        />
        {hasChromaKey && (
          <canvas
            ref={canvasRef}
            className="w-full h-full object-contain"
            style={cssFilter ? { filter: cssFilter } : undefined}
          />
        )}
        {tintStyle && <div style={tintStyle} />}

        {/* Resize handles — shown when selected */}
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

    const src = api.mediaUrl(clip.filePath);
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
  }, [currentTime, isPlaying, seekVersion, isActive, clip.filePath, clip.volume, trackVolume, offset, trimStart, speed]);

  return <audio ref={audioRef} preload="auto" style={{ display: "none" }} />;
}

function DraggableOverlay({
  overlay,
  currentTime,
  containerSize,
  outputWidth,
  outputHeight,
  fps,
  overlayZIndex,
}: {
  overlay: Overlay;
  currentTime: number;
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

  return (
    <div
      style={{
        ...style,
        pointerEvents: "auto",
        cursor: "grab",
        outline: isSelected ? "2px solid rgba(59,130,246,0.7)" : undefined,
        outlineOffset: 2,
      }}
      onMouseDown={handleDragStart}
    >
      <InfographicLayer
        overlay={overlayForPlayer}
        currentTime={currentTime}
        outputWidth={outputWidth}
        outputHeight={outputHeight}
        fps={fps}
      />

      {/* Resize handles — shown when selected */}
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

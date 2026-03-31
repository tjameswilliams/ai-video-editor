import { useRef, useEffect, useMemo, useCallback, useState } from "react";
import { useStore } from "../../store";
import { api } from "../../api/client";
import type { Clip, Overlay } from "../../types";
import { getActiveOverlays, computeOverlayStyle } from "../../lib/overlayRenderer";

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
  const videoRef = useRef<HTMLVideoElement>(null);
  const tracks = useStore((s) => s.tracks);
  const project = useStore((s) => s.project);
  const currentTime = useStore((s) => s.currentTime);
  const isPlaying = useStore((s) => s.isPlaying);
  const seekVersion = useStore((s) => s.seekVersion);

  // Parse output resolution for overlay scaling
  const outputHeight = useMemo(() => {
    const res = project?.resolution || "1920x1080";
    return Number(res.split("x")[1]) || 1080;
  }, [project?.resolution]);

  const containerRef = useRef<HTMLDivElement>(null);
  const loadedClipIdRef = useRef<string | null>(null);
  const lastSeekVersionRef = useRef(seekVersion);
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });

  // Collect all overlays across graphics tracks
  const allOverlays = useMemo(() => {
    return tracks
      .filter((t) => t.type === "graphics" && t.visible !== 0)
      .flatMap((t) => t.overlays || []);
  }, [tracks]);

  const activeOverlays = useMemo(
    () => getActiveOverlays(allOverlays, currentTime),
    [allOverlays, currentTime]
  );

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

  // Collect all video clips across visible video tracks
  const allVideoClips = useMemo(() => {
    return tracks
      .filter((t) => t.type === "video" && t.visible !== 0 && t.clips.length > 0)
      .flatMap((t) => t.clips)
      .filter((c) => c.type === "video");
  }, [tracks]);

  // Collect all audio clips across non-muted audio tracks
  const allAudioClips = useMemo(() => {
    return tracks
      .filter((t) => t.type === "audio" && t.muted !== 1 && t.clips.length > 0)
      .flatMap((t) => t.clips.map((c) => ({ ...c, trackVolume: t.volume ?? 1 })));
  }, [tracks]);

  // Compute local time for the current playhead position
  const getLocalTime = useCallback((time: number) => {
    const result = findActiveClip(allVideoClips, time);
    return result;
  }, [allVideoClips]);

  const activeResult = getLocalTime(currentTime);
  const activeClip = activeResult?.clip ?? null;
  const activeClipId = activeClip?.id ?? null;

  // Unified clip loading + seeking effect
  // Handles: clip transitions, explicit seeks, and initial load
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const result = getLocalTime(useStore.getState().currentTime);

    if (!result) {
      // No clip at current position — clear video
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
      // Load new clip source, then seek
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
      // Same clip, explicit seek — just update currentTime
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
      // Set time and playback rate before playing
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
      // Snap to exact frame when pausing
      if (activeClip) {
        const result = getLocalTime(useStore.getState().currentTime);
        if (result && result.clip.id === loadedClipIdRef.current && video.readyState >= 1) {
          video.currentTime = result.localTime;
        }
      }
    }
  }, [isPlaying]);

  // Sync muted/volume state with video element based on active clip
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (activeClip) {
      video.muted = !!activeClip.audioMuted;
      video.volume = Math.max(0, Math.min(1, activeClip.volume ?? 1));
    }
  }, [activeClip?.id, activeClip?.audioMuted, activeClip?.volume]);

  const hasContent = allVideoClips.length > 0 || allOverlays.length > 0 || allAudioClips.length > 0;

  if (!hasContent) {
    return null;
  }

  return (
    <div ref={containerRef} className="h-full w-full flex items-center justify-center bg-black relative">
      <video
        ref={videoRef}
        className="max-h-full max-w-full object-contain"
        playsInline
      />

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
      {!activeClip && allVideoClips.length > 0 && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80">
          <span className="text-zinc-500 text-sm">No clip at current position</span>
        </div>
      )}

      {/* Overlay layer */}
      {containerSize.width > 0 && activeOverlays.length > 0 && (
        <div className="absolute inset-0 overflow-hidden">
          {activeOverlays.map((overlay) => (
            <DraggableOverlay
              key={overlay.id}
              overlay={overlay}
              currentTime={currentTime}
              containerSize={containerSize}
              outputHeight={outputHeight}
            />
          ))}
        </div>
      )}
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
  outputHeight,
}: {
  overlay: Overlay;
  currentTime: number;
  containerSize: { width: number; height: number };
  outputHeight: number;
}) {
  const updateOverlay = useStore((s) => s.updateOverlay);
  const selectOverlay = useStore((s) => s.selectOverlay);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const isSelected = selectedOverlayId === overlay.id;

  const style = computeOverlayStyle(overlay, currentTime, containerSize.width, containerSize.height, outputHeight);
  const props = typeof overlay.properties === "string"
    ? JSON.parse(overlay.properties) : overlay.properties;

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
      {overlay.type === "text" && (
        <span>{(props.text as string) || ""}</span>
      )}
      {overlay.type === "image" && props.filePath && (
        <img
          src={api.mediaUrl(props.filePath as string)}
          alt={overlay.name}
          className="w-full h-full"
          draggable={false}
          style={{ objectFit: (props.objectFit as string) as any || "contain" }}
        />
      )}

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

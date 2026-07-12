import { useEffect, useMemo, useRef } from "react";
import { Player, type PlayerRef } from "@remotion/player";
import { overlayDurationFrames } from "infographics/timing";
import { api } from "../../api/client";
import { ClientInfographicFrame } from "./ClientInfographicFrame";
import type { Overlay } from "../../types";

/**
 * Renders a single overlay using @remotion/player. The Player's composition
 * is sized to the overlay's pixel footprint in the project's output
 * resolution, so font sizes defined at that resolution render correctly;
 * the outer div scales the Player into the preview container via CSS.
 *
 * Playback follows the transport: while playing, we let the Remotion Player
 * advance on its own clock so animations run at the composition fps (rather
 * than the 20Hz transport tick). While paused or scrubbing, we seek to the
 * transport's currentTime on every tick. seekVersion detects scrubs during
 * playback so we can resync without stopping the Player.
 */
export function InfographicLayer({
  overlay,
  currentTime,
  isPlaying,
  seekVersion,
  outputWidth,
  outputHeight,
  fps,
  cacheBust,
  forceDynamic,
}: {
  overlay: Overlay;
  currentTime: number;
  isPlaying: boolean;
  seekVersion: number;
  outputWidth: number;
  outputHeight: number;
  fps: number;
  /**
   * Increments to invalidate the dynamic-loader cache and the smoke-poster
   * fallback. Bumped by the editor's Reload button and after LLM source
   * patches so the freshly-compiled module is fetched.
   */
  cacheBust?: number;
  /**
   * Force the dynamic-import path for `custom.<hash>` components even when
   * the bundled registry has the component. Used by the in-editor canvas
   * because the JS bundle goes stale the moment the LLM patches the source
   * on disk; the dynamic module is recompiled fresh from disk every reload.
   */
  forceDynamic?: boolean;
}) {
  const playerRef = useRef<PlayerRef>(null);

  const pxW = Math.max(2, Math.round((overlay.width / 100) * outputWidth));
  const pxH = Math.max(2, Math.round((overlay.height / 100) * outputHeight));
  const durationInFrames = overlayDurationFrames(overlay, fps);

  const inputProps = useMemo(() => {
    const raw =
      typeof overlay.properties === "string"
        ? safeJson(overlay.properties)
        : overlay.properties ?? {};
    return {
      component: overlay.component ?? "",
      props: resolveClientProps(overlay.component ?? null, raw, overlay.updatedAt),
      // Picked up by ClientInfographicFrame to drive cache-busting and to
      // skip the bundled registry when the caller knows it's stale.
      __cacheBust: cacheBust ?? 0,
      __forceDynamic: !!forceDynamic,
    };
  }, [overlay.component, overlay.properties, overlay.updatedAt, cacheBust, forceDynamic]);

  const targetFrame = Math.max(
    0,
    Math.min(
      durationInFrames - 1,
      Math.round((currentTime - overlay.startTime) * fps),
    ),
  );

  // Sync play/pause edges and explicit scrubs. During play we only seek on
  // the play edge and when seekVersion bumps — the Player's own clock drives
  // frames in between so animation runs at composition fps, not transport fps.
  useEffect(() => {
    const p = playerRef.current;
    if (!p) return;
    p.seekTo(targetFrame);
    if (isPlaying) p.play();
    else p.pause();
    // targetFrame is intentionally omitted — we don't want to re-seek every
    // transport tick during playback.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, seekVersion]);

  // While paused, follow currentTime so scrubbing and programmatic seeks
  // stay frame-accurate. During playback the Player drives itself.
  useEffect(() => {
    if (isPlaying) return;
    const p = playerRef.current;
    if (!p) return;
    p.seekTo(targetFrame);
  }, [isPlaying, targetFrame]);

  return (
    <Player
      ref={playerRef}
      component={ClientInfographicFrame}
      compositionWidth={pxW}
      compositionHeight={pxH}
      durationInFrames={durationInFrames}
      fps={fps}
      inputProps={inputProps}
      controls={false}
      loop={false}
      clickToPlay={false}
      doubleClickToFullscreen={false}
      spaceKeyToPlayOrPause={false}
      style={{ width: "100%", height: "100%", pointerEvents: "none" }}
    />
  );
}

function safeJson(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

/**
 * Client-side prop transforms. Image overlays store filePath relative to the
 * uploads dir; the Remotion Player running in the browser needs a full HTTP
 * URL. Do the resolution here so component code stays pure.
 *
 * `version` (overlay.updatedAt) is appended as ?v= so that an in-place asset
 * regeneration — which overwrites the same path — busts the browser cache.
 */
function resolveClientProps(
  componentId: string | null,
  raw: Record<string, unknown>,
  version?: string | null,
): Record<string, unknown> {
  if (componentId === "image.basic") {
    const src = (raw.src as string) || (raw.filePath as string) || "";
    if (!src) return { ...raw, src: "" };
    const base = api.mediaUrl(src);
    const versioned = version ? `${base}${base.includes("?") ? "&" : "?"}v=${encodeURIComponent(version)}` : base;
    return { ...raw, src: versioned };
  }
  return raw;
}

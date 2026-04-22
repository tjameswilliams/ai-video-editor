import { useEffect, useMemo, useRef } from "react";
import { Player, type PlayerRef } from "@remotion/player";
import { InfographicFrame } from "infographics/Composition";
import { getComponent } from "infographics/registry";
import { overlayDurationFrames } from "infographics/timing";
import { api } from "../../api/client";
import type { Overlay } from "../../types";

/**
 * Renders a single overlay using @remotion/player. The Player's composition
 * is sized to the overlay's pixel footprint in the project's output
 * resolution, so font sizes defined at that resolution render correctly;
 * the outer div scales the Player into the preview container via CSS.
 *
 * Playback is controlled by the parent's currentTime — we pause the Player
 * and call seekTo() on every tick so scrubbing and play are both reactive
 * to the transport store instead of the Player's internal clock. Using
 * seekTo (rather than a remount via `key`) avoids component re-initialization
 * and lets enter/exit animations remain frame-accurate during scrubbing.
 */
export function InfographicLayer({
  overlay,
  currentTime,
  outputWidth,
  outputHeight,
  fps,
}: {
  overlay: Overlay;
  currentTime: number;
  outputWidth: number;
  outputHeight: number;
  fps: number;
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
      props: resolveClientProps(overlay.component ?? null, raw),
    };
  }, [overlay.component, overlay.properties]);

  // LLM-authored components may be missing from the client bundle — the
  // server regenerates customRegistry.generated.ts at runtime, but a
  // packaged Electron build's client was frozen before this component
  // existed. Fall back to the server-rendered smoke PNG as a poster so
  // the editor shows *something* instead of the red error frame.
  const isCustom = (overlay.component ?? "").startsWith("custom.");
  const hasBundledComponent = isCustom
    ? Boolean(getComponent(overlay.component ?? ""))
    : true;
  if (isCustom && !hasBundledComponent) {
    const hash = (overlay.component ?? "").slice("custom.".length);
    return (
      <img
        src={`/api/custom-components/${hash}/preview`}
        alt="custom component preview"
        style={{
          width: "100%",
          height: "100%",
          objectFit: "contain",
          pointerEvents: "none",
        }}
      />
    );
  }

  useEffect(() => {
    const p = playerRef.current;
    if (!p) return;
    const target = Math.max(
      0,
      Math.min(
        durationInFrames - 1,
        Math.round((currentTime - overlay.startTime) * fps),
      ),
    );
    p.pause();
    p.seekTo(target);
  }, [currentTime, overlay.startTime, durationInFrames, fps]);

  return (
    <Player
      ref={playerRef}
      component={InfographicFrame}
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
 */
function resolveClientProps(
  componentId: string | null,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  if (componentId === "image.basic") {
    const src = (raw.src as string) || (raw.filePath as string) || "";
    return { ...raw, src: src ? api.mediaUrl(src) : "" };
  }
  return raw;
}

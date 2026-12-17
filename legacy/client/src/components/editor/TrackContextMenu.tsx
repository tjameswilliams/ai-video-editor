import { useEffect, useState } from "react";
import { useStore } from "../../store";
import { useMenuPosition } from "../../lib/useMenuPosition";
import { BACKDROP_PRESETS } from "infographics/backdrop";
import { EffectsPanel } from "./EffectsPanel";
import { parseResolution, exceedsResolution } from "../../lib/projectPresets";
import { coverCanvasBox, fitCanvasBox } from "../../lib/canvasFrameFit";
import type { Track } from "../../types";

/**
 * Right-click menu for a track header. Exposes track-level modifiers that
 * previously had no UI surface: mute/solo, hide/show, lock, rename, delete,
 * and the new per-track backdrop effect (with intensity + tint color for the
 * "tint" preset).
 *
 * The menu positions itself at (x, y) and closes on outside click / Escape.
 */
export function TrackContextMenu({
  track,
  x,
  y,
  onClose,
  onRequestRename,
  onRequestDelete,
}: {
  track: Track;
  x: number;
  y: number;
  onClose: () => void;
  onRequestRename: () => void;
  onRequestDelete: () => void;
}) {
  const updateTrack = useStore((s) => s.updateTrack);
  const updateClip = useStore((s) => s.updateClip);
  const closeTrackGaps = useStore((s) => s.closeTrackGaps);
  const project = useStore((s) => s.project);
  const downsampleTrack = useStore((s) => s.downsampleTrack);
  const isDownsampling = useStore((s) => s.downsamplingTrackIds.includes(track.id));
  const { ref, style } = useMenuPosition<HTMLDivElement>(x, y);
  const [showBackdrop, setShowBackdrop] = useState(false);
  const [showEffects, setShowEffects] = useState(false);
  const addEffectWindow = useStore((s) => s.addEffectWindow);
  const updateEffectWindow = useStore((s) => s.updateEffectWindow);
  const deleteEffectWindow = useStore((s) => s.deleteEffectWindow);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const effect = (track.backdropEffect ?? "none") as string;
  const intensity = track.backdropIntensity ?? 0.5;
  const color = track.backdropColor ?? "#000000";

  const toggle = (field: keyof Track, cur: number | null | undefined) => {
    updateTrack(track.id, { [field]: cur ? 0 : 1 } as Partial<Track>);
  };

  const canHaveBackdrop = track.type === "video";

  // Video clips that carry source dimensions can be auto-cropped to fill the
  // project frame. (Audio clips and clips with unknown dimensions are skipped.)
  const croppableClips = (track.clips || []).filter(
    (c) => c.type === "video" && c.width && c.height
  );
  const canCrop = track.type === "video" && croppableClips.length > 0;

  // Clips whose source file is larger than the project's target resolution
  // (orientation-aware: portrait clips compare against the swapped box).
  // Downsampling re-encodes those files in place so heavy 4K/phone footage
  // can be shrunk once, up front, before VL analysis or editing.
  const projectRes = parseResolution(project?.resolution);
  const oversizedClips = croppableClips.filter((c) =>
    exceedsResolution({ width: c.width as number, height: c.height as number }, projectRes)
  );
  const canDownsample = track.type === "video" && oversizedClips.length > 0;

  const runDownsampleTrack = () => {
    downsampleTrack(track.id, projectRes.width, projectRes.height)
      .catch((e) => console.error("[downsample] track failed", e));
    onClose();
  };

  // "Crop to fill (center)" - scale each clip's source so it COVERS the project
  // frame, centered, letting the overflow clip at the frame edges. This reuses
  // the canvas position/size system: the preview and the FFmpeg export filter
  // both already honor canvasX/Y/Width/Height, so the crop survives to render.
  // For a wide (16:9) source in a portrait (9:16) frame, this yields a centered
  // vertical slice at full source quality (a single resample, no double-scale).
  const cropToFill = async () => {
    for (const c of croppableClips) {
      const box = coverCanvasBox(c, projectRes.width, projectRes.height);
      if (box) await updateClip(c.id, box);
    }
    onClose();
  };

  // "Shrink to fit" - the inverse: scale each clip so it is fully visible
  // inside the project frame at max size, aspect preserved. A vertical phone
  // clip on a horizontal project shrinks to full height, pillarboxed, so the
  // whole screen shows in preview and export instead of cropping.
  const shrinkToFit = async () => {
    for (const c of croppableClips) {
      const box = fitCanvasBox(c, projectRes.width, projectRes.height);
      if (box) await updateClip(c.id, box);
    }
    onClose();
  };

  // Restore every video clip on the track to fit-the-whole-frame defaults.
  const resetCrop = async () => {
    for (const c of (track.clips || []).filter((c) => c.type === "video")) {
      await updateClip(c.id, {
        canvasX: 50,
        canvasY: 50,
        canvasWidth: 100,
        canvasHeight: 100,
      });
    }
    onClose();
  };

  return (
    <div
      ref={ref}
      className="fixed z-50 min-w-[200px] bg-zinc-900 border border-zinc-700 rounded shadow-xl py-1 text-xs text-zinc-200"
      style={style}
      onClick={(e) => e.stopPropagation()}
    >
      <MenuItem
        label={track.muted ? "Unmute track" : "Mute track"}
        shortcut="M"
        onClick={() => { toggle("muted", track.muted); onClose(); }}
      />
      <MenuItem
        label={track.solo ? "Unsolo" : "Solo track"}
        shortcut="S"
        onClick={() => { toggle("solo", track.solo); onClose(); }}
      />
      <MenuItem
        label={track.visible ? "Hide track" : "Show track"}
        shortcut="H"
        onClick={() => { toggle("visible", track.visible ? 1 : 0); onClose(); }}
      />
      <MenuItem
        label={track.locked ? "Unlock track" : "Lock track"}
        shortcut="L"
        onClick={() => { toggle("locked", track.locked); onClose(); }}
      />

      {track.type === "video" && (
        <MenuItem
          label={track.reactionSource ? "Remove from reaction sources" : "Use as reaction source"}
          trailing={track.reactionSource ? <span className="text-blue-400">✓</span> : undefined}
          onClick={() => { toggle("reactionSource", track.reactionSource); onClose(); }}
        />
      )}

      <Divider />

      <VolumeRow track={track} />

      {canHaveBackdrop && (
        <>
          <Divider />
          <MenuItem
            label="Backdrop effect…"
            trailing={<span className="text-zinc-500">{effect}</span>}
            onClick={() => setShowBackdrop((v) => !v)}
          />
          {showBackdrop && (
            <div className="px-2 py-1.5 bg-zinc-950 border-t border-b border-zinc-800">
              <div className="grid grid-cols-3 gap-1 mb-1.5">
                {BACKDROP_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    className={`text-[10px] px-1.5 py-1 rounded ${
                      effect === p.id
                        ? "bg-blue-600 text-white"
                        : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
                    }`}
                    title={p.description}
                    onClick={() => updateTrack(track.id, { backdropEffect: p.id })}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-1 mb-1">
                <span className="text-[10px] text-zinc-400 w-16">Intensity</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={intensity}
                  onChange={(e) =>
                    updateTrack(track.id, { backdropIntensity: Number(e.target.value) })
                  }
                  className="flex-1 accent-blue-500"
                />
                <span className="text-[10px] text-zinc-500 w-7 text-right">
                  {(intensity * 100).toFixed(0)}%
                </span>
              </label>
              {effect === "tint" && (
                <label className="flex items-center gap-1">
                  <span className="text-[10px] text-zinc-400 w-16">Tint</span>
                  <input
                    type="color"
                    value={color.slice(0, 7)}
                    onChange={(e) => updateTrack(track.id, { backdropColor: e.target.value })}
                    className="w-6 h-6 bg-zinc-900 border border-zinc-800 rounded"
                  />
                  <input
                    type="text"
                    value={color}
                    onChange={(e) => updateTrack(track.id, { backdropColor: e.target.value })}
                    className="flex-1 bg-zinc-900 border border-zinc-800 rounded px-1 py-0.5 text-[10px] font-mono"
                  />
                </label>
              )}
            </div>
          )}
        </>
      )}

      {canHaveBackdrop && (
        <>
          <Divider />
          <MenuItem
            label="Effects…"
            trailing={<span className="text-zinc-500">{trackEffectSummary(track)}</span>}
            onClick={() => setShowEffects((v) => !v)}
          />
          {showEffects && (
            <div className="px-2 py-1.5 bg-zinc-950 border-t border-b border-zinc-800 w-72">
              <EffectsPanel
                values={track}
                onChange={(patch) => updateTrack(track.id, patch)}
                compact
                timing={{
                  windows: track.effectWindows ?? [],
                  timeBase: "timeline",
                  defaultSpan: { start: 0, end: Math.max(0.5, Math.round(trackEndTime(track) * 100) / 100) },
                  onAdd: (effect, span) => addEffectWindow({ trackId: track.id }, { effect, startTime: span.start, endTime: span.end }),
                  onUpdate: (id, patch) => updateEffectWindow(id, patch),
                  onDelete: (id) => deleteEffectWindow(id),
                }}
              />
            </div>
          )}
        </>
      )}

      {(track.clips || []).length >= 2 && (
        <>
          <Divider />
          <MenuItem
            label="Align clips end to end"
            trailing={<span className="text-zinc-500">close gaps</span>}
            onClick={() => {
              closeTrackGaps(track.id).catch((e) => console.error("[close-gaps] failed", e));
              onClose();
            }}
          />
        </>
      )}

      {canCrop && (
        <>
          <Divider />
          <MenuItem label="Shrink to fit frame" onClick={shrinkToFit} />
          <MenuItem label="Crop to fill frame (center)" onClick={cropToFill} />
          <MenuItem label="Reset crop & position" onClick={resetCrop} />
        </>
      )}

      {canDownsample && (
        <>
          <Divider />
          <MenuItem
            label={
              isDownsampling
                ? "Downsampling..."
                : `Downsample track to ${projectRes.width}x${projectRes.height}`
            }
            trailing={
              <span className="text-zinc-500">
                {oversizedClips.length} clip{oversizedClips.length === 1 ? "" : "s"}
              </span>
            }
            onClick={isDownsampling ? () => {} : runDownsampleTrack}
            className={isDownsampling ? "opacity-50 cursor-default" : ""}
          />
        </>
      )}

      <Divider />

      <MenuItem label="Rename…" onClick={() => { onRequestRename(); onClose(); }} />
      <MenuItem
        label="Delete track"
        className="text-red-400 hover:bg-red-500/10"
        onClick={() => { onRequestDelete(); onClose(); }}
      />
    </div>
  );
}

function MenuItem({
  label, shortcut, trailing, onClick, className,
}: {
  label: string;
  shortcut?: string;
  trailing?: React.ReactNode;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      className={`w-full text-left flex items-center gap-3 px-3 py-1.5 hover:bg-zinc-800 ${className ?? ""}`}
      onClick={onClick}
    >
      <span className="flex-1">{label}</span>
      {trailing}
      {shortcut && <span className="text-[10px] text-zinc-500">{shortcut}</span>}
    </button>
  );
}

function Divider() {
  return <div className="my-1 border-t border-zinc-800" />;
}

function VolumeRow({ track }: { track: Track }) {
  const updateTrack = useStore((s) => s.updateTrack);
  const volume = track.volume ?? 1;
  // Graphics tracks don't have a meaningful volume; still show but disabled.
  const disabled = track.type === "graphics";
  return (
    <div className="px-3 py-1.5 flex items-center gap-2">
      <span className="text-[10px] text-zinc-500 w-14">Volume</span>
      <input
        type="range"
        min={0}
        max={2}
        step={0.05}
        value={volume}
        disabled={disabled}
        onChange={(e) => updateTrack(track.id, { volume: Number(e.target.value) })}
        className="flex-1 accent-blue-500 disabled:opacity-30"
      />
      <span className="text-[10px] text-zinc-500 w-8 text-right">
        {(volume * 100).toFixed(0)}%
      </span>
    </div>
  );
}

/** Short readout of which effects a track applies, for the menu row. */
function trackEffectSummary(track: Track): string {
  const on: string[] = [];
  if (track.chromaKeyEnabled) on.push("key");
  if (track.ccEnabled) on.push("color");
  if (track.lookPreset && track.lookPreset !== "none") on.push("look");
  if (track.duotoneEnabled) on.push("duotone");
  if ((track.posterizeLevels ?? 0) >= 2) on.push("poster");
  if (track.halftoneEnabled) on.push("halftone");
  if (track.regionEnabled) on.push("region");
  if (track.compressionEnabled) on.push("compression");
  if (track.glitchEnabled) on.push("glitch");
  if ((track.chromaticAberration ?? 0) > 0) on.push("CA");
  if (track.vhsEnabled) on.push("VHS");
  if (track.filmEnabled) on.push("film");
  if (track.crtEnabled) on.push("CRT");
  if ((track.motionShake ?? 0) > 0 || (track.motionPulse ?? 0) > 0) on.push("motion");
  if ((track.letterboxRatio ?? 0) > 0) on.push("bars");
  return on.length ? on.join(" + ") : "none";
}

/** Timeline second at which the track's last clip ends (constant speed). */
function trackEndTime(track: Track): number {
  let end = 0;
  for (const c of track.clips || []) {
    const rawDur = (c.trimEnd || c.duration || 0) - (c.trimStart || 0);
    end = Math.max(end, (c.offset || 0) + rawDur / (c.speed || 1));
  }
  return end;
}

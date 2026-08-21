import { useEffect, useState } from "react";
import { useStore } from "../../store";
import { useBackdropDismiss } from "../../lib/useBackdropDismiss";
import {
  RESOLUTION_PRESETS,
  parseResolution,
  isValidResolution,
  exceedsResolution,
  fitBoxFor,
} from "../../lib/projectPresets";
import type { Clip } from "../../types";

/**
 * Pick a target resolution to downsample a clip's source file to. Defaults to
 * the project resolution, offers the standard presets, and takes a custom
 * WxH. The re-encode preserves aspect ratio (fit-within, orientation-aware)
 * and never upscales; it rewrites the source file in place, so every clip
 * sharing that file is affected.
 */
export function DownsampleDialog({ clip, onClose }: { clip: Clip; onClose: () => void }) {
  const project = useStore((s) => s.project);
  const downsampleClip = useStore((s) => s.downsampleClip);
  const busy = useStore((s) => s.downsamplingClipIds.includes(clip.id));
  const [error, setError] = useState<string | null>(null);

  const projectRes = project?.resolution || "1920x1080";
  const [selection, setSelection] = useState(projectRes);
  const [customRes, setCustomRes] = useState("");

  const isCustom = selection === "__custom__";
  const chosen = isCustom ? customRes.trim() : selection;
  const validChosen = isValidResolution(chosen);
  const target = validChosen ? parseResolution(chosen) : null;

  const srcW = clip.width || 0;
  const srcH = clip.height || 0;
  const wouldShrink =
    !!target && srcW > 0 && srcH > 0 && exceedsResolution({ width: srcW, height: srcH }, target);
  const box = target && srcW && srcH ? fitBoxFor({ width: srcW, height: srcH }, target) : null;

  const backdrop = useBackdropDismiss(onClose, busy);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const run = async () => {
    if (!target || !wouldShrink || busy) return;
    setError(null);
    try {
      await downsampleClip(clip.id, target.width, target.height);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Project resolution leads the list; skip a preset that duplicates it.
  const presets = RESOLUTION_PRESETS.filter((p) => p.id !== projectRes);
  const inputCls =
    "w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-[11px] text-zinc-200 focus:outline-none focus:border-zinc-500";

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" {...backdrop}>
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg w-[340px] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="text-sm font-semibold text-zinc-200 mb-1">Downsample Clip</h2>
        <p className="text-[10px] text-zinc-500 mb-4">
          Source: {srcW}x{srcH} ({clip.fileName})
        </p>

        <div className="space-y-3">
          <div>
            <label className="text-[10px] text-zinc-500 block mb-1">Target resolution</label>
            <select
              value={selection}
              onChange={(e) => {
                setSelection(e.target.value);
                if (e.target.value !== "__custom__") setCustomRes("");
              }}
              className={inputCls}
            >
              <option value={projectRes}>Project · {projectRes}</option>
              {presets.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
              <option value="__custom__">Custom...</option>
            </select>
            {isCustom && (
              <input
                type="text"
                value={customRes}
                onChange={(e) => setCustomRes(e.target.value)}
                placeholder="e.g. 1280x720"
                autoFocus
                className={`${inputCls} mt-1`}
              />
            )}
          </div>

          {target && box && wouldShrink && (
            <p className="text-[10px] text-zinc-400">
              The clip will be scaled to fit {box.width}x{box.height}, keeping its aspect ratio.
            </p>
          )}
          {target && !wouldShrink && (
            <p className="text-[10px] text-amber-400">
              The source is already within this size; downsampling never upscales.
            </p>
          )}
          {isCustom && customRes.trim() !== "" && !validChosen && (
            <p className="text-[10px] text-red-400">Enter a size like 1280x720.</p>
          )}

          <p className="text-[10px] text-zinc-500">
            Re-encodes the source file in place. Every clip using this file picks up the smaller
            version. This cannot be undone.
          </p>

          {error && <p className="text-[10px] text-red-400">{error}</p>}
        </div>

        <div className="flex justify-end gap-2 mt-5">
          <button
            onClick={onClose}
            disabled={busy}
            className="text-[11px] px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={run}
            disabled={busy || !target || !wouldShrink}
            className="text-[11px] px-3 py-1.5 rounded bg-orange-600 hover:bg-orange-500 text-white disabled:opacity-50"
          >
            {busy ? "Downsampling..." : "Downsample"}
          </button>
        </div>
      </div>
    </div>
  );
}

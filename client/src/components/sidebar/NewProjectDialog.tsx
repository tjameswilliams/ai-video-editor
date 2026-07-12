import { useState, useEffect } from "react";
import { useStore } from "../../store";
import {
  RESOLUTION_PRESETS,
  FPS_PRESETS,
  DEFAULT_RESOLUTION,
  DEFAULT_FRAME_RATE,
  isValidResolution,
} from "../../lib/projectPresets";

const CUSTOM = "__custom";

export function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const createProject = useStore((s) => s.createProject);

  const [name, setName] = useState("");
  const [presetId, setPresetId] = useState<string>(DEFAULT_RESOLUTION);
  const [customW, setCustomW] = useState(1920);
  const [customH, setCustomH] = useState(1080);
  const [fps, setFps] = useState<number>(DEFAULT_FRAME_RATE);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const resolution =
    presetId === CUSTOM ? `${customW}x${customH}` : presetId;

  const canSubmit =
    name.trim().length > 0 && !submitting && isValidResolution(resolution);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      await createProject({
        name: name.trim(),
        resolution,
        frameRate: fps,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create project");
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
      onClick={onClose}
    >
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg w-[380px] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-4 pb-3 border-b border-zinc-800">
          <h2 className="text-sm font-semibold text-zinc-200">New project</h2>
        </div>

        <div className="px-5 py-4 space-y-3">
          <div>
            <label className="block text-xs text-zinc-400 mb-1">Name</label>
            <input
              autoFocus
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && canSubmit) handleSubmit();
              }}
              placeholder="My new video"
              className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs text-zinc-400 mb-1">Resolution</label>
            <select
              value={presetId}
              onChange={(e) => setPresetId(e.target.value)}
              className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
            >
              {RESOLUTION_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
              <option value={CUSTOM}>Custom…</option>
            </select>

            {presetId === CUSTOM && (
              <div className="flex items-center gap-2 mt-2">
                <input
                  type="number"
                  min={16}
                  max={7680}
                  value={customW}
                  onChange={(e) => setCustomW(parseInt(e.target.value, 10) || 0)}
                  className="w-20 bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
                />
                <span className="text-zinc-500 text-xs">×</span>
                <input
                  type="number"
                  min={16}
                  max={4320}
                  value={customH}
                  onChange={(e) => setCustomH(parseInt(e.target.value, 10) || 0)}
                  className="w-20 bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
                />
                <span className="text-zinc-500 text-[10px]">px</span>
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs text-zinc-400 mb-1">Frame rate</label>
            <select
              value={fps}
              onChange={(e) => setFps(parseFloat(e.target.value))}
              className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
            >
              {FPS_PRESETS.map((f) => (
                <option key={f} value={f}>{f} fps</option>
              ))}
            </select>
          </div>

          {error && (
            <div className="text-[10px] text-red-400">{error}</div>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-3 border-t border-zinc-800">
          <button
            onClick={onClose}
            className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300"
          >
            Cancel
          </button>
          <button
            onClick={handleSubmit}
            disabled={!canSubmit}
            className="text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? "Creating…" : "Create"}
          </button>
        </div>
      </div>
    </div>
  );
}

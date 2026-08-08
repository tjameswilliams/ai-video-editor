import { useState, useEffect, useCallback, useMemo } from "react";
import { useStore } from "../store";
import { api } from "../api/client";
import { useBackdropDismiss } from "../lib/useBackdropDismiss";
import {
  RESOLUTION_PRESETS,
  FPS_PRESETS,
  DEFAULT_RESOLUTION,
  DEFAULT_FRAME_RATE,
  isValidResolution,
} from "../lib/projectPresets";

const TABS = [
  { id: "general", label: "General" },
  { id: "toolsets", label: "Toolsets" },
] as const;

type TabId = typeof TABS[number]["id"];

const CUSTOM = "__custom";

export function ProjectSettingsModal() {
  const project = useStore((s) => s.project);
  const updateProject = useStore((s) => s.updateProject);
  const setShowProjectSettings = useStore((s) => s.setShowProjectSettings);

  const [tab, setTab] = useState<TabId>("general");
  // Reported by the General tab so a stray click outside can't discard edits.
  // (Toolsets persist on every toggle, so they're never "unsaved".)
  const [generalDirty, setGeneralDirty] = useState(false);

  const onClose = useCallback(() => setShowProjectSettings(false), [setShowProjectSettings]);
  const backdrop = useBackdropDismiss(onClose, generalDirty);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!project) {
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" {...backdrop}>
        <div className="bg-zinc-900 border border-zinc-700 rounded-lg p-5 text-xs text-zinc-400" onClick={(e) => e.stopPropagation()}>
          Open a project to manage its settings.
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" {...backdrop}>
      <div
        className="bg-zinc-900 border border-zinc-700 rounded-lg w-[440px] max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-0">
          <div className="flex items-baseline gap-2 mb-3">
            <h2 className="text-lg font-semibold text-zinc-200">Project settings</h2>
            <span className="text-[11px] text-zinc-500 truncate" title={project.name}>· {project.name}</span>
          </div>
          <div className="flex gap-1 border-b border-zinc-700">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                className={`px-3 py-1.5 text-xs rounded-t transition-colors ${
                  tab === t.id
                    ? "bg-zinc-800 text-zinc-200 border-b-2 border-blue-500"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {tab === "general" && (
            <GeneralTab
              projectId={project.id}
              initialName={project.name}
              initialDescription={project.description ?? ""}
              initialResolution={project.resolution ?? DEFAULT_RESOLUTION}
              initialFrameRate={project.frameRate ?? DEFAULT_FRAME_RATE}
              onSave={async (patch) => {
                await updateProject(project.id, patch);
              }}
              onClose={onClose}
              onDirtyChange={setGeneralDirty}
            />
          )}
          {tab === "toolsets" && <ToolsetsTab projectId={project.id} />}
        </div>
      </div>
    </div>
  );
}

function GeneralTab({
  projectId,
  initialName,
  initialDescription,
  initialResolution,
  initialFrameRate,
  onSave,
  onClose,
  onDirtyChange,
}: {
  projectId: string;
  initialName: string;
  initialDescription: string;
  initialResolution: string;
  initialFrameRate: number;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
  /** Reported upward so the modal can refuse a click-outside dismissal. */
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState(initialDescription);
  const [resolution, setResolution] = useState(initialResolution);
  const [frameRate, setFrameRate] = useState(initialFrameRate);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Re-init when switching projects without unmounting the modal.
  useEffect(() => {
    setName(initialName);
    setDescription(initialDescription);
    setResolution(initialResolution);
    setFrameRate(initialFrameRate);
    setError(null);
  }, [projectId, initialName, initialDescription, initialResolution, initialFrameRate]);

  const presetId = useMemo(() => {
    return RESOLUTION_PRESETS.some((p) => p.id === resolution) ? resolution : CUSTOM;
  }, [resolution]);

  const [customW, setCustomW] = useState(() => parseInt(resolution.split("x")[0] ?? "1920", 10) || 1920);
  const [customH, setCustomH] = useState(() => parseInt(resolution.split("x")[1] ?? "1080", 10) || 1080);

  useEffect(() => {
    if (presetId === CUSTOM) {
      const [w, h] = resolution.split("x").map((n) => parseInt(n, 10));
      if (!Number.isNaN(w)) setCustomW(w);
      if (!Number.isNaN(h)) setCustomH(h);
    }
  }, [presetId, resolution]);

  const handlePresetChange = (id: string) => {
    if (id === CUSTOM) {
      setResolution(`${customW}x${customH}`);
    } else {
      setResolution(id);
    }
  };

  const handleCustomDimChange = (w: number, h: number) => {
    setCustomW(w);
    setCustomH(h);
    setResolution(`${w}x${h}`);
  };

  const dirty =
    name.trim() !== initialName ||
    description !== initialDescription ||
    resolution !== initialResolution ||
    frameRate !== initialFrameRate;

  // Clear the flag on unmount too — switching to the Toolsets tab unmounts this
  // form, and a stale "dirty" would leave the modal impossible to click away.
  useEffect(() => {
    onDirtyChange(dirty);
    return () => onDirtyChange(false);
  }, [dirty, onDirtyChange]);

  const canSave = dirty && name.trim().length > 0 && !saving && isValidResolution(resolution);

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({
        name: name.trim(),
        description,
        resolution,
        frameRate,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save");
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <label className="block text-xs text-zinc-400 mb-1">Name</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
        />
      </div>

      <div>
        <label className="block text-xs text-zinc-400 mb-1">Description</label>
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={2}
          placeholder="Optional. Shown alongside the project."
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-y"
        />
      </div>

      <div>
        <label className="block text-xs text-zinc-400 mb-1">Resolution</label>
        <select
          value={presetId}
          onChange={(e) => handlePresetChange(e.target.value)}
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
              onChange={(e) => handleCustomDimChange(parseInt(e.target.value, 10) || 0, customH)}
              className="w-20 bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
            />
            <span className="text-zinc-500 text-xs">×</span>
            <input
              type="number"
              min={16}
              max={4320}
              value={customH}
              onChange={(e) => handleCustomDimChange(customW, parseInt(e.target.value, 10) || 0)}
              className="w-20 bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
            />
            <span className="text-zinc-500 text-[10px]">px</span>
          </div>
        )}

        <p className="text-[10px] text-zinc-500 mt-1">
          The agent uses this to size overlays and pick generator dimensions. Changing it does not re-render existing clips.
        </p>
      </div>

      <div>
        <label className="block text-xs text-zinc-400 mb-1">Frame rate</label>
        <select
          value={frameRate}
          onChange={(e) => setFrameRate(parseFloat(e.target.value))}
          className="w-full bg-zinc-800 text-zinc-200 text-xs px-2 py-1.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
        >
          {FPS_PRESETS.map((f) => (
            <option key={f} value={f}>{f} fps</option>
          ))}
        </select>
      </div>

      {error && <div className="text-[10px] text-red-400">{error}</div>}

      <div className="flex justify-end gap-2 pt-2">
        <button
          onClick={onClose}
          className="text-xs px-3 py-1.5 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-300"
        >
          Cancel
        </button>
        <button
          onClick={handleSave}
          disabled={!canSave}
          className="text-xs px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}

interface ToolBucketView {
  id: string;
  label: string;
  description: string;
  alwaysOn: boolean;
  toolCount: number;
  enabled: boolean;
}

function ToolsetsTab({ projectId }: { projectId: string }) {
  const [buckets, setBuckets] = useState<ToolBucketView[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLoading(true);
    api.getProjectToolsets(projectId)
      .then((res) => setBuckets(res.buckets))
      .catch(() => setBuckets([]))
      .finally(() => setLoading(false));
  }, [projectId]);

  const persist = useCallback(async (next: ToolBucketView[]) => {
    setSaving(true);
    try {
      const disabledIds = next.filter((b) => !b.alwaysOn && !b.enabled).map((b) => b.id);
      await api.setProjectToolsets(projectId, disabledIds);
    } finally {
      setSaving(false);
    }
  }, [projectId]);

  const toggle = (id: string) => {
    setBuckets((prev) => {
      const next = prev.map((b) => (b.id === id && !b.alwaysOn ? { ...b, enabled: !b.enabled } : b));
      void persist(next);
      return next;
    });
  };

  const enabledCount = buckets.filter((b) => b.enabled).length;
  const enabledTools = buckets.filter((b) => b.enabled).reduce((sum, b) => sum + b.toolCount, 0);
  const totalTools = buckets.reduce((sum, b) => sum + b.toolCount, 0);

  return (
    <div className="space-y-3">
      <p className="text-[10px] text-zinc-500">
        Pick which tools the agent sees in this project. Disabled toolsets are stripped from the model's tool list — fewer tools means tighter focus and lower per-turn token cost. Always-on toolsets are required for the agent to function.
      </p>
      <div className="flex items-center justify-between text-[10px] text-zinc-500">
        <span>
          {loading ? "Loading…" : `${enabledCount}/${buckets.length} toolsets · ${enabledTools}/${totalTools} tools`}
        </span>
        {saving && <span className="text-blue-400">Saving…</span>}
      </div>
      <div className="space-y-1.5">
        {buckets.map((b) => (
          <label
            key={b.id}
            className={`flex items-start gap-2 p-2 rounded border ${
              b.enabled ? "border-zinc-700 bg-zinc-800/40" : "border-zinc-800 bg-zinc-900/40 opacity-60"
            } ${b.alwaysOn ? "cursor-not-allowed" : "cursor-pointer hover:border-zinc-600"}`}
          >
            <input
              type="checkbox"
              checked={b.enabled}
              disabled={b.alwaysOn}
              onChange={() => toggle(b.id)}
              className="mt-0.5"
            />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-xs text-zinc-200">{b.label}</span>
                <span className="text-[9px] text-zinc-500">{b.toolCount} tool{b.toolCount === 1 ? "" : "s"}</span>
                {b.alwaysOn && (
                  <span className="text-[9px] px-1 py-0.5 rounded bg-zinc-700 text-zinc-400">always on</span>
                )}
              </div>
              <p className="text-[10px] text-zinc-500 mt-0.5">{b.description}</p>
            </div>
          </label>
        ))}
      </div>
    </div>
  );
}

import { useState } from "react";
import { useStore } from "../store";
import { useBackdropDismiss } from "../lib/useBackdropDismiss";

const RESOLUTIONS = [
  { label: "1920x1080 (1080p)", value: "1920x1080" },
  { label: "1280x720 (720p)", value: "1280x720" },
  { label: "3840x2160 (4K)", value: "3840x2160" },
  { label: "1080x1080 (Square)", value: "1080x1080" },
  { label: "1080x1920 (Portrait)", value: "1080x1920" },
  { label: "1280x1280 (Square HD)", value: "1280x1280" },
];

const FORMATS = [
  { label: "MP4 (H.264)", value: "mp4" },
  { label: "MOV (QuickTime)", value: "mov" },
  { label: "WebM (VP9)", value: "webm" },
  { label: "MKV (Matroska)", value: "mkv" },
];

const QUALITIES = [
  { label: "High (CRF 18)", value: "high" },
  { label: "Medium (CRF 23)", value: "medium" },
  { label: "Low (CRF 28)", value: "low" },
];

export function ExportDialog() {
  const project = useStore((s) => s.project);
  const exportProject = useStore((s) => s.exportProject);
  const setShowExportDialog = useStore((s) => s.setShowExportDialog);
  const updateProject = useStore((s) => s.updateProject);

  const projectRes = project?.resolution || "1920x1080";
  const [resolution, setResolution] = useState(projectRes);
  const [customRes, setCustomRes] = useState("");
  const [format, setFormat] = useState("mp4");
  const [quality, setQuality] = useState("medium");
  const [saveAsDefault, setSaveAsDefault] = useState(false);

  const isCustom = !RESOLUTIONS.some((r) => r.value === resolution);

  const handleExport = async () => {
    const res = isCustom ? customRes || resolution : resolution;
    if (saveAsDefault && project && res !== projectRes) {
      await updateProject(project.id, { resolution: res });
    }
    setShowExportDialog(false);
    exportProject({ format, quality, resolution: res });
  };

  const inputCls = "w-full bg-zinc-800 border border-zinc-700 rounded px-2 py-1.5 text-[11px] text-zinc-200 focus:outline-none focus:border-zinc-500";

  // Once the export has been configured away from its defaults, only Cancel
  // throws that away - a mouse release outside the dialog must not.
  const touched =
    resolution !== projectRes ||
    customRes !== "" ||
    format !== "mp4" ||
    quality !== "medium" ||
    saveAsDefault;
  const backdrop = useBackdropDismiss(() => setShowExportDialog(false), touched);

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50" {...backdrop}>
      <div className="bg-zinc-900 border border-zinc-700 rounded-lg w-[340px] p-5" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-sm font-semibold text-zinc-200 mb-4">Export Settings</h2>

        <div className="space-y-3">
          <div>
            <label className="text-[10px] text-zinc-500 block mb-1">Resolution</label>
            <select
              value={isCustom ? "__custom__" : resolution}
              onChange={(e) => {
                if (e.target.value === "__custom__") {
                  setResolution("__custom__");
                  setCustomRes("");
                } else {
                  setResolution(e.target.value);
                }
              }}
              className={inputCls}
            >
              {RESOLUTIONS.map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
              <option value="__custom__">Custom...</option>
            </select>
            {(resolution === "__custom__" || isCustom) && (
              <input
                type="text"
                value={customRes}
                onChange={(e) => setCustomRes(e.target.value)}
                placeholder="e.g. 1440x900"
                className={`${inputCls} mt-1`}
              />
            )}
          </div>

          <div>
            <label className="text-[10px] text-zinc-500 block mb-1">Format</label>
            <select value={format} onChange={(e) => setFormat(e.target.value)} className={inputCls}>
              {FORMATS.map((f) => (
                <option key={f.value} value={f.value}>{f.label}</option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-[10px] text-zinc-500 block mb-1">Quality</label>
            <select value={quality} onChange={(e) => setQuality(e.target.value)} className={inputCls}>
              {QUALITIES.map((q) => (
                <option key={q.value} value={q.value}>{q.label}</option>
              ))}
            </select>
          </div>

          {resolution !== projectRes && (
            <label className="flex items-center gap-2 text-[10px] text-zinc-400 cursor-pointer">
              <input
                type="checkbox"
                checked={saveAsDefault}
                onChange={(e) => setSaveAsDefault(e.target.checked)}
                className="rounded border-zinc-600"
              />
              Save as project default
            </label>
          )}
        </div>

        <div className="flex justify-end gap-2 mt-5">
          <button
            onClick={() => setShowExportDialog(false)}
            className="text-[11px] px-3 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
          >
            Cancel
          </button>
          <button
            onClick={handleExport}
            className="text-[11px] px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white"
          >
            Export
          </button>
        </div>
      </div>
    </div>
  );
}

import { useState, useRef, useEffect } from "react";
import { api } from "../api/client";
import { useStore } from "../store";

type Check = { ok: boolean; detail: string; ms: number };

const CHECK_LABELS: Record<string, string> = {
  llm: "AI model",
  stt: "Speech-to-text",
  comfyui: "ComfyUI",
  ffmpeg: "Video engine (FFmpeg)",
  ffprobe: "Media probe (ffprobe)",
  chrome: "Graphics renderer",
  ytdlp: "Web video downloader",
  websearch: "Web search",
};

/**
 * Health-check button for the top bar. On demand only - the LLM check makes
 * a real (one-token) model call, so nothing polls in the background; the
 * user clicks the stethoscope when something feels off, gets a per-dependency
 * verdict in plain language, and can jump straight into Settings.
 */
export function PreflightStatus() {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [checks, setChecks] = useState<Record<string, Check> | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const setShowSettings = useStore((s) => s.setShowSettings);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const run = async () => {
    setRunning(true);
    try {
      const res = await api.preflight();
      setChecks(res.checks);
    } catch (e) {
      setChecks({
        server: { ok: false, detail: e instanceof Error ? e.message : String(e), ms: 0 },
      });
    } finally {
      setRunning(false);
    }
  };

  const summaryOk = checks ? Object.values(checks).every((c) => c.ok) : null;

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !checks) run();
        }}
        title="System health check"
        className="w-7 h-7 rounded flex items-center justify-center text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800"
      >
        <span
          className={`inline-block w-2 h-2 rounded-full ${
            summaryOk === null ? "bg-zinc-500" : summaryOk ? "bg-green-500" : "bg-amber-500"
          }`}
        />
      </button>

      {open && (
        <div className="absolute right-0 top-8 z-50 w-80 bg-zinc-900 border border-zinc-700 rounded-lg shadow-xl p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-medium text-zinc-200">System health</span>
            <button
              onClick={run}
              disabled={running}
              className="text-[10px] text-blue-400 hover:text-blue-300 disabled:opacity-50"
            >
              {running ? "Checking…" : "Re-check"}
            </button>
          </div>

          {!checks && running && <p className="text-[11px] text-zinc-500">Running checks…</p>}

          {checks && (
            <div className="space-y-1.5 max-h-80 overflow-y-auto">
              {Object.entries(checks).map(([name, c]) => (
                <div key={name} className="flex gap-2 items-start">
                  <span
                    className={`mt-1 inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                      c.ok ? "bg-green-500" : "bg-amber-500"
                    }`}
                  />
                  <div className="min-w-0">
                    <span className="text-[11px] text-zinc-300">{CHECK_LABELS[name] ?? name}</span>
                    <p className="text-[10px] text-zinc-500 leading-snug">{c.detail}</p>
                  </div>
                </div>
              ))}
            </div>
          )}

          <button
            onClick={() => {
              setOpen(false);
              setShowSettings(true);
            }}
            className="mt-2 w-full text-[11px] px-2 py-1.5 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300"
          >
            Open Settings
          </button>
        </div>
      )}
    </div>
  );
}

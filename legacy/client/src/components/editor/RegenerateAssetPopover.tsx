import { useEffect, useState } from "react";
import { useStore } from "../../store";
import { api } from "../../api/client";
import type { AssetProvenance } from "../../types";

/**
 * Inline editor for an asset's prompt/seed/params, with a Regenerate button
 * that overwrites the asset's file in place. Shown on the focused timeline
 * clip or image overlay when its underlying asset was AI-generated.
 *
 * After a successful regenerate the project tracks are reloaded so the
 * timeline picks up new dimensions/duration; cache busting on the file URL
 * is handled by VideoPreview/InfographicLayer reading `asset.updatedAt`.
 */
export function RegenerateAssetPopover({
  provenance,
  onRegenerated,
}: {
  provenance: AssetProvenance;
  onRegenerated?: () => void;
}) {
  const projectId = useStore((s) => s.project?.id);
  const loadTracks = useStore((s) => s.loadTracks);
  const loadAssets = useStore((s) => s.loadAssets);

  const [prompt, setPrompt] = useState(provenance.prompt ?? "");
  const [negativePrompt, setNegativePrompt] = useState(provenance.negativePrompt ?? "");
  const [seedStr, setSeedStr] = useState(
    provenance.seed !== null && provenance.seed !== undefined ? String(provenance.seed) : "",
  );
  // CFG lives in the params bag (under key "cfg") rather than as a top-level
  // override, so it persists into the asset's generationParams alongside
  // width/height/etc. and re-shows on the next regen.
  const [cfgStr, setCfgStr] = useState(() => {
    const stored = provenance.generationParams?.cfg;
    return typeof stored === "number" ? String(stored) : "";
  });
  const [paramsText, setParamsText] = useState(
    provenance.generationParams ? JSON.stringify(provenance.generationParams, null, 2) : "",
  );
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Repopulate fields when the focused asset changes (selection switched).
  useEffect(() => {
    setPrompt(provenance.prompt ?? "");
    setNegativePrompt(provenance.negativePrompt ?? "");
    setSeedStr(provenance.seed !== null && provenance.seed !== undefined ? String(provenance.seed) : "");
    const storedCfg = provenance.generationParams?.cfg;
    setCfgStr(typeof storedCfg === "number" ? String(storedCfg) : "");
    setParamsText(provenance.generationParams ? JSON.stringify(provenance.generationParams, null, 2) : "");
    setError(null);
  }, [provenance.assetId, provenance.updatedAt, provenance.prompt, provenance.negativePrompt, provenance.seed, provenance.generationParams]);

  const submit = async () => {
    if (!projectId) return;
    setError(null);
    let parsedParams: Record<string, unknown> | undefined;
    if (showAdvanced && paramsText.trim()) {
      try {
        const v = JSON.parse(paramsText);
        if (v && typeof v === "object" && !Array.isArray(v)) parsedParams = v;
        else throw new Error("Params must be a JSON object");
      } catch (err) {
        setError(`Params JSON invalid: ${(err as Error).message}`);
        return;
      }
    }
    const seed = seedStr.trim() ? Number(seedStr) : undefined;
    if (seedStr.trim() && Number.isNaN(seed!)) {
      setError("Seed must be a number (or empty for a fresh roll)");
      return;
    }
    // Fold the dedicated CFG field into the params override. Empty input means
    // "don't override" - the workflow's stored defaultCfg (or whatever's in
    // generationParams already) wins. The dedicated field takes precedence
    // over any cfg value typed into the JSON params box, since this is the
    // more visible control.
    if (cfgStr.trim()) {
      const cfg = Number(cfgStr);
      if (Number.isNaN(cfg)) {
        setError("CFG must be a number");
        return;
      }
      parsedParams = { ...(parsedParams ?? {}), cfg };
    }
    setBusy(true);
    try {
      await api.regenerateAsset(provenance.assetId, {
        projectId,
        prompt: prompt.trim() ? prompt : undefined,
        negativePrompt: negativePrompt.trim() ? negativePrompt : undefined,
        seed,
        params: parsedParams,
      });
      // Refresh tracks (clip metadata may shift) and assets list.
      await Promise.all([loadTracks(), loadAssets()]);
      onRegenerated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 pt-2 border-t border-zinc-800 text-[10px]">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[10px] font-semibold text-zinc-400">
          Regenerate ({provenance.generationTool})
        </span>
        {provenance.workflowName && (
          <span className="text-[9px] text-zinc-500 truncate ml-2">
            via {provenance.workflowName}
          </span>
        )}
      </div>

      <label className="flex flex-col mb-1.5">
        <span className="text-zinc-500 mb-0.5">Prompt</span>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          rows={3}
          className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-1 font-mono text-[10px]"
          placeholder="(no prompt stored - type one to override)"
        />
      </label>

      <button
        onClick={() => setShowAdvanced((v) => !v)}
        className="text-[9px] text-zinc-500 hover:text-zinc-300 mb-1"
      >
        {showAdvanced ? "− Advanced" : "+ Advanced (negative, seed, params)"}
      </button>

      {showAdvanced && (
        <div className="flex flex-col gap-1.5 mb-1.5">
          <label className="flex flex-col">
            <span className="text-zinc-500 mb-0.5">Negative prompt</span>
            <textarea
              value={negativePrompt}
              onChange={(e) => setNegativePrompt(e.target.value)}
              rows={2}
              className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-1 font-mono text-[10px]"
            />
          </label>
          <label className="flex flex-col">
            <span className="text-zinc-500 mb-0.5">Seed (empty = fresh roll)</span>
            <input
              type="text"
              value={seedStr}
              onChange={(e) => setSeedStr(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5"
              placeholder="random"
            />
          </label>
          <label className="flex flex-col">
            <span className="text-zinc-500 mb-0.5">CFG (empty = workflow default)</span>
            <input
              type="number"
              step="0.1"
              min="0"
              value={cfgStr}
              onChange={(e) => setCfgStr(e.target.value)}
              className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5"
              placeholder="e.g. 3.5"
            />
          </label>
          <label className="flex flex-col">
            <span className="text-zinc-500 mb-0.5">Params (JSON, merged over stored)</span>
            <textarea
              value={paramsText}
              onChange={(e) => setParamsText(e.target.value)}
              rows={4}
              className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-1 font-mono text-[10px]"
            />
          </label>
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          onClick={submit}
          disabled={busy || !projectId}
          className="px-2 py-0.5 rounded bg-emerald-700 text-emerald-100 hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {busy ? "Regenerating…" : "Regenerate"}
        </button>
        <span className="text-zinc-600">
          Overwrites the file in place - timeline position preserved.
        </span>
      </div>
      {error && <div className="text-red-400 mt-1">{error}</div>}
    </div>
  );
}

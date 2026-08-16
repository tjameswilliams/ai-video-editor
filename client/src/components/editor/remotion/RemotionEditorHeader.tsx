import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../../store";

export function RemotionEditorHeader() {
  const meta = useStore((s) => s.remotionEditorMeta);
  const status = useStore((s) => s.remotionEditorSaveStatus);
  const tracks = useStore((s) => s.tracks);
  const editingHash = useStore((s) => s.editingComponentHash);
  const editingScope = useStore((s) => s.editingScope);
  const editingStyleguideAnimationId = useStore(
    (s) => s.editingStyleguideAnimationId,
  );
  const activeStyleguide = useStore((s) => s.activeStyleguide);
  const close = useStore((s) => s.closeRemotionEditor);
  const fork = useStore((s) => s.forkRemotionComponent);
  const triggerSmoke = useStore((s) => s.triggerSmokeRender);
  const regenerate = useStore((s) => s.regenerateRemotionComponent);

  const [regenOpen, setRegenOpen] = useState(false);

  const isOverlayScope = editingScope === "overlay";

  const overlayCount = useMemo(() => {
    if (!editingHash || !isOverlayScope) return 0;
    const componentId = `custom.${editingHash}`;
    return tracks
      .flatMap((t) => t.overlays ?? [])
      .filter((o) => o.component === componentId).length;
  }, [tracks, editingHash, isOverlayScope]);

  const styleguideAnimation = useMemo(() => {
    if (editingScope !== "styleguide-animation" || !editingStyleguideAnimationId) {
      return null;
    }
    return (
      activeStyleguide?.animations?.find((a) => a.id === editingStyleguideAnimationId)
        ?? null
    );
  }, [editingScope, editingStyleguideAnimationId, activeStyleguide]);

  const title = meta?.brief?.trim()
    ? truncate(meta.brief.trim(), 90)
    : editingHash
      ? `custom.${editingHash}`
      : "Remotion editor";

  return (
    <div className="h-12 px-4 flex items-center gap-3 border-b border-zinc-800 shrink-0 bg-zinc-900">
      <div className="flex flex-col min-w-0 flex-1">
        <div className="text-sm font-semibold text-zinc-200 truncate">{title}</div>
        <div className="text-[10px] text-zinc-500 truncate">
          {editingHash ? `custom.${editingHash}` : ""}
          {isOverlayScope && overlayCount > 1 && (
            <span className="ml-2 text-amber-400">
              · used by {overlayCount} overlays - edits affect all
            </span>
          )}
          {styleguideAnimation && activeStyleguide && (
            <span className="ml-2 text-zinc-400">
              · styleguide animation in &ldquo;{activeStyleguide.name}&rdquo; ({styleguideAnimation.slug})
            </span>
          )}
        </div>
      </div>
      <SaveStatusPill status={status} />
      <button
        onClick={() => void triggerSmoke()}
        className="text-xs text-zinc-300 hover:text-zinc-100 px-2 py-1 rounded hover:bg-zinc-800"
        title="Re-render the smoke poster used as the export-fallback thumbnail."
      >
        Smoke
      </button>
      <button
        onClick={() => setRegenOpen(true)}
        className="text-xs text-emerald-300 hover:text-emerald-100 px-2 py-1 rounded hover:bg-zinc-800"
        title="Throw away the current source and re-author from a (possibly edited) brief."
      >
        Regenerate
      </button>
      {isOverlayScope && overlayCount > 1 && (
        <button
          onClick={() => void fork()}
          className="text-xs text-amber-300 hover:text-amber-100 px-2 py-1 rounded hover:bg-zinc-800"
          title="Detach this overlay onto a new copy of the source so further edits affect only it."
        >
          Fork
        </button>
      )}
      <button
        onClick={() => void close()}
        className="text-xs px-3 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white"
      >
        Done
      </button>
      {regenOpen && (
        <RegenerateModal
          initialBrief={meta?.brief ?? ""}
          onCancel={() => setRegenOpen(false)}
          onSubmit={async (brief) => {
            setRegenOpen(false);
            await regenerate(brief);
          }}
        />
      )}
    </div>
  );
}

function RegenerateModal({
  initialBrief,
  onCancel,
  onSubmit,
}: {
  initialBrief: string;
  onCancel: () => void;
  onSubmit: (brief: string) => Promise<void> | void;
}) {
  const [brief, setBrief] = useState(initialBrief);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, submitting]);

  const submit = async () => {
    if (!brief.trim() || submitting) return;
    setSubmitting(true);
    try {
      await onSubmit(brief);
    } finally {
      // Modal closes via parent on success; reset local flag if it stays open
      // due to a thrown error (rare - slice catches and surfaces via status).
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div className="bg-zinc-900 border border-zinc-700 rounded-md w-[640px] max-w-[90vw] max-h-[80vh] flex flex-col shadow-xl">
        <div className="px-4 py-3 border-b border-zinc-800">
          <div className="text-sm font-semibold text-zinc-100">Regenerate component</div>
          <div className="text-[11px] text-zinc-500 mt-0.5">
            Edits the brief and re-runs the LLM authoring loop. Throws away the current source.
          </div>
        </div>
        <div className="p-4 flex-1 min-h-0 overflow-auto">
          <label className="block text-[11px] text-zinc-400 mb-1.5">Brief</label>
          <textarea
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
            disabled={submitting}
            rows={14}
            placeholder="Describe the motion graphic in detail - visuals, motion, timing, colors, copy."
            className="w-full bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-2 py-1.5 font-mono text-[11px] focus:outline-none focus:border-blue-500 disabled:opacity-50 resize-none"
            autoFocus
          />
        </div>
        <div className="px-4 py-3 border-t border-zinc-800 flex justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={submitting}
            className="text-xs px-3 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={() => void submit()}
            disabled={submitting || !brief.trim()}
            className="text-xs px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {submitting ? "Regenerating…" : "Regenerate"}
          </button>
        </div>
      </div>
    </div>
  );
}

function SaveStatusPill({ status }: { status: string }) {
  const config: Record<string, { label: string; cls: string }> = {
    idle: { label: "-", cls: "text-zinc-500" },
    dirty: { label: "Unsaved", cls: "text-amber-300" },
    saving: { label: "Saving…", cls: "text-blue-300" },
    saved: { label: "Saved", cls: "text-emerald-400" },
    error: { label: "Error", cls: "text-red-400" },
  };
  const c = config[status] ?? config.idle;
  return <span className={`text-[11px] ${c.cls}`}>{c.label}</span>;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

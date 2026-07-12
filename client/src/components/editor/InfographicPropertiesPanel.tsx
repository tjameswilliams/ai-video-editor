import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../store";
import { MANIFEST, SCHEMAS } from "infographics/manifest";
import { inferComponentId } from "../../lib/inferComponent";
import { api } from "../../api/client";
import type { Overlay, AssetProvenance } from "../../types";
import { RegenerateAssetPopover } from "./RegenerateAssetPopover";

/**
 * Replaces the legacy OverlayPropertiesPanel. Renders common timing/position
 * controls at the top, then per-property form fields derived from the
 * selected component's Zod schema. Per-component override panels live in
 * each component folder as ui.tsx and plug in here via lookupCustomPanel.
 */
export function InfographicPropertiesPanel() {
  const tracks = useStore((s) => s.tracks);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const updateOverlay = useStore((s) => s.updateOverlay);
  const deleteOverlay = useStore((s) => s.deleteOverlay);
  const selectOverlay = useStore((s) => s.selectOverlay);

  const overlay = useMemo(
    () => tracks.flatMap((t) => t.overlays || []).find((o) => o.id === selectedOverlayId) || null,
    [tracks, selectedOverlayId],
  );

  if (!overlay) return null;

  const componentId = overlay.component || inferComponentId(overlay);
  const manifest = MANIFEST[componentId];
  const schema = SCHEMAS[componentId as keyof typeof SCHEMAS];

  const props: Record<string, unknown> =
    typeof overlay.properties === "string"
      ? safeJson(overlay.properties)
      : (overlay.properties as Record<string, unknown>) || {};

  const setProp = (key: string, value: unknown) => {
    updateOverlay(overlay.id, { properties: { ...props, [key]: value } });
  };

  const animations = [
    "none", "fadeIn", "fadeOut", "slideLeft", "slideRight", "slideUp", "slideDown", "scaleIn",
  ];

  return (
    <div className="border-t border-zinc-800 bg-zinc-900 p-3 max-h-80 overflow-y-auto">
      <div className="flex items-center justify-between mb-2">
        <div className="flex flex-col">
          <span className="text-xs font-semibold text-zinc-300">
            {manifest?.name || componentId}
          </span>
          <span className="text-[10px] text-zinc-500">{componentId}</span>
        </div>
        <div className="flex gap-1">
          <button
            onClick={() => deleteOverlay(overlay.id)}
            className="text-[10px] text-red-400 hover:text-red-300 px-1"
          >
            Delete
          </button>
          <button
            onClick={() => selectOverlay(null)}
            className="text-[10px] text-zinc-500 hover:text-zinc-300 px-1"
          >
            Close
          </button>
        </div>
      </div>

      {/* Common timing + position controls */}
      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px]">
        <NumberField label="Start" value={overlay.startTime} step={0.1}
          onChange={(v) => updateOverlay(overlay.id, { startTime: v })} />
        <NumberField label="End" value={overlay.endTime} step={0.1}
          onChange={(v) => updateOverlay(overlay.id, { endTime: v })} />
        <NumberField label="X %" value={overlay.x} step={1}
          onChange={(v) => updateOverlay(overlay.id, { x: v })} />
        <NumberField label="Y %" value={overlay.y} step={1}
          onChange={(v) => updateOverlay(overlay.id, { y: v })} />
        <NumberField label="W %" value={overlay.width} step={1}
          onChange={(v) => updateOverlay(overlay.id, { width: v })} />
        <NumberField label="H %" value={overlay.height} step={1}
          onChange={(v) => updateOverlay(overlay.id, { height: v })} />
        <NumberField label="Rotation" value={overlay.rotation} step={1}
          onChange={(v) => updateOverlay(overlay.id, { rotation: v })} />
        <NumberField label="Opacity" value={overlay.opacity} step={0.05} min={0} max={1}
          onChange={(v) => updateOverlay(overlay.id, { opacity: v })} />
        <SelectField label="Enter" value={overlay.enterAnimation} options={animations}
          onChange={(v) => updateOverlay(overlay.id, { enterAnimation: v })} />
        <SelectField label="Exit" value={overlay.exitAnimation} options={animations}
          onChange={(v) => updateOverlay(overlay.id, { exitAnimation: v })} />
      </div>

      <div className="mt-3 pt-2 border-t border-zinc-800">
        <div className="text-[10px] font-semibold text-zinc-400 mb-1.5">Component props</div>
        {componentId.startsWith("custom.") ? (
          <CustomBriefPanel overlay={overlay} componentId={componentId} props={props} />
        ) : schema ? (
          <AutoForm schema={schema} value={props} onChange={setProp} />
        ) : (
          <div className="text-[10px] text-zinc-500">
            No schema registered for {componentId}. Edit via JSON:
            <textarea
              className="mt-1 w-full bg-zinc-950 text-zinc-200 text-[10px] p-1 font-mono"
              rows={4}
              defaultValue={JSON.stringify(props, null, 2)}
              onBlur={(e) => {
                try {
                  const next = JSON.parse(e.target.value);
                  updateOverlay(overlay.id, { properties: next });
                } catch {
                  /* leave as-is on parse error */
                }
              }}
            />
          </div>
        )}
      </div>

      {overlay.type === "image" && <OverlayProvenancePanel overlayId={overlay.id} />}
    </div>
  );
}

/**
 * Lazy-fetches provenance for a focused image overlay and renders the
 * Regenerate UI when its underlying file came from a generation tool. For
 * user-uploaded images the lookup returns null and nothing renders.
 */
function OverlayProvenancePanel({ overlayId }: { overlayId: string }) {
  const projectId = useStore((s) => s.project?.id);
  const [provenance, setProvenance] = useState<AssetProvenance | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setLoading(true);
    api
      .getAssetProvenance(projectId, { overlayId })
      .then((res) => { if (!cancelled) setProvenance(res.provenance); })
      .catch(() => { if (!cancelled) setProvenance(null); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [projectId, overlayId]);

  if (loading || !provenance) return null;
  return (
    <RegenerateAssetPopover
      provenance={provenance}
      onRegenerated={() => {
        // Pull fresh provenance so the form shows the new updatedAt/seed.
        if (!projectId) return;
        api.getAssetProvenance(projectId, { overlayId })
          .then((r) => setProvenance(r.provenance))
          .catch(() => {});
      }}
    />
  );
}

/**
 * Panel for LLM-authored custom.<hash> overlays. Shows the original brief
 * (editable) and a Regenerate button that re-runs the authoring loop with
 * the edited brief and swaps the overlay's componentId on success.
 */
function CustomBriefPanel({
  overlay,
  componentId,
  props,
}: {
  overlay: Overlay;
  componentId: string;
  props: Record<string, unknown>;
}) {
  const loadTracks = useStore((s) => s.loadTracks);
  const hash = componentId.slice("custom.".length);
  const initialBrief =
    typeof props.brief === "string" ? (props.brief as string) : "";

  const [brief, setBrief] = useState(initialBrief);
  const [loadingMeta, setLoadingMeta] = useState(!initialBrief);
  const [regenerating, setRegenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // For legacy overlays created before properties.brief existed, pull the
  // brief from meta.json on disk.
  useEffect(() => {
    if (initialBrief) return;
    let cancelled = false;
    api
      .getCustomComponentMeta(hash)
      .then((meta) => {
        if (!cancelled) setBrief(meta.brief || "");
      })
      .catch(() => {
        if (!cancelled) setError("Could not load brief — meta.json missing.");
      })
      .finally(() => {
        if (!cancelled) setLoadingMeta(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hash, initialBrief]);

  const regenerate = async () => {
    const trimmed = brief.trim();
    if (!trimmed) {
      setError("Brief is empty.");
      return;
    }
    setRegenerating(true);
    setError(null);
    try {
      await api.regenerateCustomComponent({ overlayId: overlay.id, brief: trimmed });
      await loadTracks();
      // Regeneration produces a new custom.<hash> not present in the baked
      // client registry, so @remotion/player can't mount it without a
      // module-graph refresh. Same rationale as the post-chat reload.
      window.location.reload();
    } catch (err) {
      setError((err as Error).message);
      setRegenerating(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5 text-[10px]">
      <span className="text-zinc-500">
        Brief {loadingMeta && <em className="text-zinc-600">(loading…)</em>}
      </span>
      <textarea
        value={brief}
        onChange={(e) => setBrief(e.target.value)}
        rows={8}
        className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-1 font-mono text-[10px]"
        placeholder="Describe the motion graphic…"
      />
      <div className="flex items-center gap-2">
        <button
          onClick={regenerate}
          disabled={regenerating || loadingMeta || !brief.trim()}
          className="px-2 py-0.5 rounded bg-emerald-700 text-emerald-100 hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {regenerating ? "Regenerating…" : "Regenerate"}
        </button>
        <button
          onClick={() =>
            useStore.getState().openRemotionEditor(hash, {
              scope: "overlay",
              overlayId: overlay.id,
            })
          }
          disabled={regenerating || loadingMeta}
          className="px-2 py-0.5 rounded bg-blue-700 text-blue-100 hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Edit code
        </button>
        <span className="text-zinc-600">
          Rebuilds from brief, or open the source directly.
        </span>
      </div>
      {error && <span className="text-red-400">{error}</span>}
    </div>
  );
}

/* --------------------------- auto-form --------------------------- */

function AutoForm({
  schema,
  value,
  onChange,
}: {
  schema: unknown;
  value: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
}) {
  const shape = getZodShape(schema);
  if (!shape) return <div className="text-[10px] text-zinc-500">(schema unreadable)</div>;

  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px]">
      {Object.entries(shape).map(([key, field]) => (
        <AutoField
          key={key}
          label={prettify(key)}
          field={field}
          value={value[key]}
          onChange={(v) => onChange(key, v)}
        />
      ))}
    </div>
  );
}

function AutoField({
  label,
  field,
  value,
  onChange,
}: {
  label: string;
  field: unknown;
  value: unknown;
  onChange: (value: unknown) => void;
}) {
  const info = describeField(field);
  const current = value ?? info.default;

  switch (info.kind) {
    case "boolean":
      return (
        <label className="flex items-center gap-2 col-span-2">
          <input
            type="checkbox"
            checked={Boolean(current)}
            onChange={(e) => onChange(e.target.checked)}
          />
          <span className="text-zinc-400">{label}</span>
        </label>
      );
    case "enum":
      return (
        <SelectField
          label={label}
          value={String(current ?? "")}
          options={info.values || []}
          onChange={onChange}
        />
      );
    case "color":
      return <ColorField label={label} value={String(current ?? "")} onChange={onChange} />;
    case "number":
      return (
        <NumberField
          label={label}
          value={typeof current === "number" ? current : Number(current) || 0}
          step={0.1}
          onChange={onChange}
        />
      );
    case "array":
      return <ArrayField label={label} value={(current as unknown[]) || []} onChange={onChange} />;
    case "string":
    default:
      return (
        <TextField
          label={label}
          value={String(current ?? "")}
          textarea={info.hint === "textarea"}
          onChange={onChange}
        />
      );
  }
}

/* --------------------------- primitives --------------------------- */

function NumberField({
  label, value, step = 1, min, max, onChange,
}: {
  label: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex flex-col">
      <span className="text-zinc-500 mb-0.5">{label}</span>
      <input
        type="number"
        value={value}
        step={step}
        min={min}
        max={max}
        onChange={(e) => onChange(Number(e.target.value))}
        className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5"
      />
    </label>
  );
}

function TextField({
  label, value, textarea, onChange,
}: {
  label: string;
  value: string;
  textarea?: boolean;
  onChange: (v: string) => void;
}) {
  return (
    <label className={`flex flex-col ${textarea ? "col-span-2" : ""}`}>
      <span className="text-zinc-500 mb-0.5">{label}</span>
      {textarea ? (
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5 min-h-[48px]"
          rows={3}
        />
      ) : (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5"
        />
      )}
    </label>
  );
}

function SelectField({
  label, value, options, onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  return (
    <label className="flex flex-col">
      <span className="text-zinc-500 mb-0.5">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1 py-0.5"
      >
        {options.map((o) => (
          <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </label>
  );
}

function ColorField({
  label, value, onChange,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
}) {
  // Color inputs can't represent "transparent" / rgba() — fall back to text for those.
  const isPlainHex = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(value);
  return (
    <label className="flex flex-col">
      <span className="text-zinc-500 mb-0.5">{label}</span>
      <div className="flex gap-1">
        {isPlainHex && (
          <input
            type="color"
            value={value.slice(0, 7)}
            onChange={(e) => onChange(e.target.value)}
            className="bg-zinc-950 border border-zinc-800 rounded w-6 h-6"
          />
        )}
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="flex-1 bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5"
        />
      </div>
    </label>
  );
}

function ArrayField({
  label, value, onChange,
}: {
  label: string;
  value: unknown[];
  onChange: (v: unknown[]) => void;
}) {
  // Simple JSON editor for arrays — works for checklist items, chart data, etc.
  return (
    <label className="flex flex-col col-span-2">
      <span className="text-zinc-500 mb-0.5">{label} (JSON array)</span>
      <textarea
        rows={Math.min(10, Math.max(3, value.length + 2))}
        defaultValue={JSON.stringify(value, null, 2)}
        onBlur={(e) => {
          try {
            const next = JSON.parse(e.target.value);
            if (Array.isArray(next)) onChange(next);
          } catch {
            /* leave as-is on parse error */
          }
        }}
        className="bg-zinc-950 border border-zinc-800 text-zinc-200 rounded px-1.5 py-0.5 font-mono text-[10px]"
      />
    </label>
  );
}

/* --------------------------- zod introspection --------------------------- */

function safeJson(s: string): Record<string, unknown> {
  try { return JSON.parse(s); } catch { return {}; }
}

function getZodShape(schema: unknown): Record<string, unknown> | null {
  const s = schema as { _def?: { shape?: () => Record<string, unknown>; typeName?: string } };
  if (s?._def?.shape) {
    const out = s._def.shape();
    return out && typeof out === "object" ? out : null;
  }
  return null;
}

interface FieldInfo {
  kind: "string" | "number" | "boolean" | "enum" | "array" | "object" | "unknown" | "color";
  values?: string[];
  default?: unknown;
  hint?: string;
}

function describeField(field: unknown): FieldInfo {
  const f = field as { _def?: { typeName?: string; innerType?: unknown; defaultValue?: () => unknown; values?: string[]; description?: string } };
  const tn = f?._def?.typeName;
  const hint = f?._def?.description;

  if (tn === "ZodDefault") {
    const inner = describeField(f._def!.innerType);
    return { ...inner, default: f._def!.defaultValue?.(), hint: inner.hint ?? hint };
  }
  if (tn === "ZodOptional") {
    return { ...describeField(f._def!.innerType), hint };
  }
  if (tn === "ZodString") {
    return { kind: hint === "color" ? "color" : "string", hint };
  }
  if (tn === "ZodNumber") return { kind: "number", hint };
  if (tn === "ZodBoolean") return { kind: "boolean", hint };
  if (tn === "ZodEnum") {
    return { kind: "enum", values: f._def!.values as string[], hint };
  }
  if (tn === "ZodArray") return { kind: "array", hint };
  if (tn === "ZodObject") return { kind: "object", hint };
  return { kind: "unknown", hint };
}

function prettify(key: string): string {
  return key
    .replace(/([A-Z])/g, " $1")
    .replace(/^./, (c) => c.toUpperCase());
}

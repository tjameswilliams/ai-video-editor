/**
 * Controls for the GPU effects a clip or a track can carry. The same panel
 * edits either: `values` is the row being edited (clip or track) and
 * `onChange` receives a partial row to save.
 *
 * On a clip, `inheritedFrom` is its track: an effect the track enables and
 * the clip does not is shown as inherited, since that is what the preview and
 * export will render. Switching it on for the clip takes over with the clip's
 * own settings.
 */

import { useEffect, useState } from "react";
import type { EffectClipFields } from "../../lib/effects/registry";
import { inheritedEffectGroups, LOOK_PRESETS } from "../../lib/effects/registry";
import type { EffectFieldName, EffectGroupId } from "infographics/clipEffects";
import { EFFECT_WINDOW_EASINGS } from "infographics/effectWindows";
import type { Clip, EffectWindow } from "../../types";

/** Effect columns as stored (numbers/strings), assignable to both Clip and Track patches. */
export type EffectPatch = Partial<Pick<Clip, EffectFieldName>>;

export interface EffectTimingProps {
  /** Windows on the row being edited (clip-output or timeline seconds). */
  windows: EffectWindow[];
  /** "clip" = seconds from the clip's start; "timeline" = project seconds. */
  timeBase: "clip" | "timeline";
  /** Default span for a new window, e.g. the clip's effective duration. */
  defaultSpan: { start: number; end: number };
  onAdd: (effect: EffectGroupId, span: { start: number; end: number }) => void;
  onUpdate: (id: string, patch: Partial<EffectWindow>) => void;
  onDelete: (id: string) => void;
}

interface EffectsPanelProps {
  values: EffectClipFields;
  onChange: (patch: EffectPatch) => void;
  inheritedFrom?: EffectClipFields | null;
  /** Tighter layout for the track context menu. */
  compact?: boolean;
  /** Timing windows; omit to hide timing controls. */
  timing?: EffectTimingProps;
}

export function EffectsPanel({ values, onChange, inheritedFrom, compact, timing }: EffectsPanelProps) {
  const inherited = new Set(inheritedFrom ? inheritedEffectGroups(inheritedFrom, values) : []);
  const cols = compact ? "grid-cols-1" : "grid-cols-3";
  const timingFor = (effect: EffectGroupId) => (timing ? { ...timing, effect } : undefined);

  return (
    <div className={compact ? "text-[10px]" : ""}>
      <Section
        title="Chroma Key (Green Screen)"
        accent="accent-green-500"
        on={!!values.chromaKeyEnabled}
        inherited={inherited.has("chromaKey")}
        onToggle={(on) => onChange({ chromaKeyEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${cols} gap-x-3 gap-y-1.5 text-[10px]`}>
          <div>
            <label className="text-zinc-500 block mb-0.5">Key Color</label>
            <div className="flex items-center gap-1">
              <input
                type="color"
                value={values.chromaKeyColor || "#00ff00"}
                onChange={(e) => onChange({ chromaKeyColor: e.target.value })}
                className="w-6 h-5 bg-transparent border border-zinc-700 rounded cursor-pointer"
              />
              <span className="text-zinc-400">{values.chromaKeyColor || "#00ff00"}</span>
            </div>
          </div>
          <Slider label="Tolerance" value={values.chromaKeySimilarity ?? 0.3} min={0.01} accent="accent-green-500" onChange={(v) => onChange({ chromaKeySimilarity: v })} />
          <Slider label="Softness" value={values.chromaKeyBlend ?? 0.05} accent="accent-green-500" onChange={(v) => onChange({ chromaKeyBlend: v })} />
        </div>
      </Section>

      <Section
        title="Color Correction"
        timing={timingFor("colorCorrection")}
        accent="accent-sky-500"
        on={!!values.ccEnabled}
        inherited={inherited.has("colorCorrection")}
        onToggle={(on) => onChange({ ccEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${cols} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Exposure" value={values.ccExposure ?? 0} min={-1} accent="accent-sky-500" format={signed} onChange={(v) => onChange({ ccExposure: v })} />
          <Slider label="Contrast" value={values.ccContrast ?? 0} min={-1} accent="accent-sky-500" format={signed} onChange={(v) => onChange({ ccContrast: v })} />
          <Slider label="Saturation" value={values.ccSaturation ?? 0} min={-1} accent="accent-sky-500" format={signed} onChange={(v) => onChange({ ccSaturation: v })} />
          <Slider label="Temperature" value={values.ccTemperature ?? 0} min={-1} accent="accent-sky-500" format={signed} onChange={(v) => onChange({ ccTemperature: v })} />
          <Slider label="Tint" value={values.ccTint ?? 0} min={-1} accent="accent-sky-500" format={signed} onChange={(v) => onChange({ ccTint: v })} />
          <Slider label="Vignette" value={values.ccVignette ?? 0} accent="accent-sky-500" onChange={(v) => onChange({ ccVignette: v })} />
        </div>
      </Section>

      <Section
        title="Look"
        timing={timingFor("look")}
        accent="accent-sky-500"
        on={!!values.lookPreset && values.lookPreset !== "none"}
        inherited={inherited.has("look")}
        onToggle={(on) => onChange({ lookPreset: on ? LOOK_PRESETS[0].id : "none" })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <div>
            <label className="text-zinc-500 block mb-0.5">Preset</label>
            <select
              value={values.lookPreset ?? "none"}
              onChange={(e) => onChange({ lookPreset: e.target.value })}
              className="w-full bg-zinc-900 border border-zinc-800 rounded px-1 py-0.5 text-[10px] text-zinc-200"
            >
              {LOOK_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </div>
          <Slider label="Strength" value={values.lookStrength ?? 1} accent="accent-sky-500" onChange={(v) => onChange({ lookStrength: v })} />
        </div>
      </Section>

      <Section
        title="Duotone"
        timing={timingFor("duotone")}
        accent="accent-sky-500"
        on={!!values.duotoneEnabled}
        inherited={inherited.has("duotone")}
        onToggle={(on) => onChange({ duotoneEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <ColorField label="Shadows" value={values.duotoneShadow || "#1a1446"} onChange={(v) => onChange({ duotoneShadow: v })} />
          <ColorField label="Highlights" value={values.duotoneHighlight || "#ff6b35"} onChange={(v) => onChange({ duotoneHighlight: v })} />
        </div>
      </Section>

      <Section
        title="Posterize"
        timing={timingFor("posterize")}
        accent="accent-sky-500"
        on={(values.posterizeLevels ?? 0) >= 2}
        inherited={inherited.has("posterize")}
        onToggle={(on) => onChange({ posterizeLevels: on ? 4 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Levels" value={values.posterizeLevels ?? 4} min={2} max={16} step={1} format={(v) => v.toFixed(0)} accent="accent-sky-500" onChange={(v) => onChange({ posterizeLevels: v })} />
        </div>
      </Section>

      <Section
        title="Halftone"
        timing={timingFor("halftone")}
        accent="accent-sky-500"
        on={!!values.halftoneEnabled}
        inherited={inherited.has("halftone")}
        onToggle={(on) => onChange({ halftoneEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Dot size" value={values.halftoneSize ?? 0.3} accent="accent-sky-500" onChange={(v) => onChange({ halftoneSize: v })} />
        </div>
      </Section>

      <Section
        title="Region Blur / Pixelate"
        timing={timingFor("region")}
        accent="accent-amber-500"
        on={!!values.regionEnabled}
        inherited={inherited.has("region")}
        onToggle={(on) => onChange({ regionEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${cols} gap-x-3 gap-y-1.5 text-[10px]`}>
          <div>
            <label className="text-zinc-500 block mb-0.5">Mode</label>
            <div className="flex gap-1">
              {(["pixelate", "blur"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => onChange({ regionMode: m })}
                  className={`px-1.5 py-0.5 rounded ${(values.regionMode ?? "pixelate") === m ? "bg-amber-600 text-white" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          <Slider label="Strength" value={values.regionAmount ?? 0.6} accent="accent-amber-500" onChange={(v) => onChange({ regionAmount: v })} />
          <div className="text-zinc-500 self-end pb-1">Drag the box on the preview to place it.</div>
          <Slider label="Left" value={values.regionX ?? 35} min={0} max={100} step={0.5} format={pct} accent="accent-amber-500" onChange={(v) => onChange({ regionX: v })} />
          <Slider label="Top" value={values.regionY ?? 35} min={0} max={100} step={0.5} format={pct} accent="accent-amber-500" onChange={(v) => onChange({ regionY: v })} />
          <Slider label="Width" value={values.regionWidth ?? 30} min={1} max={100} step={0.5} format={pct} accent="accent-amber-500" onChange={(v) => onChange({ regionWidth: v })} />
          <Slider label="Height" value={values.regionHeight ?? 30} min={1} max={100} step={0.5} format={pct} accent="accent-amber-500" onChange={(v) => onChange({ regionHeight: v })} />
        </div>
      </Section>

      <Section
        title="Compression Artifacts"
        accent="accent-purple-500"
        timing={timingFor("compression")}
        on={!!values.compressionEnabled}
        inherited={inherited.has("compression")}
        onToggle={(on) => onChange({ compressionEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Bad bitrate" value={values.compressionAmount ?? 0.6} accent="accent-purple-500" onChange={(v) => onChange({ compressionAmount: v })} />
          <Slider label="Block size" value={values.compressionBlockSize ?? 0.4} accent="accent-purple-500" onChange={(v) => onChange({ compressionBlockSize: v })} />
        </div>
      </Section>

      <Section
        title="Glitch"
        timing={timingFor("glitch")}
        accent="accent-purple-500"
        on={!!values.glitchEnabled}
        inherited={inherited.has("glitch")}
        onToggle={(on) => onChange({ glitchEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Amount" value={values.glitchAmount ?? 0.5} accent="accent-purple-500" onChange={(v) => onChange({ glitchAmount: v })} />
          <Slider label="Block corruption" value={values.glitchBlocks ?? 0.5} accent="accent-purple-500" onChange={(v) => onChange({ glitchBlocks: v })} />
        </div>
      </Section>

      <Section
        title="Chromatic Aberration"
        timing={timingFor("chromaticAberration")}
        accent="accent-purple-500"
        on={(values.chromaticAberration ?? 0) > 0}
        inherited={inherited.has("chromaticAberration")}
        onToggle={(on) => onChange({ chromaticAberration: on ? 0.3 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Amount" value={values.chromaticAberration ?? 0} min={0.01} accent="accent-purple-500" onChange={(v) => onChange({ chromaticAberration: v })} />
          <Slider label="Angle" value={values.chromaticAberrationAngle ?? 0} min={0} max={360} step={1} format={(v) => `${v.toFixed(0)}°`} accent="accent-purple-500" onChange={(v) => onChange({ chromaticAberrationAngle: v })} />
        </div>
      </Section>

      <Section
        title="VHS"
        timing={timingFor("vhs")}
        accent="accent-purple-500"
        on={!!values.vhsEnabled}
        inherited={inherited.has("vhs")}
        onToggle={(on) => onChange({ vhsEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${cols} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Grain" value={values.vhsGrain ?? 0.5} accent="accent-purple-500" onChange={(v) => onChange({ vhsGrain: v })} />
          <Slider label="Color bleed" value={values.vhsBleed ?? 0.5} accent="accent-purple-500" onChange={(v) => onChange({ vhsBleed: v })} />
          <Slider label="Tracking" value={values.vhsTracking ?? 0.3} accent="accent-purple-500" onChange={(v) => onChange({ vhsTracking: v })} />
        </div>
      </Section>

      <Section
        title="Old Film"
        timing={timingFor("film")}
        accent="accent-purple-500"
        on={!!values.filmEnabled}
        inherited={inherited.has("film")}
        onToggle={(on) => onChange({ filmEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-4"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Sepia" value={values.filmSepia ?? 0.7} accent="accent-purple-500" onChange={(v) => onChange({ filmSepia: v })} />
          <Slider label="Scratches" value={values.filmScratches ?? 0.5} accent="accent-purple-500" onChange={(v) => onChange({ filmScratches: v })} />
          <Slider label="Flicker" value={values.filmFlicker ?? 0.4} accent="accent-purple-500" onChange={(v) => onChange({ filmFlicker: v })} />
          <Slider label="Gate weave" value={values.filmJitter ?? 0.3} accent="accent-purple-500" onChange={(v) => onChange({ filmJitter: v })} />
        </div>
      </Section>

      <Section
        title="CRT Scan Lines"
        timing={timingFor("crt")}
        accent="accent-purple-500"
        on={!!values.crtEnabled}
        inherited={inherited.has("crt")}
        onToggle={(on) => onChange({ crtEnabled: on ? 1 : 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-2"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Intensity" value={values.crtIntensity ?? 0.6} accent="accent-purple-500" onChange={(v) => onChange({ crtIntensity: v })} />
          <Slider label="Green tint" value={values.crtTint ?? 0.8} accent="accent-purple-500" onChange={(v) => onChange({ crtTint: v })} />
        </div>
      </Section>

      <Section
        title="Shake / Zoom Pulse"
        timing={timingFor("motion")}
        accent="accent-rose-500"
        on={(values.motionShake ?? 0) > 0 || (values.motionPulse ?? 0) > 0}
        inherited={inherited.has("motion")}
        onToggle={(on) => onChange(on ? { motionShake: 0.3 } : { motionShake: 0, motionPulse: 0 })}
        compact={compact}
      >
        <div className={`grid ${compact ? "grid-cols-1" : "grid-cols-4"} gap-x-3 gap-y-1.5 text-[10px]`}>
          <Slider label="Shake" value={values.motionShake ?? 0} accent="accent-rose-500" onChange={(v) => onChange({ motionShake: v })} />
          <Slider label="Shake speed" value={values.motionShakeSpeed ?? 0.5} accent="accent-rose-500" onChange={(v) => onChange({ motionShakeSpeed: v })} />
          <Slider label="Zoom pulse" value={values.motionPulse ?? 0} accent="accent-rose-500" onChange={(v) => onChange({ motionPulse: v })} />
          <Slider label="Pulse rate" value={values.motionPulseRate ?? 2} min={0.25} max={8} step={0.25} format={(v) => `${v}/s`} accent="accent-rose-500" onChange={(v) => onChange({ motionPulseRate: v })} />
        </div>
      </Section>

      <Section
        title="Letterbox"
        timing={timingFor("letterbox")}
        accent="accent-rose-500"
        on={(values.letterboxRatio ?? 0) > 0}
        inherited={inherited.has("letterbox")}
        onToggle={(on) => onChange({ letterboxRatio: on ? 2.35 : 0 })}
        compact={compact}
      >
        <div className="flex gap-1 text-[10px]">
          {[["2.35", 2.35], ["2.0", 2.0], ["1.85", 1.85], ["4:3", 4 / 3], ["1:1", 1]].map(([label, ratio]) => (
            <button
              key={String(label)}
              type="button"
              onClick={() => onChange({ letterboxRatio: ratio as number })}
              className={`px-1.5 py-0.5 rounded ${Math.abs((values.letterboxRatio ?? 0) - (ratio as number)) < 0.01 ? "bg-rose-600 text-white" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </Section>
    </div>
  );
}

const signed = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(0)}`;
const pct = (v: number) => `${v.toFixed(0)}%`;

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div>
      <label className="text-zinc-500 block mb-0.5">{label}</label>
      <div className="flex items-center gap-1">
        <input
          type="color"
          value={value.slice(0, 7)}
          onChange={(e) => onChange(e.target.value)}
          className="w-6 h-5 bg-transparent border border-zinc-700 rounded cursor-pointer"
        />
        <span className="text-zinc-400">{value}</span>
      </div>
    </div>
  );
}

function Section({
  title, accent, on, inherited, onToggle, compact, children, timing,
}: {
  title: string;
  accent: string;
  on: boolean;
  inherited: boolean;
  onToggle: (on: boolean) => void;
  compact?: boolean;
  children: React.ReactNode;
  timing?: EffectTimingProps & { effect: EffectGroupId };
}) {
  return (
    <div className={compact ? "mt-1.5 pt-1.5 border-t border-zinc-800 first:mt-0 first:pt-0 first:border-0" : "mt-2 pt-2 border-t border-zinc-800"}>
      <div className="flex items-center gap-2 mb-1.5">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => onToggle(e.target.checked)}
          className={accent}
        />
        <span className="text-[10px] font-semibold text-zinc-300">{title}</span>
        {inherited && !on && (
          <span className="text-[9px] text-amber-400/80" title="Applied by the track. Turn on here to override with clip settings.">
            from track
          </span>
        )}
      </div>
      {on && children}
      {on && timing && <TimingRows {...timing} />}
    </div>
  );
}

/**
 * Timing windows for one effect: when it applies and how it fades. No rows
 * means the effect runs for the whole clip (or track).
 */
function TimingRows({ windows, timeBase, defaultSpan, onAdd, onUpdate, onDelete, effect }: EffectTimingProps & { effect: EffectGroupId }) {
  const rows = windows.filter((w) => w.effect === effect);
  const unit = timeBase === "clip" ? "clip s" : "timeline s";
  return (
    <div className="mt-1.5 text-[10px]">
      <div className="flex items-center gap-2 mb-1">
        <span className="text-zinc-500">Timing</span>
        <span className="text-zinc-600">{rows.length === 0 ? "whole " + (timeBase === "clip" ? "clip" : "track") : `${rows.length} window${rows.length > 1 ? "s" : ""} (${unit})`}</span>
        <button
          type="button"
          onClick={() => onAdd(effect, defaultSpan)}
          className="ml-auto px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-300 hover:bg-zinc-700"
        >
          + Window
        </button>
      </div>
      {rows.map((w) => (
        <div key={w.id} className="grid grid-cols-[1fr_1fr_1fr_1fr_auto_auto] gap-1 items-end mb-1">
          <NumberField label="Start" value={w.startTime} onCommit={(v) => onUpdate(w.id, { startTime: v })} />
          <NumberField label="End" value={w.endTime} onCommit={(v) => onUpdate(w.id, { endTime: v })} />
          <NumberField label="Fade in" value={w.transitionIn ?? 0.5} onCommit={(v) => onUpdate(w.id, { transitionIn: v })} />
          <NumberField label="Fade out" value={w.transitionOut ?? 0.5} onCommit={(v) => onUpdate(w.id, { transitionOut: v })} />
          <div>
            <label className="text-zinc-500 block mb-0.5">Ease</label>
            <select
              value={w.easing ?? "easeInOut"}
              onChange={(e) => onUpdate(w.id, { easing: e.target.value })}
              className="bg-zinc-900 border border-zinc-800 rounded px-1 py-0.5 text-[10px] text-zinc-200"
            >
              {EFFECT_WINDOW_EASINGS.map((e) => <option key={e} value={e}>{e}</option>)}
            </select>
          </div>
          <button
            type="button"
            title="Remove window"
            onClick={() => onDelete(w.id)}
            className="px-1.5 py-0.5 rounded text-zinc-500 hover:text-red-400 hover:bg-zinc-800"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** Seconds field that commits on blur or Enter so each keystroke does not save. */
function NumberField({ label, value, onCommit }: { label: string; value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(value.toFixed(2));
  useEffect(() => { setDraft(value.toFixed(2)); }, [value]);
  const commit = () => {
    const v = Number(draft);
    if (Number.isFinite(v) && v >= 0 && Math.abs(v - value) > 1e-6) onCommit(Math.round(v * 100) / 100);
    else setDraft(value.toFixed(2));
  };
  return (
    <div>
      <label className="text-zinc-500 block mb-0.5">{label}</label>
      <input
        type="number"
        min={0}
        step={0.1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        className="w-full bg-zinc-900 border border-zinc-800 rounded px-1 py-0.5 text-[10px] text-zinc-200"
      />
    </div>
  );
}

function Slider({
  label, value, onChange, accent, min = 0, max = 1, step = 0.01, format,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  accent: string;
  min?: number;
  max?: number;
  step?: number;
  format?: (v: number) => string;
}) {
  return (
    <div>
      <label className="text-zinc-500 block mb-0.5">{label}</label>
      <div className="flex items-center gap-1">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className={`flex-1 h-1 ${accent}`}
        />
        <span className="text-zinc-300 w-7 text-right">{format ? format(value) : `${(value * 100).toFixed(0)}%`}</span>
      </div>
    </div>
  );
}

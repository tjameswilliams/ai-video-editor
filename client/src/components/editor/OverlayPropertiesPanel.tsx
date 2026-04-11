import { useState, useEffect, useCallback } from "react";
import { useStore } from "../../store";
import type { Overlay } from "../../types";

function hexToRgba(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function buildShadow(style: string, color: string): string {
  switch (style) {
    case "subtle": return `1px 1px 2px ${hexToRgba(color, 0.8)}`;
    case "medium": return `2px 2px 4px ${hexToRgba(color, 0.9)}`;
    case "strong": return `2px 2px 8px ${hexToRgba(color, 1)}, 0 0 2px ${hexToRgba(color, 0.8)}`;
    case "glow": return `0 0 6px ${hexToRgba(color, 1)}, 0 0 12px ${hexToRgba(color, 0.6)}`;
    case "hard": return `3px 3px 0px ${hexToRgba(color, 0.7)}`;
    default: return "";
  }
}

export function OverlayPropertiesPanel() {
  const tracks = useStore((s) => s.tracks);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const updateOverlay = useStore((s) => s.updateOverlay);
  const deleteOverlay = useStore((s) => s.deleteOverlay);
  const selectOverlay = useStore((s) => s.selectOverlay);

  // Find the selected overlay
  const overlay = tracks
    .flatMap((t) => t.overlays || [])
    .find((o) => o.id === selectedOverlayId) || null;

  if (!overlay) return null;

  const props = typeof overlay.properties === "string"
    ? JSON.parse(overlay.properties) : (overlay.properties || {});

  const updateProps = (newProps: Record<string, unknown>) => {
    updateOverlay(overlay.id, { properties: { ...props, ...newProps } });
  };

  const animations = ["none", "fadeIn", "fadeOut", "slideLeft", "slideRight", "slideUp", "slideDown", "scaleIn"];

  return (
    <div className="border-t border-zinc-800 bg-zinc-900 p-3 max-h-64 overflow-y-auto">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-zinc-300">
          {overlay.type.charAt(0).toUpperCase() + overlay.type.slice(1)} Overlay
        </span>
        <div className="flex gap-1">
          <button
            onClick={() => { deleteOverlay(overlay.id); }}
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

      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px]">
        {/* Timing */}
        <Field label="Start" type="number" value={overlay.startTime} step={0.1}
          onChange={(v) => updateOverlay(overlay.id, { startTime: Number(v) })} />
        <Field label="End" type="number" value={overlay.endTime} step={0.1}
          onChange={(v) => updateOverlay(overlay.id, { endTime: Number(v) })} />

        {/* Position */}
        <Field label="X %" type="number" value={overlay.x} step={1}
          onChange={(v) => updateOverlay(overlay.id, { x: Number(v) })} />
        <Field label="Y %" type="number" value={overlay.y} step={1}
          onChange={(v) => updateOverlay(overlay.id, { y: Number(v) })} />
        <Field label="W %" type="number" value={overlay.width} step={1}
          onChange={(v) => updateOverlay(overlay.id, { width: Number(v) })} />
        <Field label="H %" type="number" value={overlay.height} step={1}
          onChange={(v) => updateOverlay(overlay.id, { height: Number(v) })} />

        {/* Common */}
        <Field label="Opacity" type="number" value={overlay.opacity} step={0.1} min={0} max={1}
          onChange={(v) => updateOverlay(overlay.id, { opacity: Number(v) })} />
        <Field label="Rotation" type="number" value={overlay.rotation} step={1}
          onChange={(v) => updateOverlay(overlay.id, { rotation: Number(v) })} />

        {/* Z-Index / Layer Order */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Z-Index</label>
          <div className="flex items-center gap-1">
            <input
              type="number"
              value={overlay.order ?? 0}
              onChange={(e) => updateOverlay(overlay.id, { order: Number(e.target.value) })}
              step={1}
              className="w-14 bg-zinc-800 text-zinc-200 px-1.5 py-0.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 text-[10px]"
            />
            <button
              onClick={() => updateOverlay(overlay.id, { order: (overlay.order ?? 0) + 1 })}
              className="px-1.5 py-0.5 bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded border border-zinc-700 text-[10px]"
              title="Bring forward"
            >
              &#x25B2;
            </button>
            <button
              onClick={() => updateOverlay(overlay.id, { order: Math.max(0, (overlay.order ?? 0) - 1) })}
              className="px-1.5 py-0.5 bg-zinc-800 text-zinc-400 hover:text-zinc-200 rounded border border-zinc-700 text-[10px]"
              title="Send backward"
            >
              &#x25BC;
            </button>
          </div>
        </div>
        <div /> {/* spacer for grid alignment */}

        {/* Text-specific */}
        {overlay.type === "text" && (
          <>
            <div className="col-span-2">
              <label className="text-zinc-500 block mb-0.5">Text</label>
              <textarea
                value={(props.text as string) || ""}
                onChange={(e) => {
                  updateProps({ text: e.target.value });
                  const el = e.target;
                  el.style.height = "auto";
                  el.style.height = el.scrollHeight + "px";
                }}
                ref={(el) => { if (el) { el.style.height = "auto"; el.style.height = el.scrollHeight + "px"; } }}
                rows={1}
                className="w-full bg-zinc-800 text-zinc-200 px-1.5 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-none overflow-hidden text-[11px]"
              />
            </div>
            <Field label="Font Size" type="number" value={props.fontSize || 24} step={1}
              onChange={(v) => updateProps({ fontSize: Number(v) })} />
            <Field label="Color" type="color" value={props.color || "#ffffff"}
              onChange={(v) => updateProps({ color: v })} />

            {/* Background toggle + color + opacity */}
            <div className={props.backgroundColor && props.backgroundColor !== "transparent" ? "col-span-2" : ""}>
              <label className="text-zinc-500 block mb-0.5">Background</label>
              <div className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={!!props.backgroundColor && props.backgroundColor !== "transparent"}
                  onChange={(e) => updateProps({
                    backgroundColor: e.target.checked ? "#00000080" : "transparent"
                  })}
                  className="accent-blue-500"
                />
                {props.backgroundColor && props.backgroundColor !== "transparent" && (
                  <>
                    <input
                      type="color"
                      value={String(props.backgroundColor || "#000000").slice(0, 7)}
                      onChange={(e) => {
                        const alpha = String(props.backgroundColor || "").slice(7, 9) || "80";
                        updateProps({ backgroundColor: e.target.value + alpha });
                      }}
                      className="w-6 h-5 bg-zinc-800 border border-zinc-700 rounded cursor-pointer"
                    />
                    <input
                      type="range"
                      min={0} max={255} step={1}
                      value={parseInt(String(props.backgroundColor || "").slice(7, 9) || "80", 16)}
                      onChange={(e) => {
                        const hex = String(props.backgroundColor || "#000000").slice(0, 7);
                        const alpha = Math.round(Number(e.target.value)).toString(16).padStart(2, "0");
                        updateProps({ backgroundColor: hex + alpha });
                      }}
                      className="flex-1 h-1 accent-blue-500"
                    />
                    <span className="text-zinc-500 w-8 text-right">
                      {Math.round(parseInt(String(props.backgroundColor || "").slice(7, 9) || "80", 16) / 255 * 100)}%
                    </span>
                  </>
                )}
              </div>
            </div>

            {/* Text Shadow */}
            <div>
              <label className="text-zinc-500 block mb-0.5">Shadow</label>
              <select
                value={(props.shadowStyle as string) || "none"}
                onChange={(e) => {
                  const style = e.target.value;
                  const color = (props.shadowColor as string) || "#000000";
                  updateProps({ shadowStyle: style, shadow: buildShadow(style, color) });
                }}
                className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
              >
                <option value="none">None</option>
                <option value="subtle">Subtle</option>
                <option value="medium">Medium</option>
                <option value="strong">Strong</option>
                <option value="glow">Glow</option>
                <option value="hard">Hard</option>
              </select>
            </div>
            {props.shadowStyle && props.shadowStyle !== "none" && (
              <div>
                <label className="text-zinc-500 block mb-0.5">Shadow Color</label>
                <input
                  type="color"
                  value={(props.shadowColor as string) || "#000000"}
                  onChange={(e) => {
                    const style = (props.shadowStyle as string) || "medium";
                    updateProps({ shadowColor: e.target.value, shadow: buildShadow(style, e.target.value) });
                  }}
                  className="w-8 h-5 bg-zinc-800 border border-zinc-700 rounded cursor-pointer"
                />
              </div>
            )}

            <div>
              <label className="text-zinc-500 block mb-0.5">Font Weight</label>
              <select
                value={(props.fontWeight as string) || "normal"}
                onChange={(e) => updateProps({ fontWeight: e.target.value })}
                className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
              >
                <option value="normal">Normal</option>
                <option value="bold">Bold</option>
                <option value="lighter">Light</option>
              </select>
            </div>

            <div>
              <label className="text-zinc-500 block mb-0.5">Horizontal</label>
              <div className="flex gap-0.5">
                {(["left", "center", "right"] as const).map((align) => (
                  <button
                    key={align}
                    onClick={() => updateProps({ textAlign: align })}
                    className={`flex-1 px-1 py-0.5 rounded text-[10px] ${
                      (props.textAlign || "center") === align
                        ? "bg-blue-600 text-white"
                        : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {align === "left" ? "L" : align === "center" ? "C" : "R"}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="text-zinc-500 block mb-0.5">Vertical</label>
              <div className="flex gap-0.5">
                {(["top", "center", "bottom"] as const).map((align) => (
                  <button
                    key={align}
                    onClick={() => updateProps({ verticalAlign: align })}
                    className={`flex-1 px-1 py-0.5 rounded text-[10px] ${
                      (props.verticalAlign || "center") === align
                        ? "bg-blue-600 text-white"
                        : "bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {align === "top" ? "T" : align === "center" ? "C" : "B"}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}

        {/* Shape-specific */}
        {overlay.type === "shape" && (
          <>
            <div>
              <label className="text-zinc-500 block mb-0.5">Shape</label>
              <select
                value={(props.shape as string) || "rect"}
                onChange={(e) => updateProps({ shape: e.target.value })}
                className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
              >
                <option value="rect">Rectangle</option>
                <option value="circle">Circle</option>
              </select>
            </div>
            <Field label="Fill" type="color" value={(props.fillColor as string) || "#3b82f6"}
              onChange={(v) => updateProps({ fillColor: v + "80" })} />
            <Field label="Stroke" type="color" value={(props.strokeColor as string) || "#3b82f6"}
              onChange={(v) => updateProps({ strokeColor: v })} />
            <Field label="Stroke W" type="number" value={props.strokeWidth || 2} step={1}
              onChange={(v) => updateProps({ strokeWidth: Number(v) })} />
          </>
        )}

        {/* Animations */}
        <div>
          <label className="text-zinc-500 block mb-0.5">Enter</label>
          <select
            value={overlay.enterAnimation}
            onChange={(e) => updateOverlay(overlay.id, { enterAnimation: e.target.value })}
            className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
          >
            {animations.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
        <div>
          <label className="text-zinc-500 block mb-0.5">Exit</label>
          <select
            value={overlay.exitAnimation}
            onChange={(e) => updateOverlay(overlay.id, { exitAnimation: e.target.value })}
            className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
          >
            {animations.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        </div>
      </div>
    </div>
  );
}

function Field({
  label, type, value, onChange, step, min, max,
}: {
  label: string; type: string; value: unknown;
  onChange: (v: string) => void;
  step?: number; min?: number; max?: number;
}) {
  return (
    <div>
      <label className="text-zinc-500 block mb-0.5">{label}</label>
      <input
        type={type}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value)}
        step={step}
        min={min}
        max={max}
        className="w-full bg-zinc-800 text-zinc-200 px-1.5 py-0.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 text-[10px]"
      />
    </div>
  );
}

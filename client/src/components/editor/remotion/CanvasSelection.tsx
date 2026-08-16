import { useCallback, useEffect, useRef, useState } from "react";
import { useStore } from "../../../store";
import type { Overlay } from "../../../types";
import type { ElementLoc } from "../../../store/remotionEditorSlice";

const HANDLE =
  "w-2 h-2 bg-emerald-400 border border-zinc-950 rounded-sm absolute z-30";

/**
 * Element-level visual editing layer (Phase B). Listens for clicks on
 * `[data-rsl]` elements inside the Remotion Player, draws a selection ring
 * around the picked element, and exposes 8 drag handles that rewrite the
 * matching JSX `style={{ ... }}` literal via PATCH /source/element.
 *
 * Relies on the source-location Babel plugin
 * (`infographics/buildPlugins/sourceLocationPlugin.ts`) to inject
 * `data-rsl="<line>:<col>:<endLine>:<endCol>"` attributes into every JSX
 * element within `infographics/custom/**`. Without that plugin active, no
 * elements will be selectable - the layer simply renders nothing.
 */
export function CanvasSelection({
  frameStyle,
}: {
  overlay: Overlay;
  frameStyle: { left: string; top: string; width: string; height: string } | null;
}) {
  const selected = useStore((s) => s.remotionEditorSelectedElementLoc);
  const setSelected = useStore((s) => s.setRemotionEditorSelectedElement);
  const patchStyle = useStore((s) => s.patchSelectedElementStyle);

  const overlayRef = useRef<HTMLDivElement>(null);
  const [bbox, setBbox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  // Click-to-select inside the overlay container.
  const onCapture = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const node = target.closest<HTMLElement>("[data-rsl]");
      if (!node) {
        setSelected(null);
        setBbox(null);
        return;
      }
      const loc = parseLoc(node.dataset.rsl);
      if (!loc) return;
      e.preventDefault();
      e.stopPropagation();
      setSelected(loc);
    },
    [setSelected],
  );

  // Track the selected element's bounding rect on a rAF loop so
  // animation-driven movement keeps the ring aligned.
  useEffect(() => {
    if (!selected) {
      setBbox(null);
      return;
    }
    const overlayEl = overlayRef.current;
    if (!overlayEl) return;
    const selector = `[data-rsl="${locKey(selected)}"]`;
    let raf = 0;
    const tick = () => {
      const node = overlayEl.querySelector<HTMLElement>(selector);
      if (node) {
        const r = node.getBoundingClientRect();
        const parentR = overlayEl.getBoundingClientRect();
        setBbox({
          x: r.left - parentR.left,
          y: r.top - parentR.top,
          w: r.width,
          h: r.height,
        });
      } else {
        setBbox(null);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [selected]);

  const handleResizeStart = useCallback(
    (edge: string, e: React.MouseEvent) => {
      if (!bbox) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const start = { ...bbox };
      const onMove = (ev: MouseEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        let w = start.w;
        let h = start.h;
        if (edge.includes("e")) w = Math.max(4, start.w + dx);
        if (edge.includes("w")) w = Math.max(4, start.w - dx);
        if (edge.includes("s")) h = Math.max(4, start.h + dy);
        if (edge.includes("n")) h = Math.max(4, start.h - dy);
        // Visual feedback only during drag - no state writes per move.
        setBbox({ ...start, w, h });
      };
      const onUp = (ev: MouseEvent) => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        let w = start.w;
        let h = start.h;
        if (edge.includes("e")) w = Math.max(4, start.w + dx);
        if (edge.includes("w")) w = Math.max(4, start.w - dx);
        if (edge.includes("s")) h = Math.max(4, start.h + dy);
        if (edge.includes("n")) h = Math.max(4, start.h - dy);
        void patchStyle({ width: Math.round(w), height: Math.round(h) });
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [bbox, patchStyle],
  );

  if (!frameStyle) return null;

  return (
    <div
      ref={overlayRef}
      className="absolute pointer-events-none"
      style={frameStyle}
    >
      {/* Capture clicks anywhere inside the overlay box - but only when nothing
          else handles them. The actual hit-testing walks up to [data-rsl]. */}
      <div
        className="absolute inset-0 z-10 pointer-events-auto"
        onMouseDownCapture={onCapture}
        style={{ background: "transparent" }}
      />
      {bbox && (
        <div
          className="absolute outline outline-2 outline-emerald-400/80 pointer-events-auto"
          style={{ left: bbox.x, top: bbox.y, width: bbox.w, height: bbox.h }}
        >
          <div className={HANDLE} style={{ top: -4, left: -4, cursor: "nw-resize" }}
            onMouseDown={(e) => handleResizeStart("nw", e)} />
          <div className={HANDLE} style={{ top: -4, right: -4, cursor: "ne-resize" }}
            onMouseDown={(e) => handleResizeStart("ne", e)} />
          <div className={HANDLE} style={{ bottom: -4, left: -4, cursor: "sw-resize" }}
            onMouseDown={(e) => handleResizeStart("sw", e)} />
          <div className={HANDLE} style={{ bottom: -4, right: -4, cursor: "se-resize" }}
            onMouseDown={(e) => handleResizeStart("se", e)} />
        </div>
      )}
    </div>
  );
}

function parseLoc(raw: string | undefined): ElementLoc | null {
  if (!raw) return null;
  const parts = raw.split(":").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function locKey(loc: ElementLoc): string {
  return `${loc[0]}:${loc[1]}:${loc[2]}:${loc[3]}`;
}

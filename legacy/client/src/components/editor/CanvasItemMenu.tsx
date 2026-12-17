import { useEffect } from "react";
import { useStore } from "../../store";
import { useMenuPosition } from "../../lib/useMenuPosition";

/** A reference to a selectable item stacked under the cursor on the canvas. */
export interface CanvasItemRef {
  id: string;
  kind: "clip" | "overlay";
}

/**
 * Right-click menu for the video canvas. Lists every clip / overlay stacked
 * under the cursor (topmost first) so the user can reach items hidden beneath
 * a full-frame layer and pick which one to manipulate.
 *
 * Positions itself at (x, y) and closes on outside click / Escape.
 */
export function CanvasItemMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number;
  y: number;
  items: CanvasItemRef[];
  onClose: () => void;
}) {
  const tracks = useStore((s) => s.tracks);
  const selectClip = useStore((s) => s.selectClip);
  const selectOverlay = useStore((s) => s.selectOverlay);
  const selectedClipId = useStore((s) => s.selectedClipId);
  const selectedOverlayId = useStore((s) => s.selectedOverlayId);
  const openRemotionEditor = useStore((s) => s.openRemotionEditor);
  const { ref, style } = useMenuPosition<HTMLDivElement>(x, y);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // Resolve each stacked ref to a display row against current store state.
  const rows = items
    .map((item) => {
      if (item.kind === "clip") {
        for (const track of tracks) {
          const clip = track.clips.find((c) => c.id === item.id);
          if (clip) {
            return {
              ...item,
              label: clip.fileName || "Clip",
              sublabel: track.name,
              selected: selectedClipId === clip.id,
            };
          }
        }
        return null;
      }
      for (const track of tracks) {
        const overlay = (track.overlays || []).find((o) => o.id === item.id);
        if (overlay) {
          const component = overlay.component ?? "";
          return {
            ...item,
            label: overlay.name || component || "Graphic",
            sublabel: track.name,
            selected: selectedOverlayId === overlay.id,
            customHash: component.startsWith("custom.")
              ? component.slice("custom.".length)
              : null,
          };
        }
      }
      return null;
    })
    .filter(Boolean) as Array<
    CanvasItemRef & {
      label: string;
      sublabel: string;
      selected: boolean;
      customHash?: string | null;
    }
  >;

  const select = (item: CanvasItemRef) => {
    if (item.kind === "clip") {
      selectClip(item.id);
      selectOverlay(null);
    } else {
      selectOverlay(item.id);
      selectClip(null);
    }
    onClose();
  };

  return (
    <div
      ref={ref}
      className="fixed z-50 min-w-[220px] max-w-[320px] bg-zinc-900 border border-zinc-700 rounded shadow-xl py-1 text-xs text-zinc-200"
      style={style}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="px-3 py-1 text-[10px] uppercase tracking-wide text-zinc-500">
        {rows.length === 1 ? "Item under cursor" : "Items under cursor"}
      </div>
      {rows.length === 0 && (
        <div className="px-3 py-1.5 text-zinc-500">Nothing here</div>
      )}
      {rows.map((row) => (
        <div
          key={row.id}
          className={`w-full flex items-center gap-2 px-3 py-1.5 hover:bg-zinc-800 cursor-pointer ${
            row.selected ? "bg-zinc-800/60" : ""
          }`}
          onClick={() => select(row)}
        >
          <span
            className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
              row.kind === "clip" ? "bg-sky-500" : "bg-purple-500"
            }`}
          />
          <span className="flex-1 min-w-0">
            <span className="block truncate">{row.label}</span>
            <span className="block truncate text-[10px] text-zinc-500">
              {row.kind === "clip" ? "Video" : "Graphic"}
              {row.sublabel ? ` · ${row.sublabel}` : ""}
            </span>
          </span>
          {row.selected && (
            <span className="text-[10px] text-blue-400 flex-shrink-0">✓</span>
          )}
          {row.customHash && (
            <button
              type="button"
              className="text-[10px] text-zinc-400 hover:text-white flex-shrink-0"
              title="Edit component code"
              onClick={(e) => {
                e.stopPropagation();
                void openRemotionEditor(row.customHash!, {
                  scope: "overlay",
                  overlayId: row.id,
                });
                onClose();
              }}
            >
              Edit code
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

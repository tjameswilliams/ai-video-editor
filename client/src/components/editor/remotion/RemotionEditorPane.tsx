import { useEffect, useRef, useState } from "react";
import { useStore } from "../../../store";
import { RemotionEditorHeader } from "./RemotionEditorHeader";
import { RemotionEditorSourcePane } from "./RemotionEditorSourcePane";
import { RemotionEditorCanvasPane } from "./RemotionEditorCanvasPane";
import { RemotionEditorIssuesPane } from "./RemotionEditorIssuesPane";

/**
 * Full-pane Remotion editor. Mounts when `editingComponentHash` is set on the
 * store; replaces the project editor in EditorPane.
 *
 * Layout:
 *   ┌──────────────────── Header (h-12) ─────────────────────┐
 *   │ Source (CodeMirror, w-1/2) │ Canvas (Player, w-1/2)    │
 *   ├────────────────────── Issues (max-h-32) ───────────────┤
 *   └────────────────────────────────────────────────────────┘
 *
 * The split-pane is resizable by dragging the divider — pattern from App.tsx.
 */
export function RemotionEditorPane() {
  const editing = useStore((s) => s.editingComponentHash);
  const [splitPct, setSplitPct] = useState(50);
  const dragging = useRef(false);

  useEffect(() => {
    if (!dragging.current) return;
    const onUp = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, []);

  if (!editing) return null;

  const onDividerDown = (e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startPct = splitPct;
    const containerW = (e.currentTarget.parentElement?.clientWidth ?? 1000) || 1;
    const onMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const dx = ev.clientX - startX;
      const pct = startPct + (dx / containerW) * 100;
      setSplitPct(Math.max(20, Math.min(80, pct)));
    };
    const onUp = () => {
      dragging.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div className="h-full flex flex-col bg-zinc-950">
      <RemotionEditorHeader />
      <div className="flex-1 min-h-0 flex">
        <div style={{ width: `${splitPct}%` }} className="min-w-0 border-r border-zinc-800">
          <RemotionEditorSourcePane />
        </div>
        <div
          className="w-1 cursor-col-resize hover:bg-blue-500/30 active:bg-blue-500/50 shrink-0"
          onMouseDown={onDividerDown}
        />
        <div style={{ width: `calc(${100 - splitPct}% - 4px)` }} className="min-w-0">
          <RemotionEditorCanvasPane />
        </div>
      </div>
      <RemotionEditorIssuesPane />
    </div>
  );
}

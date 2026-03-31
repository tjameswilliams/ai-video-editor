import { useStore } from "../../store";
import type { Transition } from "../../types";

const TRANSITION_TYPES = [
  { value: "crossfade", label: "Crossfade" },
  { value: "fadeBlack", label: "Fade Black" },
  { value: "wipeLeft", label: "Wipe Left" },
  { value: "wipeRight", label: "Wipe Right" },
  { value: "wipeUp", label: "Wipe Up" },
  { value: "wipeDown", label: "Wipe Down" },
  { value: "slideLeft", label: "Slide Left" },
  { value: "slideRight", label: "Slide Right" },
  { value: "slideUp", label: "Slide Up" },
  { value: "slideDown", label: "Slide Down" },
  { value: "zoomIn", label: "Zoom In" },
  { value: "push", label: "Push" },
];

export function TransitionPicker({
  transition,
  onClose,
}: {
  transition: Transition;
  onClose: () => void;
}) {
  const updateTransition = useStore((s) => s.updateTransition);
  const deleteTransition = useStore((s) => s.deleteTransition);

  return (
    <div className="border-t border-zinc-800 bg-zinc-900 p-3 max-h-48 overflow-y-auto">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-zinc-300">Transition</span>
        <div className="flex gap-1">
          <button
            onClick={() => { deleteTransition(transition.id); onClose(); }}
            className="text-[10px] text-red-400 hover:text-red-300 px-1"
          >
            Remove
          </button>
          <button onClick={onClose} className="text-[10px] text-zinc-500 hover:text-zinc-300 px-1">
            Close
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[10px]">
        <div>
          <label className="text-zinc-500 block mb-0.5">Type</label>
          <select
            value={transition.type}
            onChange={(e) => updateTransition(transition.id, { type: e.target.value })}
            className="w-full bg-zinc-800 text-zinc-200 px-1 py-0.5 rounded border border-zinc-700 text-[10px]"
          >
            {TRANSITION_TYPES.map((t) => (
              <option key={t.value} value={t.value}>{t.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="text-zinc-500 block mb-0.5">Duration (s)</label>
          <input
            type="number"
            value={transition.duration}
            step={0.1}
            min={0.1}
            max={5}
            onChange={(e) => updateTransition(transition.id, { duration: Number(e.target.value) })}
            className="w-full bg-zinc-800 text-zinc-200 px-1.5 py-0.5 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 text-[10px]"
          />
        </div>
      </div>
    </div>
  );
}

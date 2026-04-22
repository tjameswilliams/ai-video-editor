import { useMemo, useState } from "react";
import { Player } from "@remotion/player";
import { InfographicFrame } from "infographics/Composition";
import { MANIFEST } from "infographics/manifest";
import type { ComponentManifest, Category } from "infographics/manifest";
import { useStore } from "../../store";

/**
 * Library drawer: groups every registered infographic component by category,
 * shows a live Player thumbnail of exampleProps at the component's
 * thumbnailFrame, and inserts at the current playhead on click.
 *
 * Designed to sit in the editor sidebar. Keep this cheap — each tile mounts
 * a Player but none plays; Remotion renders a single frame and keeps it.
 */
export function InfographicLibrary({ onClose }: { onClose?: () => void }) {
  const [category, setCategory] = useState<Category | "all">("all");
  const createOverlay = useStore((s) => s.createOverlay);
  const currentTime = useStore((s) => s.currentTime);

  const groups = useMemo(() => {
    const entries = Object.values(MANIFEST);
    const cats: Category[] = ["annotation", "branding", "dataViz", "captions", "audio", "code", "list", "legacy"];
    return cats
      .map((c) => ({ category: c, items: entries.filter((m) => m.category === c) }))
      .filter((g) => g.items.length > 0);
  }, []);

  const insert = async (m: ComponentManifest) => {
    const rec = m.recommendedSize || { width: 40, height: 20 };
    const legacyType = m.id.startsWith("text.") ? "text"
      : m.id.startsWith("image.") ? "image"
      : "shape";
    await createOverlay({
      type: legacyType,
      component: m.id,
      schemaVersion: 1,
      name: m.name,
      startTime: currentTime,
      endTime: currentTime + m.defaultDuration,
      x: 50, y: 50,
      width: rec.width, height: rec.height,
      properties: m.exampleProps,
    });
  };

  const visibleGroups = category === "all" ? groups : groups.filter((g) => g.category === category);

  return (
    <div className="flex flex-col h-full bg-zinc-900 border-l border-zinc-800 w-[320px]">
      <div className="flex items-center justify-between p-2 border-b border-zinc-800">
        <span className="text-xs font-semibold text-zinc-300">Infographics</span>
        {onClose && (
          <button
            onClick={onClose}
            className="text-[10px] text-zinc-500 hover:text-zinc-300 px-1"
          >
            Close
          </button>
        )}
      </div>
      <div className="flex gap-1 px-2 py-1.5 border-b border-zinc-800 overflow-x-auto">
        {(["all", "annotation", "branding", "dataViz", "captions", "audio", "code", "list", "legacy"] as const).map((c) => (
          <button
            key={c}
            onClick={() => setCategory(c)}
            className={`text-[10px] px-2 py-0.5 rounded whitespace-nowrap ${
              category === c
                ? "bg-blue-600 text-white"
                : "bg-zinc-800 text-zinc-400 hover:bg-zinc-700"
            }`}
          >
            {c}
          </button>
        ))}
      </div>
      <div className="flex-1 overflow-y-auto p-2 space-y-4">
        {visibleGroups.map((g) => (
          <div key={g.category}>
            <div className="text-[10px] uppercase tracking-wide text-zinc-500 mb-1.5">
              {g.category}
            </div>
            <div className="grid grid-cols-2 gap-2">
              {g.items.map((m) => (
                <LibraryTile key={m.id} manifest={m} onPick={() => insert(m)} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function LibraryTile({
  manifest,
  onPick,
}: {
  manifest: ComponentManifest;
  onPick: () => void;
}) {
  const rec = manifest.recommendedSize || { width: 60, height: 40 };
  // Tile renders the component at a reasonable aspect by using recommendedSize
  // as the composition ratio. Players don't need to match the final export size.
  const compW = Math.max(200, Math.round(rec.width * 20));
  const compH = Math.max(120, Math.round(rec.height * 20));
  const initialFrame = manifest.thumbnailFrame ?? 15;

  return (
    <button
      onClick={onPick}
      className="group flex flex-col bg-zinc-950 border border-zinc-800 rounded overflow-hidden hover:border-blue-500 transition-colors text-left"
      title={manifest.description}
    >
      <div className="aspect-[16/9] w-full bg-black overflow-hidden">
        <Player
          component={InfographicFrame}
          compositionWidth={compW}
          compositionHeight={compH}
          durationInFrames={Math.max(60, initialFrame + 30)}
          fps={30}
          inputProps={{ component: manifest.id, props: manifest.exampleProps }}
          controls={false}
          loop={false}
          clickToPlay={false}
          doubleClickToFullscreen={false}
          spaceKeyToPlayOrPause={false}
          initialFrame={initialFrame}
          style={{ width: "100%", height: "100%" }}
        />
      </div>
      <div className="p-1.5">
        <div className="text-[10px] font-semibold text-zinc-200 truncate">
          {manifest.name}
        </div>
        <div className="text-[9px] text-zinc-500 truncate">{manifest.id}</div>
      </div>
    </button>
  );
}

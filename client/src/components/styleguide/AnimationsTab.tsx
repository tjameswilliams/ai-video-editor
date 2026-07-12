import { useState } from "react";
import { Player } from "@remotion/player";
import { getComponent } from "infographics/registry";
import { useStore } from "../../store";
import type { StyleguideAnimation } from "../../types";

export function AnimationsTab() {
  const sg = useStore((s) => s.activeStyleguide);
  const sendChatMessage = useStore((s) => s.sendChatMessage);
  const updateStyleguideAnimation = useStore((s) => s.updateStyleguideAnimation);
  const deleteStyleguideAnimation = useStore((s) => s.deleteStyleguideAnimation);

  if (!sg) return null;
  const anims = sg.animations ?? [];

  const handleCreate = () => {
    sendChatMessage(
      "Let's create a new reusable animation for this styleguide. Ask me what it should look like (purpose, timing, colors), then call save_animation_to_styleguide with a kebab-case slug and a human name once we've agreed on the brief.",
    );
  };

  return (
    <div className="h-full flex flex-col">
      <div className="h-12 px-4 flex items-center gap-3 border-b border-zinc-800 shrink-0 bg-zinc-900">
        <button
          onClick={handleCreate}
          className="text-xs px-3 py-1 rounded bg-blue-600 hover:bg-blue-500 text-white"
        >
          + New animation via chat
        </button>
        <div className="flex-1" />
        <div className="text-[11px] text-zinc-500">{anims.length} animation{anims.length === 1 ? "" : "s"}</div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto p-4">
        {anims.length === 0 ? (
          <div className="h-full flex items-center justify-center text-zinc-600 text-sm text-center px-8">
            <div>
              No reusable animations yet.
              <div className="text-[11px] text-zinc-700 mt-2">
                Click the button above to ask the LLM to create one. Named animations here can be referenced by the project editor LLM when this styleguide is attached to a project.
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
            {anims.map((anim) => (
              <AnimationCard
                key={anim.id}
                anim={anim}
                onRename={(name) => updateStyleguideAnimation(anim.id, { name })}
                onRedescribe={(description) => updateStyleguideAnimation(anim.id, { description })}
                onDelete={() => deleteStyleguideAnimation(anim.id)}
                onEditCode={() =>
                  useStore.getState().openRemotionEditor(anim.componentHash, {
                    scope: "styleguide-animation",
                    animationId: anim.id,
                    defaultDurationSeconds: anim.defaultDurationSeconds ?? 3,
                  })
                }
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function AnimationCard({
  anim,
  onRename,
  onRedescribe,
  onDelete,
  onEditCode,
}: {
  anim: StyleguideAnimation;
  onRename: (name: string) => void;
  onRedescribe: (description: string) => void;
  onDelete: () => void;
  onEditCode: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [nameDraft, setNameDraft] = useState(anim.name);
  const [descDraft, setDescDraft] = useState(anim.description ?? "");

  const componentId = `custom.${anim.componentHash}`;
  const Comp = getComponent(componentId);
  const duration = anim.defaultDurationSeconds ?? 3;
  const fps = 30;

  const commitName = () => {
    const trimmed = nameDraft.trim();
    if (trimmed && trimmed !== anim.name) onRename(trimmed);
  };
  const commitDesc = () => {
    if ((anim.description ?? "") !== descDraft) onRedescribe(descDraft);
  };

  return (
    <div
      className="rounded border border-zinc-800 bg-zinc-900 overflow-hidden flex flex-col group"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div className="aspect-video bg-black flex items-center justify-center overflow-hidden">
        {hover && Comp ? (
          <Player
            component={Comp}
            compositionWidth={1920}
            compositionHeight={1080}
            durationInFrames={Math.max(1, Math.round(duration * fps))}
            fps={fps}
            autoPlay
            loop
            controls={false}
            clickToPlay={false}
            doubleClickToFullscreen={false}
            spaceKeyToPlayOrPause={false}
            style={{ width: "100%", height: "100%" }}
          />
        ) : (
          <img
            src={`/api/custom-components/${anim.componentHash}/preview`}
            alt={anim.name}
            style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }}
          />
        )}
      </div>
      <div className="p-2 text-[11px] space-y-1.5">
        <input
          type="text"
          value={nameDraft}
          onChange={(e) => setNameDraft(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          className="w-full bg-zinc-800 text-zinc-200 px-2 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500"
        />
        <div className="text-[10px] text-zinc-500 font-mono truncate" title={anim.slug}>
          slug: {anim.slug}
        </div>
        <textarea
          rows={2}
          value={descDraft}
          onChange={(e) => setDescDraft(e.target.value)}
          onBlur={commitDesc}
          placeholder="Description (optional)"
          className="w-full bg-zinc-800 text-zinc-200 px-2 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500 resize-none"
        />
        <div className="flex justify-end gap-3">
          <button
            onClick={onEditCode}
            className="text-zinc-400 hover:text-blue-300"
            title="Open the Remotion code editor for this animation"
          >
            Edit code
          </button>
          <button
            onClick={() => {
              if (confirm(`Remove "${anim.name}" from this styleguide?`)) onDelete();
            }}
            className="text-zinc-500 hover:text-red-400"
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

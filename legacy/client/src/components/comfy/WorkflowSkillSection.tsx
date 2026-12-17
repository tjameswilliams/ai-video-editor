import { useCallback, useEffect, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * A workflow's SKILL: the "when to use" line shown to the agent every turn,
 * plus the prompting guide it loads before writing a prompt for this
 * workflow. "Research" runs the skill agent on the server, which searches the
 * web for current prompting guidance for the workflow's models; it runs
 * detached, so this polls while a build is in flight.
 */

interface SkillState {
  status: "none" | "building" | "ready" | "error";
  whenToUse: string;
  skill: string;
  sources: Array<{ title: string; url: string }>;
  error: string | null;
  updatedAt: string | null;
  log: string[];
}

const mdComponents = {
  h2: (p: { children?: ReactNode }) => <h4 className="text-[10px] font-semibold text-zinc-200 mt-2 mb-0.5">{p.children}</h4>,
  h3: (p: { children?: ReactNode }) => <h5 className="text-[10px] font-medium text-zinc-300 mt-1.5 mb-0.5">{p.children}</h5>,
  p: (p: { children?: ReactNode }) => <p className="text-[10px] text-zinc-400 mb-1 leading-relaxed">{p.children}</p>,
  ul: (p: { children?: ReactNode }) => <ul className="list-disc ml-3.5 mb-1 text-[10px] text-zinc-400 space-y-0.5">{p.children}</ul>,
  ol: (p: { children?: ReactNode }) => <ol className="list-decimal ml-3.5 mb-1 text-[10px] text-zinc-400 space-y-0.5">{p.children}</ol>,
  code: (p: { children?: ReactNode }) => <code className="text-[9px] bg-zinc-800 px-1 rounded text-zinc-300">{p.children}</code>,
  pre: (p: { children?: ReactNode }) => <pre className="text-[9px] bg-zinc-950 p-1.5 rounded mb-1 whitespace-pre-wrap">{p.children}</pre>,
};

const btn = "text-[9px] px-2 py-1 rounded bg-zinc-700 text-zinc-300 hover:bg-zinc-600 disabled:opacity-50";
const primaryBtn = "text-[9px] px-2 py-1 rounded bg-blue-600/80 hover:bg-blue-500 text-white disabled:opacity-50";

export function WorkflowSkillSection({ wfId, onChanged }: { wfId: string; onChanged: () => void }) {
  const [skill, setSkill] = useState<SkillState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [whenToUse, setWhenToUse] = useState("");
  const [body, setBody] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/plugins/comfyui/workflows/${wfId}/skill`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSkill(await res.json());
    } catch (e) {
      setError((e as Error).message);
    }
  }, [wfId]);

  useEffect(() => { void load(); }, [load]);

  const building = skill?.status === "building";
  useEffect(() => {
    if (!building) return;
    const t = setInterval(async () => {
      const res = await fetch(`/api/plugins/comfyui/workflows/${wfId}/skill`).catch(() => null);
      if (!res?.ok) return;
      const next = await res.json() as SkillState;
      setSkill(next);
      if (next.status !== "building") onChanged();
    }, 2000);
    return () => clearInterval(t);
  }, [building, wfId, onChanged]);

  if (!skill) return <div className="text-[9px] text-zinc-600">{error ?? "Loading skill..."}</div>;

  const research = async () => {
    setError(null);
    const res = await fetch(`/api/plugins/comfyui/workflows/${wfId}/skill/build`, { method: "POST" });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error ?? "Could not start research");
    await load();
  };

  const startEdit = () => {
    setWhenToUse(skill.whenToUse);
    setBody(skill.skill);
    setEditing(true);
  };

  const saveEdit = async () => {
    await fetch(`/api/plugins/comfyui/workflows/${wfId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ usageNotes: whenToUse.trim() || null, promptGuide: body }),
    });
    setEditing(false);
    await load();
    onChanged();
  };

  const inputCls = "w-full bg-zinc-900 text-zinc-200 text-[10px] px-1.5 py-1 rounded border border-zinc-700 focus:outline-none focus:border-blue-500";

  return (
    <div className="mt-2 pt-2 border-t border-zinc-700/60 space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="text-[9px] text-zinc-400 font-medium">Prompting skill</span>
        <SkillBadge status={skill.status} hasSkill={!!skill.skill} />
        {skill.updatedAt && !building && (
          <span className="text-[9px] text-zinc-600">updated {new Date(skill.updatedAt).toLocaleDateString()}</span>
        )}
      </div>
      <div className="text-[9px] text-zinc-600">
        Researched from current guidance for this workflow's models. The agent loads it before it writes a prompt for this workflow.
      </div>

      {building && skill.log.length > 0 && (
        <ul className="text-[9px] text-zinc-500 font-mono space-y-0.5">
          {skill.log.slice(-5).map((line, i) => <li key={i} className="truncate">{line}</li>)}
        </ul>
      )}
      {skill.status === "error" && skill.error && (
        <div className="text-[9px] text-red-400">Research failed: {skill.error}</div>
      )}
      {error && <div className="text-[9px] text-red-400">{error}</div>}

      {editing ? (
        <div className="space-y-1.5">
          <div>
            <label className="text-[9px] text-zinc-500 block mb-0.5">When to use (shown to the agent every turn)</label>
            <textarea value={whenToUse} onChange={(e) => setWhenToUse(e.target.value)} rows={2} className={`${inputCls} resize-none`} />
          </div>
          <div>
            <label className="text-[9px] text-zinc-500 block mb-0.5">Prompting guide (markdown)</label>
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              rows={14}
              spellCheck={false}
              className={`${inputCls} font-mono resize-y`}
            />
          </div>
          <div className="flex gap-2">
            <button onClick={() => void saveEdit()} className={primaryBtn}>Save skill</button>
            <button onClick={() => setEditing(false)} className={btn}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          {skill.whenToUse && (
            <div className="text-[10px] text-zinc-300 bg-zinc-900/60 rounded px-1.5 py-1">
              <span className="text-[9px] text-zinc-500">When to use: </span>{skill.whenToUse}
            </div>
          )}
          {skill.skill && (
            <div>
              <button onClick={() => setShowGuide(!showGuide)} className="text-[9px] text-blue-400 hover:text-blue-300">
                {showGuide ? "Hide prompting guide" : "Show prompting guide"}
              </button>
              {showGuide && (
                <div className="mt-1 bg-zinc-900/60 rounded px-2 py-1.5 max-h-80 overflow-y-auto">
                  <Markdown remarkPlugins={[remarkGfm]} components={mdComponents as never}>{skill.skill}</Markdown>
                </div>
              )}
            </div>
          )}
          {skill.sources.length > 0 && (
            <div className="text-[9px] text-zinc-500">
              Sources:{" "}
              {skill.sources.map((s, i) => (
                <span key={s.url}>
                  {i > 0 && ", "}
                  <a href={s.url} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">{s.title}</a>
                </span>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <button onClick={() => void research()} disabled={building} className={skill.skill ? btn : primaryBtn}>
              {building ? "Researching..." : skill.skill ? "Research again" : "Research skill"}
            </button>
            <button onClick={startEdit} disabled={building} className={btn}>{skill.skill ? "Edit" : "Write it myself"}</button>
          </div>
        </>
      )}
    </div>
  );
}

export function SkillBadge({ status, hasSkill }: { status: string | null | undefined; hasSkill: boolean }) {
  if (status === "building") {
    return <span className="text-[9px] px-1 py-0.5 rounded bg-amber-600/20 text-amber-400 shrink-0">researching</span>;
  }
  if (hasSkill) {
    return <span className="text-[9px] px-1 py-0.5 rounded bg-emerald-600/20 text-emerald-400 shrink-0">skill</span>;
  }
  if (status === "error") {
    return <span className="text-[9px] px-1 py-0.5 rounded bg-red-600/20 text-red-400 shrink-0">skill failed</span>;
  }
  return <span className="text-[9px] px-1 py-0.5 rounded bg-zinc-700/40 text-zinc-500 shrink-0">no skill</span>;
}

/**
 * The workflow mapping panel: agent transcript on the left, live field table on
 * the right.
 *
 * The table is not a read-only render of the agent's output - it's the second
 * input surface. Changing a requirement dropdown PATCHes the draft and records
 * the change as a message in the transcript, so the agent sees the decision on
 * its next turn and can rewrite that field's guidance to match. That's what
 * keeps the two halves one state rather than a conversation and a form that
 * drift apart.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { parseSSEStream } from "../../lib/sseParser";
import type {
  FieldRequirement, MapIssue, MappingSessionState, MappingTranscriptEntry,
  WorkflowInputField, WorkflowDryRunResult,
} from "../../types";

const REQUIREMENT_OPTIONS: Array<{ value: FieldRequirement; label: string; hint: string }> = [
  { value: "always", label: "Always", hint: "Agent must set this every run" },
  { value: "when_asked", label: "When asked", hint: "Only when the request calls for it" },
  { value: "never", label: "Never", hint: "Agent can never touch this" },
];

const REQUIREMENT_STYLE: Record<FieldRequirement, string> = {
  always: "bg-emerald-600/20 text-emerald-300 border-emerald-600/40",
  when_asked: "bg-amber-600/20 text-amber-300 border-amber-600/40",
  never: "bg-zinc-700/40 text-zinc-500 border-zinc-600/40",
};

const LENGTH_ROLES = ["duration", "frames"];
function isLengthRole(role: string): boolean { return LENGTH_ROLES.includes(role); }
/** Mirrors unitOf() on the server: the unit assumed when none is declared. */
function inferUnit(role: string): string { return role === "frames" ? "frames" : "seconds"; }

/** Compact one-liners for the agent's tool calls. */
function describeTool(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "find_nodes": return `searched nodes for "${args.query ?? ""}"`;
    case "inspect_node": return `inspected node ${args.node_id}`;
    case "get_node_schema": return `read ${args.class_type} schema from ComfyUI`;
    case "list_mapped_workflows": return "reviewed existing workflow maps";
    case "set_field": {
      const slots = args.slots as Array<unknown> | undefined;
      const where = slots?.length
        ? `${slots.length} reference slots`
        : (args.targets as Array<{ node_id: string; input: string }> ?? []).map((t) => `${t.node_id}.${t.input}`).join(", ");
      return `mapped ${args.key} → ${where} (${args.requirement})`;
    }
    case "remove_field": return `removed field ${args.key}`;
    case "set_workflow_meta": return "set workflow metadata";
    case "dry_run": return "ran a dry run";
    case "ask_user": return "asked a question";
    default: return name;
  }
}

export function WorkflowMappingPanel({ workflowId, trigger, context, onClose, onAccepted }: {
  workflowId: string;
  trigger?: "upload" | "replace" | "manual" | "failure";
  context?: string | null;
  onClose: () => void;
  onAccepted: () => void;
}) {
  const [state, setState] = useState<MappingSessionState | null>(null);
  const [transcript, setTranscript] = useState<MappingTranscriptEntry[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [input, setInput] = useState("");
  const [dryRun, setDryRun] = useState<WorkflowDryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const startedRef = useRef(false);

  const scrollToEnd = useCallback(() => {
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    });
  }, []);

  /** Run one agent turn, streaming its narration and activity into the transcript. */
  const runTurn = useCallback(async (sessionId: string, message: string | null) => {
    setStreaming(true);
    setLiveText("");
    setError(null);
    let acc = "";
    try {
      const url = `/api/plugins/comfyui/map-sessions/${sessionId}/stream${message ? `?message=${encodeURIComponent(message)}` : ""}`;
      const res = await fetch(url);
      if (!res.body) throw new Error("No response stream");
      await parseSSEStream(res.body.getReader(), {
        onEvent: (ev) => {
          const type = ev.type as string;
          if (type === "content") {
            acc += String(ev.text ?? "");
            setLiveText(acc);
            scrollToEnd();
          } else if (type === "tool_call_result") {
            const name = String(ev.name ?? "");
            const args = (ev.args ?? {}) as Record<string, unknown>;
            setTranscript((t) => [...t, { kind: "tool", name, args }]);
            if (name === "dry_run" && ev.success) setDryRun(ev.result as WorkflowDryRunResult);
            scrollToEnd();
          } else if (type === "mapping_state") {
            setState(ev as unknown as MappingSessionState);
          } else if (type === "error") {
            setError(String(ev.message ?? "Agent error"));
          }
        },
        onError: (e) => setError(e.message),
      });
      if (acc.trim()) setTranscript((t) => [...t, { kind: "assistant", text: acc }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLiveText("");
      setStreaming(false);
      scrollToEnd();
    }
  }, [scrollToEnd]);

  // Open (or resume) the session, then run the opening turn for a fresh one.
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    (async () => {
      try {
        const res = await fetch(`/api/plugins/comfyui/workflows/${workflowId}/map-sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ trigger: trigger ?? "manual", context: context ?? undefined }),
        });
        const session = (await res.json()) as MappingSessionState & { error?: string };
        if (session.error) { setError(session.error); return; }
        setState(session);

        if (session.resumed) {
          const detail = await fetch(`/api/plugins/comfyui/map-sessions/${session.sessionId}`).then((r) => r.json());
          setTranscript(detail.transcript ?? []);
          // A resumed session that already asked something is waiting on the
          // user, so don't burn a turn re-running the agent.
          if (!detail.pendingQuestion) await runTurn(session.sessionId, null);
        } else {
          await runTurn(session.sessionId, null);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [workflowId, trigger, context, runTurn]);

  const send = useCallback(async (text: string) => {
    if (!state || streaming || !text.trim()) return;
    setTranscript((t) => [...t, { kind: "user", text }]);
    setInput("");
    scrollToEnd();
    await runTurn(state.sessionId, text);
  }, [state, streaming, runTurn, scrollToEnd]);

  /** Table edit → PATCH the draft; the server records it as a message too. */
  const editField = useCallback(async (key: string, patch: Record<string, unknown>) => {
    if (!state) return;
    const res = await fetch(`/api/plugins/comfyui/map-sessions/${state.sessionId}/field`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, ...patch }),
    });
    if (res.ok) {
      setState(await res.json());
      setDryRun(null);
    }
  }, [state]);

  const doDryRun = useCallback(async () => {
    if (!state) return;
    const res = await fetch(`/api/plugins/comfyui/map-sessions/${state.sessionId}/dry-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    setDryRun(await res.json());
  }, [state]);

  const accept = useCallback(async () => {
    if (!state) return;
    setAccepting(true);
    try {
      const res = await fetch(`/api/plugins/comfyui/map-sessions/${state.sessionId}/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workflowType: state.meta?.workflowType,
          description: state.meta?.description,
        }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? "Could not save the map"); return; }
      onAccepted();
      onClose();
    } finally {
      setAccepting(false);
    }
  }, [state, onAccepted, onClose]);

  const errors = (state?.issues ?? []).filter((i) => i.severity === "error");
  const warnings = (state?.issues ?? []).filter((i) => i.severity === "warning");
  const fields = state?.draft?.fields ?? [];
  const settable = fields.filter((f) => f.requirement !== "never");
  const fixed = fields.filter((f) => f.requirement === "never");

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="flex h-full max-h-[85vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
          <div className="min-w-0">
            <div className="truncate text-sm text-zinc-200">
              Map inputs - {state?.workflowName ?? "…"}
            </div>
            <div className="text-[10px] text-zinc-500">
              {state?.summary ?? "starting session…"}
              {state?.draft?.fps ? ` · ${state.draft.fps} fps` : ""}
              {state?.resumed && " · resumed"}
            </div>
          </div>
          <button onClick={onClose} className="rounded px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200">
            Close
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* Transcript */}
          <div className="flex min-w-0 flex-1 flex-col border-r border-zinc-800">
            <div ref={scrollRef} className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
              {transcript.map((entry, i) => (
                <TranscriptRow key={i} entry={entry} />
              ))}
              {liveText && (
                <div className="whitespace-pre-wrap text-xs leading-relaxed text-zinc-300">{liveText}</div>
              )}
              {streaming && !liveText && (
                <div className="text-[11px] text-zinc-500">working…</div>
              )}
              {error && (
                <div className="rounded border border-red-800/50 bg-red-950/30 px-2 py-1.5 text-[11px] text-red-300">
                  {error}
                </div>
              )}
            </div>

            {state?.pendingQuestion && !streaming && (
              <div className="border-t border-zinc-800 bg-zinc-950/60 px-4 py-2.5">
                <div className="mb-1.5 text-xs text-amber-300">{state.pendingQuestion.question}</div>
                <div className="flex flex-wrap gap-1.5">
                  {state.pendingQuestion.options.map((opt) => (
                    <button
                      key={opt}
                      onClick={() => send(opt)}
                      className="rounded-full border border-zinc-600 bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-200 hover:border-blue-500 hover:bg-zinc-700"
                    >
                      {opt}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex gap-2 border-t border-zinc-800 px-4 py-2.5">
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(input); } }}
                disabled={streaming}
                placeholder={streaming ? "agent is working…" : "Reply, or tell it what to change…"}
                className="flex-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-blue-500 focus:outline-none disabled:opacity-50"
              />
              <button
                onClick={() => send(input)}
                disabled={streaming || !input.trim()}
                className="rounded bg-blue-600/80 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40"
              >
                Send
              </button>
            </div>
          </div>

          {/* Field table */}
          <div className="flex w-[380px] shrink-0 flex-col overflow-y-auto bg-zinc-950/40">
            <div className="px-3 py-2 text-[10px] uppercase tracking-wide text-zinc-500">
              Agent-settable fields
            </div>

            {settable.length === 0 && (
              <div className="px-3 pb-3 text-[11px] text-zinc-600">
                No fields mapped yet.
              </div>
            )}

            {settable.map((field) => (
              <FieldRow
                key={field.key}
                field={field}
                issues={(state?.issues ?? []).filter((i) => i.fieldKey === field.key)}
                disabled={streaming}
                onChange={(patch) => editField(field.key, patch)}
              />
            ))}

            {fixed.length > 0 && (
              <details className="border-t border-zinc-800 px-3 py-2">
                <summary className="cursor-pointer text-[10px] uppercase tracking-wide text-zinc-600">
                  Never touched ({fixed.length})
                </summary>
                <div className="mt-1.5 space-y-1">
                  {fixed.map((f) => (
                    <div key={f.key} className="flex items-center justify-between text-[10px] text-zinc-500">
                      <span className="truncate">{f.label}</span>
                      <button
                        onClick={() => editField(f.key, { requirement: "when_asked" })}
                        className="shrink-0 text-zinc-600 hover:text-zinc-300"
                      >
                        expose
                      </button>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {dryRun && <DryRunReport result={dryRun} />}

            <div className="mt-auto space-y-1.5 border-t border-zinc-800 p-3">
              {errors.length > 0 && (
                <div className="rounded border border-red-800/50 bg-red-950/30 px-2 py-1.5 text-[10px] text-red-300">
                  {errors.length} error{errors.length === 1 ? "" : "s"} must be fixed before saving.
                  <div className="mt-1 text-red-400/80">{errors[0].message}</div>
                </div>
              )}
              {warnings.length > 0 && errors.length === 0 && (
                <div className="rounded border border-amber-800/40 bg-amber-950/20 px-2 py-1.5 text-[10px] text-amber-300/90">
                  {warnings.length} warning{warnings.length === 1 ? "" : "s"} - safe to save, worth a look.
                </div>
              )}
              <div className="flex gap-2">
                <button
                  onClick={doDryRun}
                  disabled={streaming || fields.length === 0}
                  className="flex-1 rounded bg-zinc-700 px-2 py-1.5 text-[11px] text-zinc-200 hover:bg-zinc-600 disabled:opacity-40"
                >
                  Dry run
                </button>
                <button
                  onClick={accept}
                  disabled={streaming || accepting || errors.length > 0 || fields.length === 0}
                  className="flex-1 rounded bg-emerald-600/80 px-2 py-1.5 text-[11px] text-white hover:bg-emerald-500 disabled:opacity-40"
                >
                  {accepting ? "Saving…" : "Accept mapping"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function TranscriptRow({ entry }: { entry: MappingTranscriptEntry }) {
  if (entry.kind === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded bg-blue-600/20 px-2 py-1 text-xs text-blue-100">{entry.text}</div>
      </div>
    );
  }
  if (entry.kind === "assistant") {
    return <div className="whitespace-pre-wrap text-xs leading-relaxed text-zinc-300">{entry.text}</div>;
  }
  return (
    <div className="flex items-baseline gap-1.5 text-[10px] text-zinc-500">
      <span className="text-cyan-500/70">▸</span>
      <span>{describeTool(entry.name, entry.args)}</span>
    </div>
  );
}

function FieldRow({ field, issues, disabled, onChange }: {
  field: WorkflowInputField;
  issues: MapIssue[];
  disabled: boolean;
  onChange: (patch: Record<string, unknown>) => void;
}) {
  const [editingGuidance, setEditingGuidance] = useState(false);
  const [guidance, setGuidance] = useState(field.guidance);
  useEffect(() => { setGuidance(field.guidance); }, [field.guidance]);

  const hasError = issues.some((i) => i.severity === "error");

  return (
    <div className={`border-t border-zinc-800/70 px-3 py-2 ${hasError ? "bg-red-950/20" : ""}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate text-xs text-zinc-200">{field.label}</span>
        <span className="shrink-0 font-mono text-[9px] text-zinc-600">
          {field.slots?.length
            ? `${field.slots.length} slots${field.maxSlots && field.maxSlots > field.slots.length ? ` (max ${field.maxSlots})` : ""}`
            : field.targets.map((t) => `${t.nodeId}.${t.input}`).join(", ")}
        </span>
      </div>

      {/* Reference groups earn the extra rows: which slot is which decides what
          <Picture 1> means, and which slots get pruned when fewer are passed. */}
      {!!field.slots?.length && (
        <ol className="mt-1 space-y-0.5">
          {field.slots.map((slot, i) => (
            <li key={`${slot.consumerNodeId}.${slot.consumerInput}`} className="flex items-baseline gap-1.5 font-mono text-[9px] text-zinc-600">
              <span className="text-zinc-500">
                &lt;{field.valueType === "audio_path_list" ? "Audio" : field.valueType === "video_path_list" ? "Video" : "Picture"} {i + 1}&gt;
              </span>
              <span className="truncate">
                {slot.nodeId}.{slot.input} → {slot.linkNodeId ? `${slot.linkNodeId} → ` : ""}{slot.consumerNodeId}.{slot.consumerInput}
              </span>
            </li>
          ))}
          <li className="text-[9px] text-zinc-700">
            Slots past the references supplied are removed from the workflow at render time.
          </li>
        </ol>
      )}

      <div className="mt-1 flex items-center gap-1.5">
        <select
          value={field.requirement}
          disabled={disabled}
          onChange={(e) => onChange({ requirement: e.target.value })}
          className={`rounded border px-1.5 py-0.5 text-[10px] ${REQUIREMENT_STYLE[field.requirement]} disabled:opacity-50`}
          title={REQUIREMENT_OPTIONS.find((o) => o.value === field.requirement)?.hint}
        >
          {REQUIREMENT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <span className="font-mono text-[9px] text-zinc-600">{field.key}</span>
        <span className="text-[9px] text-zinc-700">{field.valueType}</span>
        {/* Units get their own chip. This is the field the generation agent
            most often gets wrong, and it's invisible in "number". */}
        {isLengthRole(field.role) && (
          <select
            value={field.unit ?? ""}
            disabled={disabled}
            onChange={(e) => onChange({ unit: e.target.value || null })}
            className={`rounded border-0 px-1 text-[9px] ${
              field.unit ? "bg-sky-600/20 text-sky-300" : "bg-amber-600/20 text-amber-400"
            } disabled:opacity-50`}
            title={field.unit
              ? `The target input expects ${field.unit}`
              : "No unit declared - inferred from the role. Pin it down."}
          >
            <option value="">{inferUnit(field.role)}? (inferred)</option>
            <option value="seconds">seconds</option>
            <option value="frames">frames</option>
          </select>
        )}
        {field.default !== undefined && (
          <span className="text-[9px] text-zinc-600">dflt {JSON.stringify(field.default)}</span>
        )}
        <button
          onClick={() => onChange({ remove: true })}
          disabled={disabled}
          className="ml-auto text-[9px] text-zinc-600 hover:text-red-400 disabled:opacity-40"
        >
          remove
        </button>
      </div>

      {editingGuidance ? (
        <textarea
          value={guidance}
          autoFocus
          rows={3}
          onChange={(e) => setGuidance(e.target.value)}
          onBlur={() => { setEditingGuidance(false); if (guidance !== field.guidance) onChange({ guidance }); }}
          className="mt-1 w-full resize-none rounded border border-zinc-700 bg-zinc-900 px-1.5 py-1 text-[10px] text-zinc-300 focus:border-blue-500 focus:outline-none"
        />
      ) : (
        <div
          onClick={() => !disabled && setEditingGuidance(true)}
          className="mt-1 cursor-text text-[10px] leading-snug text-zinc-500 hover:text-zinc-400"
          title="Click to edit the guidance the agent reads"
        >
          {field.guidance || <span className="italic text-zinc-700">no guidance - click to add</span>}
        </div>
      )}

      {issues.map((issue, i) => (
        <div key={i} className={`mt-1 text-[10px] ${issue.severity === "error" ? "text-red-400" : "text-amber-400/80"}`}>
          {issue.message}
          {issue.suggestion && <div className="text-zinc-500">{issue.suggestion}</div>}
        </div>
      ))}
    </div>
  );
}

function DryRunReport({ result }: { result: WorkflowDryRunResult }) {
  return (
    <div className="border-t border-zinc-800 px-3 py-2">
      <div className="mb-1 text-[10px] uppercase tracking-wide text-zinc-500">
        Dry run - {result.nodesChanged} node{result.nodesChanged === 1 ? "" : "s"} would change
      </div>
      {result.fieldsThatWroteNothing.length > 0 && (
        <div className="mb-1 rounded border border-red-800/50 bg-red-950/30 px-2 py-1 text-[10px] text-red-300">
          Wrote nothing: {result.fieldsThatWroteNothing.join(", ")} - these targets hit no node.
        </div>
      )}
      <div className="space-y-0.5">
        {result.diff.map((d, i) => (
          <div key={i} className="font-mono text-[9px] leading-tight text-zinc-500">
            <span className="text-zinc-400">{d.node}</span>
            <span className="text-zinc-600">.{d.input}</span>
            <div className="pl-2 text-emerald-500/70">
              → {truncateValue(d.after)}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function truncateValue(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s && s.length > 70 ? `${s.slice(0, 70)}…` : String(s);
}

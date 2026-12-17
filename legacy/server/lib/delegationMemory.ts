/**
 * Session memory of tool failures inside delegated sub-agent runs.
 *
 * WHY THIS EXISTS. A sub-agent that hits an unrecoverable tool error burns its
 * whole turn discovering it, reports a summary, and dies - taking the lesson
 * with it. The orchestrator then delegates the next shot, that sub-agent starts
 * from zero, and rediscovers the identical failure. Three shots in, the same
 * broken workflow has been found three times at full token price.
 *
 * Passing the lesson forward through the orchestrator alone is unreliable: it
 * is exactly the kind of detail an LLM drops between turns, which is why the
 * repeat happens in the first place. So the app carries it mechanically - the
 * delegation result still tells the orchestrator, but the NEXT sub-agent is
 * told regardless of whether the orchestrator remembered.
 *
 * In memory and session-scoped on purpose: these are facts about the machine's
 * current state ("ComfyUI is unreachable", "this workflow's map is stale"), not
 * durable project data, and a restart is exactly when they should be retried.
 */

/**
 * A tool that failed inside a delegated run, and whether the sub-agent
 * subsequently got it to work.
 *
 * The `resolved` distinction is the whole point. "generate_video failed and
 * never succeeded" is a blocker the next delegation must not walk into;
 * "generate_video failed once, then succeeded" is a transient the next
 * delegation should not be frightened of. Reporting a bare "it failed" produces
 * both wrong behaviours.
 */
export interface DelegationFailure {
  tool: string;
  /** First error message seen for this tool in the run, truncated. */
  error: string;
  /** Actionable hint the tool attached (e.g. the re-map guidance). */
  hint?: string;
  /** True when a later call to the same tool succeeded in that run. */
  resolved: boolean;
}

/** Cap per scope - the newest few blockers, not an incident log. */
const MAX_REMEMBERED_FAILURES = 5;

const MAX_MESSAGE_CHARS = 240;

const sessionFailures = new Map<string, DelegationFailure[]>();

/**
 * Keyed by agent type as well as project: a generation blocker is noise to the
 * analysis sub-agent, whose toolset cannot even reach the tool that failed.
 */
export function failureScope(projectId: string, label: string): string {
  return `${projectId}::${label}`;
}

function truncate(s: string): string {
  return s.length > MAX_MESSAGE_CHARS ? `${s.slice(0, MAX_MESSAGE_CHARS)}…` : s;
}

/** Pull a human-readable error (and any actionable hint) out of a tool result. */
export function describeToolFailure(result: unknown): { error: string; hint?: string } {
  if (typeof result === "string") return { error: truncate(result) };
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    const error = typeof r.error === "string" ? r.error : JSON.stringify(r);
    const hint = typeof r.hint === "string" ? r.hint : undefined;
    return { error: truncate(error), ...(hint ? { hint: truncate(hint) } : {}) };
  }
  return { error: truncate(String(result)) };
}

/**
 * Per-run outcome accumulator. Records the FIRST error seen for a tool but the
 * LAST outcome, so "failed then recovered" and "failed and stayed broken" stay
 * distinguishable at the end of the run.
 */
export function createFailureTracker() {
  const outcomes = new Map<string, { error: string; hint?: string; lastOk: boolean }>();
  return {
    record(tool: string, res: { success: boolean; result: unknown }): void {
      const prior = outcomes.get(tool);
      if (res.success) {
        if (prior) outcomes.set(tool, { ...prior, lastOk: true });
        return;
      }
      const { error, hint } = describeToolFailure(res.result);
      outcomes.set(tool, prior ? { ...prior, lastOk: false } : { error, hint, lastOk: false });
    },
    failures(): DelegationFailure[] {
      return [...outcomes.entries()].map(([tool, o]) => ({
        tool, error: o.error, ...(o.hint ? { hint: o.hint } : {}), resolved: o.lastOk,
      }));
    },
  };
}

export function rememberFailures(scope: string, failures: DelegationFailure[]): void {
  if (failures.length === 0) return;
  const existing = sessionFailures.get(scope) ?? [];
  // Newest wins on a repeat of the same tool+error: a blocker that has since
  // been resolved must stop being announced as a blocker.
  const merged = [...failures];
  for (const old of existing) {
    if (merged.some((f) => f.tool === old.tool && f.error === old.error)) continue;
    merged.push(old);
  }
  sessionFailures.set(scope, merged.slice(0, MAX_REMEMBERED_FAILURES));
}

/**
 * The block prepended to a sub-agent's brief so it starts where the last one
 * left off. Returns "" when there is nothing to say.
 */
export function renderKnownIssues(scope: string): string {
  const failures = sessionFailures.get(scope) ?? [];
  if (failures.length === 0) return "";
  const lines = failures.map((f) =>
    f.resolved
      ? `- ${f.tool} failed earlier with: "${f.error}" - but a later call SUCCEEDED, so it is not a blocker. Don't be put off by it; just avoid whatever shape of call caused it.`
      : `- ${f.tool} failed with: "${f.error}" - and never succeeded in that run.${f.hint ? ` ${f.hint}` : ""} Do NOT repeat the identical call. Either address what the error names, take a different route, or report back that it is blocked.`,
  );
  return (
    `\n\nKNOWN ISSUES FROM EARLIER DELEGATIONS THIS SESSION - read before you start, ` +
    `so you don't spend your turn rediscovering them:\n${lines.join("\n")}`
  );
}

/**
 * The line the ORCHESTRATOR reads. A sub-agent's own summary is free text and
 * routinely omits the failure entirely - it reports what it produced, not what
 * it fought through - so the blocker is stated here as structured output rather
 * than hoping it survived the narration.
 */
export function delegationAdvice(failures: DelegationFailure[]): { note: string } {
  const blockers = failures.filter((f) => !f.resolved);
  if (blockers.length === 0) {
    return {
      note:
        `Recovered: ${failures.map((f) => f.tool).join(", ")} failed at least once but ended up working. ` +
        `Nothing to change before delegating again.`,
    };
  }
  return {
    note:
      `BLOCKED: ${blockers.map((f) => `${f.tool} ("${f.error}")`).join("; ")}. ` +
      `Delegating the same task again will hit this identically - the next sub-agent is told about it automatically, but it cannot fix a broken workflow or an unreachable server. ` +
      `Resolve the cause, change the approach, or tell the user what is blocked instead of retrying.`,
  };
}

/** Test seam: session memory is process-global and would leak across tests. */
export function __resetDelegationFailures(): void {
  sessionFailures.clear();
}

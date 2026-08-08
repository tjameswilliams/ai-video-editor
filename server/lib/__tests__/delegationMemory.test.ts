import { describe, test, expect, beforeEach } from "bun:test";
import {
  createFailureTracker,
  failureScope,
  rememberFailures,
  renderKnownIssues,
  delegationAdvice,
  describeToolFailure,
  __resetDelegationFailures,
} from "../delegationMemory";

const ok = { success: true, result: { filePath: "x.mp4" } };
const fail = (msg: string, hint?: string) => ({
  success: false,
  result: hint ? { error: msg, hint } : msg,
});

beforeEach(() => __resetDelegationFailures());

describe("createFailureTracker", () => {
  test("a clean run reports nothing", () => {
    const t = createFailureTracker();
    t.record("generate_video", ok);
    expect(t.failures()).toEqual([]);
  });

  test("a tool that failed and stayed broken is unresolved", () => {
    const t = createFailureTracker();
    t.record("generate_video", fail("No r2v workflow configured."));
    t.record("generate_video", fail("No r2v workflow configured."));
    expect(t.failures()).toEqual([
      { tool: "generate_video", error: "No r2v workflow configured.", resolved: false },
    ]);
  });

  test("a tool that failed then succeeded is resolved, keeping the FIRST error", () => {
    // The distinction the orchestrator acts on: this is a transient, not a
    // blocker, but the error text is still what tells the next run what to avoid.
    const t = createFailureTracker();
    t.record("generate_video", fail("audio_duration is required"));
    t.record("generate_video", ok);
    expect(t.failures()).toEqual([
      { tool: "generate_video", error: "audio_duration is required", resolved: true },
    ]);
  });

  test("recovery then a later failure is unresolved again", () => {
    const t = createFailureTracker();
    t.record("generate_image", fail("boom"));
    t.record("generate_image", ok);
    t.record("generate_image", fail("boom again"));
    expect(t.failures()[0].resolved).toBe(false);
  });

  test("tracks tools independently", () => {
    const t = createFailureTracker();
    t.record("generate_image", fail("img bad"));
    t.record("generate_image", ok);
    t.record("generate_video", fail("vid bad"));
    const byTool = Object.fromEntries(t.failures().map((f) => [f.tool, f.resolved]));
    expect(byTool).toEqual({ generate_image: true, generate_video: false });
  });

  test("captures a tool's actionable hint", () => {
    const t = createFailureTracker();
    t.record("generate_video", fail("map is stale", "Re-map the workflow in Settings."));
    expect(t.failures()[0].hint).toBe("Re-map the workflow in Settings.");
  });
});

describe("describeToolFailure", () => {
  test("reads a bare string, an {error}, and an unknown shape", () => {
    expect(describeToolFailure("plain").error).toBe("plain");
    expect(describeToolFailure({ error: "structured" }).error).toBe("structured");
    expect(describeToolFailure({ weird: 1 }).error).toBe('{"weird":1}');
  });

  test("truncates a runaway error", () => {
    const long = "x".repeat(500);
    expect(describeToolFailure(long).error.length).toBeLessThan(260);
    expect(describeToolFailure(long).error.endsWith("…")).toBe(true);
  });
});

describe("session memory across delegations", () => {
  const scope = failureScope("proj1", "generation");

  test("nothing is injected into a brief when nothing has failed", () => {
    expect(renderKnownIssues(scope)).toBe("");
  });

  test("an unresolved blocker is carried into the NEXT sub-agent's brief", () => {
    // The reported problem: each fresh sub-agent rediscovered the same failure
    // at full token price because the lesson died with the previous run.
    rememberFailures(scope, [
      { tool: "generate_video", error: "No r2v workflow configured.", resolved: false, hint: "Upload one in Settings." },
    ]);
    const injected = renderKnownIssues(scope);
    expect(injected).toContain("KNOWN ISSUES FROM EARLIER DELEGATIONS");
    expect(injected).toContain("No r2v workflow configured.");
    expect(injected).toContain("Upload one in Settings.");
    expect(injected).toContain("Do NOT repeat the identical call");
  });

  test("a recovered failure is carried as reassurance, not as a blocker", () => {
    rememberFailures(scope, [{ tool: "generate_video", error: "transient", resolved: true }]);
    const injected = renderKnownIssues(scope);
    expect(injected).toContain("a later call SUCCEEDED, so it is not a blocker");
    expect(injected).not.toContain("Do NOT repeat");
  });

  test("memory is scoped per agent type, so analysis isn't told about generation", () => {
    rememberFailures(scope, [{ tool: "generate_video", error: "broken", resolved: false }]);
    expect(renderKnownIssues(failureScope("proj1", "analysis"))).toBe("");
    expect(renderKnownIssues(failureScope("proj2", "generation"))).toBe("");
  });

  test("a blocker that is later resolved stops being announced as one", () => {
    rememberFailures(scope, [{ tool: "generate_video", error: "same error", resolved: false }]);
    rememberFailures(scope, [{ tool: "generate_video", error: "same error", resolved: true }]);
    const injected = renderKnownIssues(scope);
    expect(injected).toContain("not a blocker");
    expect(injected).not.toContain("Do NOT repeat");
    // And it isn't duplicated by the merge.
    expect(injected.split("generate_video").length - 1).toBe(1);
  });

  test("keeps only the newest few entries", () => {
    for (let i = 0; i < 9; i++) {
      rememberFailures(scope, [{ tool: `tool_${i}`, error: `err ${i}`, resolved: false }]);
    }
    const injected = renderKnownIssues(scope);
    expect(injected.split("\n- ").length - 1).toBe(5);
    expect(injected).toContain("tool_8");
    expect(injected).not.toContain("tool_0");
  });
});

describe("delegationAdvice — what the orchestrator reads", () => {
  test("an unresolved failure is reported as BLOCKED with the error inline", () => {
    const { note } = delegationAdvice([
      { tool: "generate_video", error: "No r2v workflow configured.", resolved: false },
    ]);
    expect(note).toContain("BLOCKED");
    expect(note).toContain("generate_video");
    expect(note).toContain("No r2v workflow configured.");
    expect(note).toContain("instead of retrying");
  });

  test("an all-recovered run tells the orchestrator to carry on", () => {
    const { note } = delegationAdvice([{ tool: "generate_image", error: "transient", resolved: true }]);
    expect(note).toContain("Recovered");
    expect(note).toContain("Nothing to change");
    expect(note).not.toContain("BLOCKED");
  });

  test("a mixed run leads with the blocker", () => {
    const { note } = delegationAdvice([
      { tool: "generate_image", error: "transient", resolved: true },
      { tool: "generate_video", error: "hard stop", resolved: false },
    ]);
    expect(note).toContain("BLOCKED");
    expect(note).toContain("generate_video");
    expect(note).not.toContain("generate_image");
  });
});

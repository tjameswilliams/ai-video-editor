import { describe, test, expect } from "bun:test";
import { runAgenticLoop, type SSEController } from "../agenticSSE";

/**
 * Build an SSE-shaped LLM response that asks for `names` as one parallel batch,
 * or answers with plain content when `names` is empty.
 */
function llmResponse(names: string[], turn: number): Response {
  const chunks: string[] = [];
  if (names.length === 0) {
    chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`);
  } else {
    names.forEach((name, i) => {
      chunks.push(`data: ${JSON.stringify({
        choices: [{
          delta: { tool_calls: [{ index: i, id: `t${turn}_${i}`, type: "function", function: { name, arguments: "{}" } }] },
        }],
      })}\n\n`);
    });
    chunks.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  }
  chunks.push("data: [DONE]\n\n");
  return new Response(new TextEncoder().encode(chunks.join("")), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function harness(opts: {
  /** Tool names requested per turn. */
  turns: string[][];
  /** Decides each tool call's success. */
  succeed: (name: string, callIndex: number) => boolean;
  maxConsecutiveErrors?: number;
}) {
  const conversation: any[] = [{ role: "user", content: "go" }];
  const executed: string[] = [];
  const errors: string[] = [];
  let turn = 0;
  let callIndex = 0;

  const sse: SSEController = {
    send(event, data) {
      if (event === "error") errors.push(String((data as any)?.message ?? ""));
    },
    isClosed: () => false,
  };

  return {
    conversation, executed, errors,
    run: () => runAgenticLoop(sse, {
      conversation,
      tools: [],
      callLLM: async () => llmResponse(opts.turns[turn] ?? [], turn++),
      executeTool: async (name) => {
        executed.push(name);
        const ok = opts.succeed(name, callIndex++);
        return ok
          ? { success: true, result: "ok" }
          : { success: false, result: `${name} failed` };
      },
      maxTurns: 12,
      ...(opts.maxConsecutiveErrors !== undefined ? { maxConsecutiveErrors: opts.maxConsecutiveErrors } : {}),
    }),
  };
}

const FIVE = ["get_asset_info", "get_asset_info", "get_asset_info", "get_asset_info", "get_asset_info"];

describe("runAgenticLoop — parallel batches count as one failure", () => {
  test("a five-call batch that all fails does NOT exhaust a cap of 5", async () => {
    // The reported behaviour: one fan-out of five lookups against a bad id
    // burned a cap sized for five consecutive bad TURNS, so the run died on the
    // model's first mistake and the user had to say "please continue".
    const h = harness({ turns: [FIVE, []], succeed: () => false });
    await h.run();
    expect(h.executed).toHaveLength(5);
    expect(h.errors).toEqual([]);
  });

  test("every call in a failing batch still runs, so no tool_call goes unanswered", async () => {
    // Breaking mid-batch left the assistant message declaring five tool_calls
    // while only three got a `role: "tool"` reply — a malformed conversation
    // that the next request rejects or answers erratically.
    const h = harness({ turns: [FIVE, []], succeed: () => false });
    await h.run();
    const assistant = h.conversation.find((m) => m.role === "assistant" && m.tool_calls);
    const replies = h.conversation.filter((m) => m.role === "tool");
    expect(assistant.tool_calls).toHaveLength(5);
    expect(replies).toHaveLength(5);
    expect(replies.map((m: any) => m.tool_call_id).sort())
      .toEqual(assistant.tool_calls.map((tc: any) => tc.id).sort());
  });

  test("it takes N fully-failing ROUNDS to trip a cap of N", async () => {
    const h = harness({ turns: [FIVE, FIVE, FIVE, []], succeed: () => false, maxConsecutiveErrors: 3 });
    await h.run();
    expect(h.executed).toHaveLength(15);       // three complete batches
    expect(h.errors[0]).toContain("3 consecutive rounds");
    expect(h.errors[0]).toContain("get_asset_info");
  });

  test("one success in a batch resets the streak", async () => {
    // Partial progress is progress: the model is not stuck.
    const h = harness({
      turns: [FIVE, FIVE, FIVE, FIVE, []],
      // Round 2 (calls 5-9) has one winner; everything else fails.
      succeed: (_n, i) => i === 7,
      maxConsecutiveErrors: 2,
    });
    await h.run();
    // Without the reset this would have stopped after round 2 (10 calls).
    expect(h.executed.length).toBeGreaterThan(10);
  });

  test("a fully successful run reports no error and completes", async () => {
    const h = harness({ turns: [FIVE, []], succeed: () => true });
    await h.run();
    expect(h.executed).toHaveLength(5);
    expect(h.errors).toEqual([]);
  });

  test("the stop message names the tools and tells the model not to retry", async () => {
    const h = harness({
      turns: [["generate_video"], ["generate_video"], []],
      succeed: () => false,
      maxConsecutiveErrors: 2,
    });
    await h.run();
    expect(h.errors).toHaveLength(1);
    expect(h.errors[0]).toContain("generate_video");
    expect(h.errors[0]).toContain("Read the errors rather than retrying");
  });
});

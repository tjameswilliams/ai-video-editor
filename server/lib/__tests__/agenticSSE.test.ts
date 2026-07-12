import { describe, test, expect } from "bun:test";
import {
  consumeLLMStream,
  runAgenticLoop,
  type SSEController,
  type AgenticMessage,
} from "../agenticSSE";

/** A recording SSE controller. `close()` simulates a client disconnect. */
function fakeSSE() {
  const events: Array<{ event: string; data: Record<string, unknown> | undefined }> = [];
  let closed = false;
  const ctrl = {
    send(event: string, data?: Record<string, unknown>) { events.push({ event, data }); },
    isClosed: () => closed,
    // consumeLLMStream reaches for this internal hook; a no-op is fine here.
    setActiveReader: () => {},
    _close: () => { closed = true; },
  };
  return { ctrl: ctrl as unknown as SSEController & { _close: () => void }, events };
}

/** Build a mock streamChat() Response body from OpenAI-style SSE JSON payloads. */
function mockLLMResponse(payloads: object[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of payloads) controller.enqueue(enc.encode(`data: ${JSON.stringify(p)}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body);
}

const contentDelta = (text: string) => ({ choices: [{ delta: { content: text } }] });
const finish = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] });

describe("consumeLLMStream", () => {
  test("concatenates content deltas and emits a content event per delta", async () => {
    const { ctrl, events } = fakeSSE();
    const res = mockLLMResponse([contentDelta("Hel"), contentDelta("lo"), finish("stop")]);
    const out = await consumeLLMStream(res.body!.getReader(), ctrl);

    expect(out.content).toBe("Hello");
    expect(out.finishReason).toBe("stop");
    expect(events.filter((e) => e.event === "content").map((e) => e.data?.text)).toEqual(["Hel", "lo"]);
  });

  test("captures reasoning_content as thinking", async () => {
    const { ctrl, events } = fakeSSE();
    const res = mockLLMResponse([
      { choices: [{ delta: { reasoning_content: "hmm" } }] },
      contentDelta("answer"),
      finish("stop"),
    ]);
    const out = await consumeLLMStream(res.body!.getReader(), ctrl);
    expect(out.thinking).toBe("hmm");
    expect(events.some((e) => e.event === "thinking" && e.data?.text === "hmm")).toBe(true);
  });

  test("accumulates a tool call across fragmented deltas", async () => {
    const { ctrl } = fakeSSE();
    const res = mockLLMResponse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "add_", arguments: "{\"a\"" } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "zoom", arguments: ":1}" } }] } }] },
      finish("tool_calls"),
    ]);
    const out = await consumeLLMStream(res.body!.getReader(), ctrl);

    expect(out.finishReason).toBe("tool_calls");
    expect(out.toolCalls).toHaveLength(1);
    expect(out.toolCalls[0].id).toBe("call_1");
    expect(out.toolCalls[0].function.name).toBe("add_zoom");
    expect(out.toolCalls[0].function.arguments).toBe("{\"a\":1}");
  });

  test("stops early when the client has disconnected", async () => {
    const { ctrl, events } = fakeSSE();
    ctrl._close();
    const res = mockLLMResponse([contentDelta("nope"), finish("stop")]);
    const out = await consumeLLMStream(res.body!.getReader(), ctrl);
    expect(out.content).toBe("");
    expect(events).toHaveLength(0);
  });
});

describe("runAgenticLoop", () => {
  function baseConversation(): AgenticMessage[] {
    return [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
  }

  test("single turn with no tool calls just streams and ends", async () => {
    const { ctrl, events } = fakeSSE();
    const conversation = baseConversation();
    let calls = 0;
    await runAgenticLoop(ctrl, {
      conversation,
      tools: [],
      callLLM: async () => { calls++; return mockLLMResponse([contentDelta("done"), finish("stop")]); },
      executeTool: async () => ({ success: true, result: "unused" }),
    });
    expect(calls).toBe(1);
    // No tool executed → conversation unchanged, no done event (caller sends it).
    expect(conversation).toHaveLength(2);
    expect(events.some((e) => e.event === "done")).toBe(false);
  });

  test("executes a tool call, emits the result, then finishes on the next turn", async () => {
    const { ctrl, events } = fakeSSE();
    const conversation = baseConversation();
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const responses = [
      mockLLMResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "add_zoom", arguments: "{\"scale\":2}" } }] } }] },
        finish("tool_calls"),
      ]),
      mockLLMResponse([contentDelta("all set"), finish("stop")]),
    ];
    await runAgenticLoop(ctrl, {
      conversation,
      tools: [],
      callLLM: async () => responses.shift()!,
      executeTool: async (name, args) => { toolCalls.push({ name, args }); return { success: true, result: "ok" }; },
    });

    expect(toolCalls).toEqual([{ name: "add_zoom", args: { scale: 2 } }]);
    const tcEvent = events.find((e) => e.event === "tool_call_result");
    expect(tcEvent?.data).toMatchObject({ toolCallId: "c1", name: "add_zoom", success: true });
    // assistant(tool_calls) + tool result appended to the conversation.
    expect(conversation.some((m) => m.role === "assistant" && m.tool_calls)).toBe(true);
    expect(conversation.some((m) => m.role === "tool" && m.tool_call_id === "c1")).toBe(true);
  });

  test("breaks after the consecutive-error cap", async () => {
    const { ctrl } = fakeSSE();
    const conversation = baseConversation();
    let calls = 0;
    const failingTurn = () => mockLLMResponse([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${calls}`, function: { name: "bad", arguments: "{}" } }] } }] },
      finish("tool_calls"),
    ]);
    await runAgenticLoop(ctrl, {
      conversation,
      tools: [],
      callLLM: async () => { calls++; return failingTurn(); },
      executeTool: async () => ({ success: false, result: "boom" }),
      maxConsecutiveErrors: 5,
      maxTurns: 50,
    });
    // Each turn issues one failing tool → cap trips after exactly 5 turns.
    expect(calls).toBe(5);
  });

  test("respects the turn cap", async () => {
    const { ctrl } = fakeSSE();
    const conversation = baseConversation();
    let calls = 0;
    await runAgenticLoop(ctrl, {
      conversation,
      tools: [],
      // Always asks for a (successful) tool, so only the turn cap can stop it.
      callLLM: async () => { calls++; return mockLLMResponse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${calls}`, function: { name: "noop", arguments: "{}" } }] } }] },
        finish("tool_calls"),
      ]); },
      executeTool: async () => ({ success: true, result: "ok" }),
      maxTurns: 3,
    });
    expect(calls).toBe(3);
  });

  test("emits an error event and stops when the LLM call throws", async () => {
    const { ctrl, events } = fakeSSE();
    const conversation = baseConversation();
    await runAgenticLoop(ctrl, {
      conversation,
      tools: [],
      callLLM: async () => { throw new Error("network down"); },
      executeTool: async () => ({ success: true, result: "ok" }),
    });
    const err = events.find((e) => e.event === "error");
    expect(err?.data?.message).toContain("network down");
  });

  test("does nothing once the client has already disconnected", async () => {
    const { ctrl, events } = fakeSSE();
    ctrl._close();
    let calls = 0;
    await runAgenticLoop(ctrl, {
      conversation: baseConversation(),
      tools: [],
      callLLM: async () => { calls++; return mockLLMResponse([finish("stop")]); },
      executeTool: async () => ({ success: true, result: "ok" }),
    });
    expect(calls).toBe(0);
    expect(events).toHaveLength(0);
  });
});

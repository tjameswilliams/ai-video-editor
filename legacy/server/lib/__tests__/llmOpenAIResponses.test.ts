import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  translateToResponsesInput,
  translateToResponsesTools,
  buildResponsesBody,
  buildResponsesUrl,
  droppableParamFromError,
  applyDroppedParams,
  openaiResponsesStream,
  ResponsesSSEToOpenAITranslator,
  __resetResponsesDroppedParamsForTests,
} from "../llmOpenAIResponses";
import type { OAIMessage, OAITool } from "../llmAnthropic";

const tool: OAITool = {
  type: "function",
  function: { name: "split_clip", description: "Split a clip", parameters: { type: "object", properties: {} } },
};

const baseOpts = {
  apiBaseUrl: "https://api.openai.com/v1",
  apiKey: "test-key",
  model: "gpt-6.1-sol",
  temperature: 0.7,
  maxOutputTokens: 1000,
  messages: [{ role: "user", content: "hi" }] as OAIMessage[],
};

describe("translateToResponsesInput", () => {
  test("maps tool calls and results to call_id-keyed items without ids", () => {
    const input = translateToResponsesInput([
      { role: "system", content: "You edit video." },
      { role: "user", content: "split it" },
      {
        role: "assistant",
        content: "On it.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "split_clip", arguments: '{"at":2}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "ok" },
    ]);
    expect(input).toEqual([
      { role: "system", content: "You edit video." },
      { role: "user", content: "split it" },
      { role: "assistant", content: "On it." },
      { type: "function_call", call_id: "call_1", name: "split_clip", arguments: '{"at":2}' },
      { type: "function_call_output", call_id: "call_1", output: "ok" },
    ]);
  });

  test("skips empty assistant text and converts image parts", () => {
    const input = translateToResponsesInput([
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call_2", type: "function", function: { name: "view_image", arguments: "" } }],
      },
      {
        role: "user",
        content: [
          { type: "text", text: "what is this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ]);
    expect(input).toEqual([
      { type: "function_call", call_id: "call_2", name: "view_image", arguments: "{}" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "what is this" },
          { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        ],
      },
    ]);
  });
});

describe("buildResponsesBody", () => {
  test("flattens tools, turns strict off, and defaults tool_choice to auto", () => {
    const body = buildResponsesBody({ ...baseOpts, tools: [tool] });
    expect(body.tools).toEqual([
      { type: "function", name: "split_clip", description: "Split a clip", parameters: { type: "object", properties: {} }, strict: false },
    ]);
    expect(body.tool_choice).toBe("auto");
    expect(body.max_output_tokens).toBe(1000);
    expect(body.reasoning).toEqual({ summary: "auto" });
    expect(body.store).toBe(false);
  });

  test("maps a forced function and disableThinking", () => {
    const body = buildResponsesBody({
      ...baseOpts,
      tools: [tool],
      toolChoice: { type: "function", function: { name: "split_clip" } },
      disableThinking: true,
    });
    expect(body.tool_choice).toEqual({ type: "function", name: "split_clip" });
    expect(body.reasoning).toEqual({ effort: "none" });
  });

  test("omits tools when there are none", () => {
    expect(translateToResponsesTools([])).toBeUndefined();
    expect(buildResponsesBody(baseOpts).tools).toBeUndefined();
  });
});

describe("buildResponsesUrl", () => {
  test("injects /v1 only for a bare host", () => {
    expect(buildResponsesUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1/responses");
    expect(buildResponsesUrl("https://api.openai.com")).toBe("https://api.openai.com/v1/responses");
  });
});

describe("droppableParamFromError", () => {
  const err = (param: string | null, message: string) => JSON.stringify({ error: { param, message } });

  test("identifies temperature, reasoning, and reasoning.summary", () => {
    const body = buildResponsesBody(baseOpts);
    expect(droppableParamFromError(err("temperature", "Unsupported parameter"), body)).toBe("temperature");
    expect(droppableParamFromError(err("reasoning.summary", "org must be verified"), body)).toBe("reasoning.summary");
    expect(droppableParamFromError(err("reasoning.effort", "not supported with this model"), body)).toBe("reasoning");
    expect(droppableParamFromError(err(null, "Unsupported parameter: 'temperature' is not supported"), body)).toBe("temperature");
  });

  test("returns null for unrelated errors and already-dropped params", () => {
    const body = buildResponsesBody(baseOpts);
    expect(droppableParamFromError(err("input", "Invalid image"), body)).toBeNull();
    applyDroppedParams(body, ["temperature", "reasoning.summary"]);
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(droppableParamFromError(err("temperature", "Unsupported parameter"), body)).toBeNull();
  });
});

describe("ResponsesSSEToOpenAITranslator", () => {
  const delta = (chunks: Array<Record<string, unknown>>) =>
    chunks.map((c) => (c.choices as Array<{ delta: unknown; finish_reason: unknown }>)[0]);

  test("translates text and reasoning deltas, finishing with stop", () => {
    const t = new ResponsesSSEToOpenAITranslator();
    expect(delta(t.translate({ type: "response.reasoning_summary_text.delta", delta: "hmm" }))[0].delta)
      .toEqual({ reasoning_content: "hmm" });
    expect(delta(t.translate({ type: "response.output_text.delta", delta: "Hello" }))[0].delta)
      .toEqual({ content: "Hello" });
    expect(t.translate({ type: "response.created" })).toEqual([]);
    expect(delta(t.translate({ type: "response.completed" }))[0].finish_reason).toBe("stop");
  });

  test("assigns sequential tool indexes regardless of output_index", () => {
    const t = new ResponsesSSEToOpenAITranslator();
    // output_index 0 is the reasoning item, so calls start at 1.
    const a = delta(t.translate({
      type: "response.output_item.added",
      output_index: 1,
      item: { type: "function_call", call_id: "call_a", name: "split_clip", arguments: "" },
    }))[0].delta;
    expect(a).toEqual({ tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "split_clip", arguments: "" } }] });
    const b = delta(t.translate({
      type: "response.output_item.added",
      output_index: 2,
      item: { type: "function_call", call_id: "call_b", name: "move_clip", arguments: "" },
    }))[0].delta as { tool_calls: Array<{ index: number }> };
    expect(b.tool_calls[0].index).toBe(1);
    expect(delta(t.translate({ type: "response.function_call_arguments.delta", output_index: 2, delta: '{"x":1}' }))[0].delta)
      .toEqual({ tool_calls: [{ index: 1, function: { arguments: '{"x":1}' } }] });
    expect(delta(t.translate({ type: "response.completed" }))[0].finish_reason).toBe("tool_calls");
  });

  test("falls back to the finished item when arguments never streamed", () => {
    const t = new ResponsesSSEToOpenAITranslator();
    t.translate({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "c", name: "f" } });
    const done = { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "c", name: "f", arguments: "{}" } };
    expect(delta(t.translate(done))[0].delta).toEqual({ tool_calls: [{ index: 0, function: { arguments: "{}" } }] });
    expect(t.translate(done)).toEqual([]);
  });

  test("maps incomplete and failed responses", () => {
    const t = new ResponsesSSEToOpenAITranslator();
    expect(delta(t.translate({
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    }))[0].finish_reason).toBe("length");
    const failed = delta(t.translate({ type: "response.failed", response: { error: { message: "boom" } } }))[0];
    expect(failed.finish_reason).toBe("stop");
    expect((failed.delta as { content: string }).content).toContain("boom");
  });
});

describe("openaiResponsesStream", () => {
  const realFetch = globalThis.fetch;
  let requests: Array<{ url: string; body: Record<string, unknown> }> = [];

  beforeEach(() => {
    requests = [];
    __resetResponsesDroppedParamsForTests();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const sse = (events: Array<Record<string, unknown>>) =>
    new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });

  test("drops a rejected parameter, retries, and remembers it for the model", async () => {
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      requests.push({ url, body });
      if (body.temperature !== undefined) {
        return new Response(
          JSON.stringify({ error: { param: "temperature", message: "Unsupported parameter: 'temperature'" } }),
          { status: 400 },
        );
      }
      return sse([
        { type: "response.output_text.delta", delta: "Hi" },
        { type: "response.completed", response: { status: "completed" } },
      ]);
    }) as unknown as typeof fetch;

    const res = await openaiResponsesStream({ ...baseOpts, tools: [tool] });
    const text = await res.text();
    expect(requests.length).toBe(2);
    expect(requests[0].url).toBe("https://api.openai.com/v1/responses");
    expect(requests[1].body.temperature).toBeUndefined();
    expect(requests[1].body.reasoning_effort).toBeUndefined();
    expect(text).toContain('"content":"Hi"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);

    await (await openaiResponsesStream({ ...baseOpts, tools: [tool] })).text();
    expect(requests.length).toBe(3);
    expect(requests[2].body.temperature).toBeUndefined();
  });

  test("surfaces other errors in the chat-completions error format", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { param: "model", message: "no such model" } }), { status: 404 })
    ) as unknown as typeof fetch;
    await expect(openaiResponsesStream(baseOpts)).rejects.toThrow(/^LLM API error 404: /);
  });
});

import { describe, test, expect } from "bun:test";
import {
  detectProvider,
  translateToAnthropic,
  translateAnthropicResponse,
  AnthropicSSEToOpenAITranslator,
  backoffMsFromHeaders,
  computeNextSafeCallTime,
  type OAIMessage,
  type OAITool,
} from "../llmAnthropic";

describe("detectProvider", () => {
  test("api.anthropic.com → anthropic", () => {
    expect(detectProvider("https://api.anthropic.com")).toBe("anthropic");
    expect(detectProvider("https://api.anthropic.com/v1")).toBe("anthropic");
  });

  test("ollama / openrouter / openai → openai", () => {
    expect(detectProvider("http://localhost:11434/v1")).toBe("openai");
    expect(detectProvider("https://openrouter.ai/api/v1")).toBe("openai");
    expect(detectProvider("https://api.openai.com/v1")).toBe("openai");
  });

  test("explicit setting overrides URL detection", () => {
    expect(detectProvider("https://api.anthropic.com", "openai")).toBe("openai");
    expect(detectProvider("http://localhost:11434/v1", "anthropic")).toBe("anthropic");
  });

  test("unknown setting falls through to auto", () => {
    expect(detectProvider("https://api.anthropic.com", "auto")).toBe("anthropic");
    expect(detectProvider("http://localhost:11434/v1", "weird")).toBe("openai");
  });
});

describe("translateToAnthropic — system prompts", () => {
  test("extracts system messages out of the message list", () => {
    const out = translateToAnthropic([
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Hi" },
    ]);
    expect(out.system).toEqual([
      { type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } },
    ]);
    expect(out.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Hi" }] }]);
  });

  test("merges multiple system messages, caches only the last", () => {
    const out = translateToAnthropic([
      { role: "system", content: "rule a" },
      { role: "system", content: "rule b" },
      { role: "user", content: "go" },
    ]);
    expect(out.system).toHaveLength(2);
    expect(out.system?.[0].cache_control).toBeUndefined();
    expect(out.system?.[1].cache_control).toEqual({ type: "ephemeral" });
  });

  test("cache: false skips cache_control on system", () => {
    const out = translateToAnthropic(
      [{ role: "system", content: "x" }, { role: "user", content: "y" }],
      undefined,
      { cache: false },
    );
    expect(out.system?.[0].cache_control).toBeUndefined();
  });
});

describe("translateToAnthropic — assistant tool calls", () => {
  test("assistant tool_calls become tool_use blocks; tool result becomes user tool_result", () => {
    const msgs: OAIMessage[] = [
      { role: "user", content: "split clip 1 at 5s" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{
          id: "call_1",
          type: "function",
          function: { name: "split_clip", arguments: '{"clip_id":"c1","time":5}' },
        }],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"success":true}' },
      { role: "user", content: "thanks" },
    ];
    const out = translateToAnthropic(msgs);
    // The trailing user ("thanks") merges into the tool_result user turn —
    // Anthropic requires alternating roles, so consecutive user messages are
    // coalesced rather than emitted as two back-to-back user turns.
    expect(out.messages).toHaveLength(3);
    expect(out.messages[1].role).toBe("assistant");
    expect(out.messages[1].content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "split_clip",
      input: { clip_id: "c1", time: 5 },
    });
    expect(out.messages[2].role).toBe("user");
    expect(out.messages[2].content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call_1",
      content: '{"success":true}',
    });
    // ...followed by the merged user text in the same turn.
    expect(out.messages[2].content[1]).toEqual({ type: "text", text: "thanks" });
  });

  test("consecutive tool messages coalesce into one user turn", () => {
    const msgs: OAIMessage[] = [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
          { id: "b", type: "function", function: { name: "g", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "a", content: "ra" },
      { role: "tool", tool_call_id: "b", content: "rb" },
    ];
    const out = translateToAnthropic(msgs);
    expect(out.messages).toHaveLength(2);
    expect(out.messages[1].role).toBe("user");
    expect(out.messages[1].content).toHaveLength(2);
    expect((out.messages[1].content[0] as any).tool_use_id).toBe("a");
    expect((out.messages[1].content[1] as any).tool_use_id).toBe("b");
  });

  test("malformed tool arguments fall through to empty object", () => {
    const msgs: OAIMessage[] = [{
      role: "assistant",
      content: "",
      tool_calls: [{ id: "x", type: "function", function: { name: "f", arguments: "not json" } }],
    }];
    const out = translateToAnthropic(msgs);
    expect((out.messages[0].content[0] as any).input).toEqual({});
  });
});

describe("translateToAnthropic — multimodal content", () => {
  test("base64 data URL → image block", () => {
    const msgs: OAIMessage[] = [{
      role: "user",
      content: [
        { type: "text", text: "what's this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    }];
    const out = translateToAnthropic(msgs);
    expect(out.messages[0].content).toEqual([
      { type: "text", text: "what's this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
  });

  test("non-base64 image URL falls back to text reference", () => {
    const msgs: OAIMessage[] = [{
      role: "user",
      content: [{ type: "image_url", image_url: { url: "https://example.com/x.png" } }],
    }];
    const out = translateToAnthropic(msgs);
    expect((out.messages[0].content[0] as any).type).toBe("text");
  });

  test("empty user message gets a placeholder text block", () => {
    const out = translateToAnthropic([{ role: "user", content: "" }]);
    expect(out.messages[0].content).toEqual([{ type: "text", text: "" }]);
  });
});

describe("translateToAnthropic — tools", () => {
  test("translates OAI function tools and stamps cache_control on the last", () => {
    const tools: OAITool[] = [
      { type: "function", function: { name: "a", description: "first", parameters: { type: "object" } } },
      { type: "function", function: { name: "b", description: "second", parameters: { type: "object" } } },
    ];
    const out = translateToAnthropic([{ role: "user", content: "x" }], tools);
    expect(out.tools).toHaveLength(2);
    expect(out.tools?.[0]).toEqual({ name: "a", description: "first", input_schema: { type: "object" } });
    expect(out.tools?.[0].cache_control).toBeUndefined();
    expect(out.tools?.[1].cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("translateAnthropicResponse", () => {
  test("text-only response becomes OpenAI choices/message/content", () => {
    const oai = translateAnthropicResponse({
      id: "msg_1", model: "claude-sonnet-4-6",
      content: [{ type: "text", text: "hello" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 3 },
    });
    expect(oai.choices[0].message.content).toBe("hello");
    expect(oai.choices[0].finish_reason).toBe("stop");
    expect(oai.choices[0].message.tool_calls).toBeUndefined();
    expect(oai.usage?.prompt_tokens).toBe(10);
    expect(oai.usage?.completion_tokens).toBe(3);
  });

  test("tool_use blocks become tool_calls; stop_reason maps to tool_calls", () => {
    const oai = translateAnthropicResponse({
      id: "msg_2", model: "claude-opus-4-7",
      content: [
        { type: "text", text: "calling tool" },
        { type: "tool_use", id: "tool_1", name: "split_clip", input: { clip_id: "c1", time: 5 } },
      ],
      stop_reason: "tool_use",
    });
    expect(oai.choices[0].finish_reason).toBe("tool_calls");
    const tc = oai.choices[0].message.tool_calls?.[0];
    expect(tc).toMatchObject({
      id: "tool_1", type: "function",
      function: { name: "split_clip", arguments: '{"clip_id":"c1","time":5}' },
    });
  });

  test("max_tokens stop maps to length", () => {
    const oai = translateAnthropicResponse({
      id: "x", model: "m", content: [{ type: "text", text: "hi" }], stop_reason: "max_tokens",
    });
    expect(oai.choices[0].finish_reason).toBe("length");
  });

  test("forwards cache usage fields when present", () => {
    const oai = translateAnthropicResponse({
      id: "x", model: "m",
      content: [{ type: "text", text: "" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 10, output_tokens: 2,
        cache_read_input_tokens: 8000,
        cache_creation_input_tokens: 200,
      },
    });
    expect(oai.usage?.cache_read_input_tokens).toBe(8000);
    expect(oai.usage?.cache_creation_input_tokens).toBe(200);
  });
});

describe("AnthropicSSEToOpenAITranslator", () => {
  test("text delta emits OpenAI delta.content", () => {
    const t = new AnthropicSSEToOpenAITranslator();
    t.setModel("claude-x");
    expect(t.translate({ type: "message_start" })).toEqual([]);
    const chunks = t.translate({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "hello" },
    });
    expect(chunks).toHaveLength(1);
    expect((chunks[0] as any).choices[0].delta.content).toBe("hello");
  });

  test("tool_use streaming: start emits tool_call init, input_json_delta appends args", () => {
    const t = new AnthropicSSEToOpenAITranslator();
    t.setModel("claude-x");
    const start = t.translate({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "tu_1", name: "split_clip" },
    });
    expect(start).toHaveLength(1);
    const startTc = (start[0] as any).choices[0].delta.tool_calls[0];
    expect(startTc.id).toBe("tu_1");
    expect(startTc.function.name).toBe("split_clip");
    expect(startTc.function.arguments).toBe("");

    const argsA = t.translate({
      type: "content_block_delta", index: 0,
      delta: { type: "input_json_delta", partial_json: '{"clip_id"' },
    });
    const argsB = t.translate({
      type: "content_block_delta", index: 0,
      delta: { type: "input_json_delta", partial_json: ':"c1"}' },
    });
    expect((argsA[0] as any).choices[0].delta.tool_calls[0].function.arguments).toBe('{"clip_id"');
    expect((argsB[0] as any).choices[0].delta.tool_calls[0].function.arguments).toBe(':"c1"}');
  });

  test("multiple tool blocks get distinct tool-call indices", () => {
    const t = new AnthropicSSEToOpenAITranslator();
    t.setModel("claude-x");
    const a = t.translate({
      type: "content_block_start", index: 0,
      content_block: { type: "tool_use", id: "a", name: "f" },
    });
    const b = t.translate({
      type: "content_block_start", index: 1,
      content_block: { type: "tool_use", id: "b", name: "g" },
    });
    expect((a[0] as any).choices[0].delta.tool_calls[0].index).toBe(0);
    expect((b[0] as any).choices[0].delta.tool_calls[0].index).toBe(1);
  });

  test("message_delta with stop_reason emits finish_reason", () => {
    const t = new AnthropicSSEToOpenAITranslator();
    t.setModel("claude-x");
    const out = t.translate({ type: "message_delta", delta: { stop_reason: "tool_use" } });
    expect((out[0] as any).choices[0].finish_reason).toBe("tool_calls");
  });

  test("ping / message_stop / content_block_stop are no-ops", () => {
    const t = new AnthropicSSEToOpenAITranslator();
    t.setModel("claude-x");
    expect(t.translate({ type: "ping" })).toEqual([]);
    expect(t.translate({ type: "message_stop" })).toEqual([]);
    expect(t.translate({ type: "content_block_stop", index: 0 })).toEqual([]);
  });
});

describe("backoffMsFromHeaders", () => {
  test("retry-after seconds wins", () => {
    expect(backoffMsFromHeaders({ "retry-after": "3" }, 0)).toBe(3000);
    expect(backoffMsFromHeaders({ "retry-after": "0.5" }, 0)).toBe(500);
  });

  test("ratelimit reset header used when retry-after missing", () => {
    const now = 1_000_000_000_000;
    const reset = new Date(now + 4500).toISOString();
    expect(
      backoffMsFromHeaders({ "anthropic-ratelimit-input-tokens-reset": reset }, 0, now),
    ).toBe(4500);
  });

  test("falls back to exponential backoff when no headers", () => {
    expect(backoffMsFromHeaders({}, 0)).toBe(1000);
    expect(backoffMsFromHeaders({}, 1)).toBe(2000);
    expect(backoffMsFromHeaders({}, 2)).toBe(4000);
  });

  test("caps at 60s", () => {
    expect(backoffMsFromHeaders({ "retry-after": "9999" }, 0)).toBe(60_000);
    expect(backoffMsFromHeaders({}, 10)).toBe(60_000);
  });

  test("past reset timestamp falls through to exponential", () => {
    const now = 1_000_000_000_000;
    const past = new Date(now - 5000).toISOString();
    expect(
      backoffMsFromHeaders({ "anthropic-ratelimit-input-tokens-reset": past }, 2, now),
    ).toBe(4000);
  });
});

describe("computeNextSafeCallTime", () => {
  const NOW = 1_700_000_000_000;

  test("enforces a 400ms spacing floor when headers are empty", () => {
    const next = computeNextSafeCallTime({}, NOW, 0);
    expect(next).toBe(NOW + 400);
  });

  test("keeps an already-scheduled future time when it's later than the floor", () => {
    const future = NOW + 2_000;
    const next = computeNextSafeCallTime({}, NOW, future);
    expect(next).toBe(future);
  });

  test("no throttle when remaining is well above the 15% threshold", () => {
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "300000",
      "anthropic-ratelimit-input-tokens-reset": new Date(NOW + 30_000).toISOString(),
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(NOW + 400); // just the floor
  });

  test("waits until the reset when remaining drops below 15%", () => {
    const resetIso = new Date(NOW + 25_000).toISOString();
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "10000", // 2.5%
      "anthropic-ratelimit-input-tokens-reset": resetIso,
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(Date.parse(resetIso));
  });

  test("caps the preemptive wait at 60s even if reset is further out", () => {
    const resetIso = new Date(NOW + 120_000).toISOString();
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "0",
      "anthropic-ratelimit-input-tokens-reset": resetIso,
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(NOW + 60_000);
  });

  test("ignores a past reset timestamp", () => {
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "10",
      "anthropic-ratelimit-input-tokens-reset": new Date(NOW - 5_000).toISOString(),
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(NOW + 400); // just the floor, no adaptive wait
  });

  test("falls back to tokens-reset when input-tokens-reset isn't sent", () => {
    const resetIso = new Date(NOW + 10_000).toISOString();
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "1000",
      "anthropic-ratelimit-tokens-reset": resetIso,
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(Date.parse(resetIso));
  });

  test("takes the later of floor vs. adaptive — adaptive wins when low", () => {
    const resetIso = new Date(NOW + 10_000).toISOString();
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "400000",
      "anthropic-ratelimit-input-tokens-remaining": "1000",
      "anthropic-ratelimit-input-tokens-reset": resetIso,
    };
    const next = computeNextSafeCallTime(headers, NOW, NOW + 200);
    expect(next).toBe(Date.parse(resetIso));
  });

  test("garbage header values degrade gracefully to the floor", () => {
    const headers = {
      "anthropic-ratelimit-input-tokens-limit": "not-a-number",
      "anthropic-ratelimit-input-tokens-remaining": "",
      "anthropic-ratelimit-input-tokens-reset": "yesterday",
    };
    const next = computeNextSafeCallTime(headers, NOW, 0);
    expect(next).toBe(NOW + 400);
  });
});

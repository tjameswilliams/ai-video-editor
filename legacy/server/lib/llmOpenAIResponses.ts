/**
 * OpenAI Responses API adapter. Newer OpenAI models (gpt-6.x and the later
 * gpt-5.x reasoning models) refuse function tools on /v1/chat/completions
 * unless reasoning is switched off entirely ("Function tools with
 * reasoning_effort are not supported ... use /v1/responses"), so requests to
 * api.openai.com go through /v1/responses instead.
 *
 * Translation only, same as llmAnthropic.ts: call sites keep speaking the
 * chat-completions shape and this file converts to/from the Responses shape.
 */

import type { OAIMessage, OAITool } from "./llmAnthropic";

type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

export type ResponsesInputItem =
  | { role: "system" | "user" | "assistant"; content: string | ResponsesContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

export interface ResponsesTool {
  type: "function";
  name: string;
  description?: string;
  parameters: Record<string, unknown>;
  strict: boolean;
}

export type OAIToolChoice =
  | "auto"
  | "required"
  | "none"
  | { type: "function"; function: { name: string } };

type ResponsesToolChoice = "auto" | "required" | "none" | { type: "function"; name: string };

export interface ResponsesRequest {
  model: string;
  input: ResponsesInputItem[];
  tools?: ResponsesTool[];
  tool_choice?: ResponsesToolChoice;
  temperature?: number;
  max_output_tokens?: number;
  reasoning?: { effort?: string; summary?: string };
  stream: boolean;
  store: boolean;
}

// ─── Chat-completions → Responses request translation ─────────────────

function textOf(content: OAIMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((p) => p.type === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n");
}

/**
 * Convert chat-completions messages to Responses `input` items. Tool calls
 * and tool results become standalone `function_call` / `function_call_output`
 * items keyed by `call_id`. We deliberately send no item `id`s: the request is
 * stateless (`store: false`), and a function_call that carries its original
 * id is rejected unless the matching reasoning item is replayed alongside it.
 */
export function translateToResponsesInput(messages: OAIMessage[]): ResponsesInputItem[] {
  const out: ResponsesInputItem[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      out.push({
        type: "function_call_output",
        call_id: m.tool_call_id || "",
        output: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      });
      continue;
    }

    if (m.role === "assistant") {
      const text = textOf(m.content);
      if (text) out.push({ role: "assistant", content: text });
      for (const tc of m.tool_calls || []) {
        out.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments || "{}",
        });
      }
      continue;
    }

    if (m.role === "system") {
      const text = textOf(m.content);
      if (text) out.push({ role: "system", content: text });
      continue;
    }

    // role === "user"
    if (typeof m.content === "string") {
      out.push({ role: "user", content: m.content });
      continue;
    }
    const parts: ResponsesContentPart[] = [];
    for (const p of m.content) {
      if (p.type === "text") {
        if (p.text) parts.push({ type: "input_text", text: p.text });
      } else if (p.type === "image_url") {
        parts.push({ type: "input_image", image_url: p.image_url.url });
      }
    }
    out.push({ role: "user", content: parts.length ? parts : "" });
  }
  return out;
}

export function translateToResponsesTools(tools?: OAITool[]): ResponsesTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
    // Responses defaults function tools to strict mode, which rejects schemas
    // with optional properties. Ours are written for the lenient mode.
    strict: false,
  }));
}

function translateToolChoice(choice: OAIToolChoice): ResponsesToolChoice {
  if (typeof choice === "string") return choice;
  return { type: "function", name: choice.function.name };
}

export interface ResponsesCallOpts {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  messages: OAIMessage[];
  tools?: OAITool[];
  toolChoice?: OAIToolChoice;
  /** Ask for no reasoning at all (`reasoning.effort: "none"`). */
  disableThinking?: boolean;
  signal?: AbortSignal;
}

export function buildResponsesBody(opts: ResponsesCallOpts): ResponsesRequest {
  const tools = translateToResponsesTools(opts.tools);
  const body: ResponsesRequest = {
    model: opts.model,
    input: translateToResponsesInput(opts.messages),
    temperature: opts.temperature,
    max_output_tokens: opts.maxOutputTokens,
    // Summaries are what feed the "thinking" stream in the chat UI.
    reasoning: opts.disableThinking ? { effort: "none" } : { summary: "auto" },
    stream: true,
    store: false,
  };
  if (tools) {
    body.tools = tools;
    body.tool_choice = opts.toolChoice ? translateToolChoice(opts.toolChoice) : "auto";
  } else if (opts.toolChoice !== undefined) {
    body.tool_choice = translateToolChoice(opts.toolChoice);
  }
  return body;
}

// ─── Unsupported-parameter fallback ───────────────────────────────────
//
// Which optional parameters a model accepts varies: reasoning models reject
// `temperature`, non-reasoning models reject `reasoning`, and reasoning
// summaries need a verified organization. Rather than keep a model table that
// goes stale with every release, we send the full request, and when the API
// names an optional parameter in a 400 we drop it, retry, and remember the
// drop for that model so later requests skip the doomed attempt.

type DroppableParam = "temperature" | "reasoning" | "reasoning.summary";

const droppedParamsByModel = new Map<string, Set<DroppableParam>>();

/**
 * Map a 400 error body to the optional parameter it complains about, or null
 * when the error is about something we can't simply omit. Pure for testing.
 */
export function droppableParamFromError(errorBody: string, body: ResponsesRequest): DroppableParam | null {
  let param = "";
  let message = errorBody;
  try {
    const parsed = JSON.parse(errorBody) as { error?: { param?: string | null; message?: string } };
    param = parsed.error?.param || "";
    message = parsed.error?.message || errorBody;
  } catch {
    // Not JSON: fall back to matching on the raw text.
  }
  const mentions = (name: string) => param === name || param.startsWith(`${name}.`) || message.includes(`'${name}`);

  if (body.temperature !== undefined && mentions("temperature")) return "temperature";
  if (body.reasoning) {
    if (body.reasoning.summary !== undefined && mentions("reasoning.summary")) return "reasoning.summary";
    if (mentions("reasoning")) return "reasoning";
  }
  return null;
}

export function applyDroppedParams(body: ResponsesRequest, dropped: Iterable<DroppableParam>): void {
  for (const p of dropped) {
    if (p === "temperature") delete body.temperature;
    else if (p === "reasoning") delete body.reasoning;
    else if (p === "reasoning.summary" && body.reasoning) {
      delete body.reasoning.summary;
      if (Object.keys(body.reasoning).length === 0) delete body.reasoning;
    }
  }
}

/** Exposed for tests so they can reset the per-model memory between cases. */
export function __resetResponsesDroppedParamsForTests(): void {
  droppedParamsByModel.clear();
}

// ─── Responses SSE → chat-completions SSE translation ─────────────────

interface ResponsesStreamEvent {
  type: string;
  output_index?: number;
  delta?: string;
  message?: string;
  item?: { type?: string; call_id?: string; name?: string; arguments?: string };
  response?: {
    status?: string;
    error?: { message?: string } | null;
    incomplete_details?: { reason?: string } | null;
  };
}

/**
 * Stateful translator: feed it Responses SSE events one at a time, get back
 * an array of chat-completions chunks. Mirrors AnthropicSSEToOpenAITranslator
 * so the existing stream consumers work unchanged.
 */
export class ResponsesSSEToOpenAITranslator {
  private toolCalls = new Map<number, { idx: number; sawArgs: boolean }>();
  private nextOaiToolIndex = 0;
  private id = `chatcmpl-${Date.now()}`;
  private model = "";

  setModel(m: string) { this.model = m; }

  translate(event: ResponsesStreamEvent): Array<Record<string, unknown>> {
    const base = { id: this.id, model: this.model, object: "chat.completion.chunk" };
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      ...base,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });

    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        return event.delta ? [chunk({ content: event.delta })] : [];

      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return event.delta ? [chunk({ reasoning_content: event.delta })] : [];

      case "response.reasoning_summary_part.added":
        // Separate consecutive summary sections so they don't run together.
        return [chunk({ reasoning_content: "\n\n" })];

      case "response.output_item.added": {
        const item = event.item;
        if (item?.type !== "function_call" || event.output_index === undefined) return [];
        const idx = this.nextOaiToolIndex++;
        this.toolCalls.set(event.output_index, { idx, sawArgs: false });
        return [chunk({
          tool_calls: [{
            index: idx,
            id: item.call_id,
            type: "function",
            function: { name: item.name, arguments: "" },
          }],
        })];
      }

      case "response.function_call_arguments.delta": {
        const tool = event.output_index !== undefined ? this.toolCalls.get(event.output_index) : undefined;
        if (!tool || !event.delta) return [];
        tool.sawArgs = true;
        return [chunk({ tool_calls: [{ index: tool.idx, function: { arguments: event.delta } }] })];
      }

      case "response.output_item.done": {
        // Safety net: if the arguments never streamed as deltas, take them
        // from the finished item so the call isn't dispatched with "".
        const item = event.item;
        const tool = event.output_index !== undefined ? this.toolCalls.get(event.output_index) : undefined;
        if (item?.type !== "function_call" || !tool || tool.sawArgs || !item.arguments) return [];
        tool.sawArgs = true;
        return [chunk({ tool_calls: [{ index: tool.idx, function: { arguments: item.arguments } }] })];
      }

      case "response.completed":
        return [chunk({}, this.toolCalls.size > 0 ? "tool_calls" : "stop")];

      case "response.incomplete": {
        const reason = event.response?.incomplete_details?.reason;
        const finish = reason === "max_output_tokens" ? "length"
          : reason === "content_filter" ? "content_filter"
          : "stop";
        return [chunk({}, finish)];
      }

      case "response.failed":
      case "error": {
        const msg = event.response?.error?.message || event.message || "OpenAI stream error";
        console.error(`[llm/openai-responses] stream error event: ${msg}`);
        return [chunk({ content: `\n\n[stream error: ${msg}]` }, "stop")];
      }

      default:
        return [];
    }
  }
}

// ─── Native Responses API call ────────────────────────────────────────

export function buildResponsesUrl(apiBaseUrl: string): string {
  const trimmed = apiBaseUrl.replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    if (u.pathname === "" || u.pathname === "/") return `${trimmed}/v1/responses`;
  } catch {
    // Fall through to the naive concat if URL parsing fails.
  }
  return `${trimmed}/responses`;
}

/**
 * Streaming Responses call. Returns a Response whose body is chat-completions
 * SSE chunks, so the existing consumers (data: {choices:[{delta}]}) work
 * unchanged. Throws `LLM API error <status>: <body>` on a non-2xx, matching
 * the chat-completions path.
 */
export async function openaiResponsesStream(opts: ResponsesCallOpts): Promise<Response> {
  const url = buildResponsesUrl(opts.apiBaseUrl);
  const reqBody = buildResponsesBody(opts);
  const remembered = droppedParamsByModel.get(opts.model);
  if (remembered) applyDroppedParams(reqBody, remembered);

  console.log(
    `[llm/openai-responses] stream → ${url} model=${opts.model} ` +
    `input=${reqBody.input.length} tools=${reqBody.tools?.length || 0}`,
  );

  let upstream: Response | null = null;
  // One attempt plus one retry per droppable parameter.
  for (let attempt = 0; attempt < 4; attempt++) {
    upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${opts.apiKey}`,
      },
      body: JSON.stringify(reqBody),
      signal: opts.signal,
    });
    if (upstream.ok) break;

    const errBody = await upstream.text();
    const drop = upstream.status === 400 ? droppableParamFromError(errBody, reqBody) : null;
    if (!drop) {
      console.error(`[llm/openai-responses] ${upstream.status} ${errBody.slice(0, 500)}`);
      throw new Error(`LLM API error ${upstream.status}: ${errBody}`);
    }
    console.warn(`[llm/openai-responses] ${opts.model} rejected '${drop}', retrying without it`);
    applyDroppedParams(reqBody, [drop]);
    let set = droppedParamsByModel.get(opts.model);
    if (!set) droppedParamsByModel.set(opts.model, (set = new Set()));
    set.add(drop);
    upstream = null;
  }
  if (!upstream || !upstream.body) throw new Error("LLM API: no response body");

  const translator = new ResponsesSSEToOpenAITranslator();
  translator.setModel(opts.model);

  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const enc = new TextEncoder();
  let buffer = "";

  const out = new ReadableStream({
    async pull(controller) {
      // Loop until we enqueue at least one chunk or upstream closes, so an
      // event we don't translate can't stall the consumer.
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        let enqueued = false;
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const event = JSON.parse(data) as ResponsesStreamEvent;
            for (const c of translator.translate(event)) {
              controller.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
              enqueued = true;
            }
          } catch (parseErr) {
            console.warn(`[llm/openai-responses] parse error: ${(parseErr as Error).message} - line: ${line.slice(0, 200)}`);
          }
        }
        if (enqueued) return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(out, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

import { describe, test, expect, beforeAll, beforeEach, afterEach, mock } from "bun:test";
import { createTestProject, db, schema, eq } from "../../__tests__/testHelper";
import { registry } from "../agentRuns";

/**
 * Loop-level coverage for steered prompts: a prompt steered while the model is
 * producing its final response must keep the loop alive, be injected as a user
 * turn at the next turn boundary, and split the persisted assistant messages
 * around the steered turn.
 */

// Mock ONLY streamChat; everything else in ./llm stays real (nothing else in
// this path hits the network).
const llmActual = await import("../llm");

type Turn = () => Response;
let scriptedTurns: Turn[] = [];
let capturedConversations: Array<Array<{ role: string; content: unknown }>> = [];

mock.module("../llm", () => ({
  ...llmActual,
  streamChat: async (conversation: Array<{ role: string; content: unknown }>) => {
    capturedConversations.push(JSON.parse(JSON.stringify(conversation)));
    const next = scriptedTurns.shift();
    if (!next) throw new Error("no scripted LLM turn left");
    return next();
  },
}));

const { runProjectAgentLoop } = await import("../projectAgentLoop");
type LoopCtx = Parameters<typeof runProjectAgentLoop>[1];

function sseResponse(payloads: object[]): Response {
  const enc = new TextEncoder();
  const body = payloads.map((p) => `data: ${JSON.stringify(p)}\n`).join("") + "data: [DONE]\n";
  return new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode(body)); c.close(); },
  }));
}

const contentDelta = (text: string) => ({ choices: [{ delta: { content: text } }] });
const finish = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }] });

let projectId: string;
const ref = () => ({ scope: "project" as const, id: projectId });

function makeCtx(conversation: LoopCtx["conversation"]): LoopCtx {
  return {
    conversation,
    allTools: [],
    toolsJson: "[]",
    contextWindow: 128000,
    threshold: 100000,
    totalTokens: 100,
    systemPrompt: "sys",
    latestUserContent: "hello",
    clientMessageCount: 1,
    activePlanContext: null,
    projectId,
    customToolConfig: null,
    subAgentsEnabled: false,
  };
}

interface StoredRow { id: string; role: string; content: string; status: string }
async function storedMessages(): Promise<StoredRow[]> {
  return db.select().from(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
}

beforeAll(async () => {
  projectId = await createTestProject("Loop Steer Test");
});

beforeEach(() => {
  scriptedTurns = [];
  capturedConversations = [];
});

afterEach(async () => {
  registry.reset();
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  await db.delete(schema.agentRuns).where(eq(schema.agentRuns.projectId, projectId));
});

describe("runProjectAgentLoop steering", () => {
  test("without a steer the loop completes in one turn", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    scriptedTurns = [() => sseResponse([contentDelta("all done"), finish("stop")])];

    await runProjectAgentLoop(run, makeCtx([
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ]));

    expect(capturedConversations.length).toBe(1);
    expect(run.status).toBe("complete");
    const assistants = (await storedMessages()).filter((m) => m.role === "assistant");
    expect(assistants.map((a) => a.content)).toEqual(["all done"]);
  });

  test("a steer during the final response keeps the loop alive and injects the prompt", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    scriptedTurns = [
      () => {
        // Simulates the user clicking Steer while the model streams.
        run.steer("actually make it blue");
        return sseResponse([contentDelta("first answer"), finish("stop")]);
      },
      () => sseResponse([contentDelta("second answer"), finish("stop")]),
    ];

    await runProjectAgentLoop(run, makeCtx([
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ]));

    // The second LLM call must see the prior assistant text followed by the
    // steered user turn.
    expect(capturedConversations.length).toBe(2);
    const second = capturedConversations[1];
    expect(second[second.length - 1]).toEqual({ role: "user", content: "actually make it blue" });
    expect(second[second.length - 2]).toMatchObject({ role: "assistant", content: "first answer" });

    expect(run.status).toBe("complete");
    const msgs = await storedMessages();
    expect(msgs.some((m) => m.role === "user" && m.content === "actually make it blue")).toBe(true);
    const assistants = msgs.filter((m) => m.role === "assistant");
    expect(assistants.map((a) => a.content).sort()).toEqual(["first answer", "second answer"]);
    expect(assistants.every((a) => a.status === "complete")).toBe(true);
  });

  test("multiple steers drain as one combined user turn", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    scriptedTurns = [
      () => {
        run.steer("first note");
        run.steer("second note");
        return sseResponse([contentDelta("working"), finish("stop")]);
      },
      () => sseResponse([contentDelta("done"), finish("stop")]),
    ];

    await runProjectAgentLoop(run, makeCtx([
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
    ]));

    const second = capturedConversations[1];
    expect(second[second.length - 1]).toEqual({ role: "user", content: "first note\n\nsecond note" });
    // Persisted as two separate user messages, though.
    const users = (await storedMessages()).filter((m) => m.role === "user");
    expect(users.map((u) => u.content).sort()).toEqual(["first note", "second note"]);
  });
});

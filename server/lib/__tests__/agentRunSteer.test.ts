import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, db, schema, eq } from "../../__tests__/testHelper";
import { registry, type RunEvent } from "../agentRuns";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Steer Test");
});

afterEach(async () => {
  registry.reset();
  await db.delete(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
  await db.delete(schema.agentRuns).where(eq(schema.agentRuns.projectId, projectId));
});

const ref = () => ({ scope: "project" as const, id: projectId });

interface StoredRow {
  id: string;
  role: string;
  content: string;
  status: string;
}

async function storedMessages(): Promise<StoredRow[]> {
  return db.select().from(schema.chatMessages).where(eq(schema.chatMessages.projectId, projectId));
}

describe("AgentRun.steer", () => {
  test("queues a prompt and drainSteers injects it in order", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    const events: RunEvent[] = [];
    run.subscribe(0, (ev) => events.push(ev));

    expect(run.steer("first")).not.toBeNull();
    expect(run.steer("second")).not.toBeNull();
    expect(run.hasPendingSteers()).toBe(true);

    const drained = await run.drainSteers();
    expect(drained).toEqual(["first", "second"]);
    expect(run.hasPendingSteers()).toBe(false);

    const steerEvents = events.filter((e) => e.type === "steer");
    expect(steerEvents.map((e) => e.data.content)).toEqual(["first", "second"]);
    // Both point at the same rotated assistant message id.
    expect(steerEvents[0].data.assistantMsgId).toBe(run.assistantMsgId);
    expect(steerEvents[1].data.assistantMsgId).toBe(run.assistantMsgId);

    run.cancel();
  });

  test("drain with nothing streamed drops the empty placeholder and rotates", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    const originalId = run.assistantMsgId;

    run.steer("redirect please");
    await run.drainSteers();

    expect(run.assistantMsgId).not.toBe(originalId);
    const msgs = await storedMessages();
    // The pre-steer placeholder is gone; the steered user turn and a fresh
    // streaming placeholder remain.
    expect(msgs.find((m) => m.id === originalId)).toBeUndefined();
    const user = msgs.find((m) => m.role === "user");
    expect(user?.content).toBe("redirect please");
    const placeholder = msgs.find((m) => m.id === run.assistantMsgId);
    expect(placeholder?.status).toBe("streaming");

    run.cancel();
  });

  test("drain after streamed content finalizes the prior assistant message", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    const originalId = run.assistantMsgId;
    run.pushContent("work so far");

    run.steer("change of plans");
    await run.drainSteers();

    const msgs = await storedMessages();
    const prior = msgs.find((m) => m.id === originalId);
    expect(prior?.status).toBe("complete");
    expect(prior?.content).toBe("work so far");
    // Accumulators reset: the run now streams into the rotated message.
    expect(run.content).toBe("");
    expect(run.assistantMsgId).not.toBe(originalId);

    // Completion persists under the rotated id.
    run.pushContent("after steer");
    await run.complete();
    const after = (await storedMessages()).find((m) => m.id === run.assistantMsgId);
    expect(after?.status).toBe("complete");
    expect(after?.content).toBe("after steer");
  });

  test("steers that never drained are persisted as user messages on finish", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    const events: RunEvent[] = [];
    run.subscribe(0, (ev) => events.push(ev));
    run.pushContent("partial work");
    run.steer("never drained");

    run.cancel();
    // cancel() finishes asynchronously; give persistence a beat.
    await new Promise((r) => setTimeout(r, 50));

    const msgs = await storedMessages();
    expect(msgs.some((m) => m.role === "user" && m.content === "never drained")).toBe(true);
    // The steer event surfaces before the terminal done event.
    const types = events.map((e) => e.type);
    expect(types.indexOf("steer")).toBeGreaterThan(-1);
    expect(types.indexOf("steer")).toBeLessThan(types.indexOf("done"));
  });

  test("steering a finished run is rejected", async () => {
    const run = await registry.create(ref(), { projectId, graceMs: 10 });
    await run.complete();
    expect(run.steer("too late")).toBeNull();
    expect(await run.drainSteers()).toEqual([]);
  });
});

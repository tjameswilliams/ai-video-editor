import { Hono } from "hono";
import { registry } from "../lib/agentRuns";

const app = new Hono();

/**
 * Active (still-running) runs, optionally scoped to one project. Lets the client
 * discover background work to reattach to after navigating back to a project.
 */
app.get("/runs/active", (c) => {
  const projectId = c.req.query("projectId") ?? undefined;
  return c.json({ runs: registry.listActive(projectId) });
});

/**
 * Subscribe (SSE) to a run's event stream. Replays buffered events past
 * `cursor`, then live-tails until the run finishes. Disconnecting here does NOT
 * cancel the run - that's the whole point; switching away leaves it running.
 */
app.get("/runs/:runId/stream", (c) => {
  const runId = c.req.param("runId");
  const run = registry.get(runId);
  if (!run) {
    // Disposed or never existed - the client should fall back to a DB reload.
    return c.json({ error: "run not found", disposed: true }, 404);
  }
  const cursor = parseInt(c.req.query("cursor") || "0", 10) || 0;

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        try { controller.close(); } catch { /* already closed */ }
      };
      const send = (ev: { type: string; data: Record<string, unknown> }, seq: number) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ seq, type: ev.type, ...ev.data })}\n\n`));
        } catch {
          closed = true;
        }
        if (ev.type === "done" || ev.type === "error") close();
      };

      const unsub = run.subscribe(cursor, (ev) => send(ev, ev.seq));

      // If the run was already terminal, subscribe() replayed the terminal event
      // and send() closed the stream. Otherwise wait for live events.
      if (run.isTerminal() && !closed) close();

      // Client navigated away / closed the tab: stop forwarding, but leave the
      // run alive to keep working in the background.
      c.req.raw.signal.addEventListener("abort", () => { unsub(); close(); }, { once: true });
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
});

/** Cancel a run (the chat "Stop" button). */
app.post("/runs/:runId/cancel", (c) => {
  const runId = c.req.param("runId");
  const run = registry.get(runId);
  if (!run) return c.json({ error: "run not found" }, 404);
  run.cancel();
  return c.json({ ok: true });
});

/**
 * Steer a running agent: inject a user prompt at the next turn boundary of the
 * loop, without waiting for the run to complete. 409 if the run already
 * finished (the client should fall back to sending it as a normal message).
 */
app.post("/runs/:runId/steer", async (c) => {
  const run = registry.get(c.req.param("runId"));
  if (!run) return c.json({ error: "run not found" }, 404);
  const body = await c.req.json().catch(() => ({} as { content?: string }));
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!content) return c.json({ error: "content is required" }, 400);
  const accepted = run.steer(content);
  if (!accepted) return c.json({ error: "run already finished" }, 409);
  return c.json({ ok: true, messageId: accepted.messageId });
});

/**
 * Cancel ONE in-flight tool call (e.g. a ComfyUI generation) without stopping
 * the run - the tool returns a "cancelled by user" result and the agent
 * continues. `ok: false` means the call already finished (or never existed).
 */
app.post("/runs/:runId/tool-calls/:toolCallId/cancel", (c) => {
  const run = registry.get(c.req.param("runId"));
  if (!run) return c.json({ error: "run not found" }, 404);
  return c.json({ ok: run.cancelToolCall(c.req.param("toolCallId")) });
});

/**
 * Cancel ONE delegated sub-agent (including any external task it is waiting
 * on) without stopping the parent run. `ok: false` means it already finished.
 */
app.post("/runs/:runId/subagents/:delegateId/cancel", (c) => {
  const run = registry.get(c.req.param("runId"));
  if (!run) return c.json({ error: "run not found" }, 404);
  return c.json({ ok: run.cancelSubagent(c.req.param("delegateId")) });
});

export default app;

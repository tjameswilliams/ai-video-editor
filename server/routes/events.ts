import { Hono } from "hono";
import { subscribeAppEvents } from "../lib/appEvents";

const app = new Hono();

/**
 * Global change feed (SSE). The client keeps one EventSource open and
 * refreshes the affected pane when something changes outside its own
 * request flow: a project created over MCP, an asset registered by an
 * external agent, a run started by someone other than this window.
 */
app.get("/events", (c) => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsub();
        try { controller.close(); } catch { /* already closed */ }
      };
      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };

      const unsub = subscribeAppEvents((ev) => {
        write(`data: ${JSON.stringify(ev)}\n\n`);
      });
      // Comment frames keep proxies and the Electron webview from idling
      // the connection out.
      const heartbeat = setInterval(() => write(": ping\n\n"), 25000);
      write(": connected\n\n");

      c.req.raw.signal.addEventListener("abort", close, { once: true });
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

export default app;

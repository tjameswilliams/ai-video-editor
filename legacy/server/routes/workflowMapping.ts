/**
 * Mapping-session routes: create a session, run agent turns over SSE, accept
 * edits from either side of the panel, and confirm the result onto the workflow.
 *
 * The draft never affects rendering. `workflows.inputMap` is written only by
 * /accept, so an abandoned or half-finished session cannot change how anything
 * generates - the worst case is a stale row you can resume or discard.
 */

import { Hono } from "hono";
import { db, schema } from "../db/client";
import { eq, and, desc } from "drizzle-orm";
import { newId } from "../lib/nanoid";
import { createAgenticSSEResponse, type AgenticMessage } from "../lib/agenticSSE";
import { getComfyConfig } from "../lib/comfyuiClient";
import {
  buildOpeningBrief, runMappingTurn, runDryRun, type MappingSession,
} from "../lib/workflowMapAgent";
import {
  parseInputMap, validateInputMap, checkTypeExpectations, summarizeMap, EMPTY_MAP,
  type WorkflowInputMap, type FieldRequirement,
} from "../lib/workflowInputMap";
import { startSkillBuild } from "../lib/skillAgent";

const app = new Hono();

const REQUIREMENT_WORDS: Record<FieldRequirement, string> = {
  always: "always set it",
  when_asked: "only set it when I ask",
  never: "never set it",
};

async function loadSession(sessionId: string): Promise<{ session: MappingSession; row: any } | null> {
  const [row] = await db.select().from(schema.workflowMapSessions)
    .where(eq(schema.workflowMapSessions.id, sessionId));
  if (!row) return null;

  const [wf] = await db.select().from(schema.workflows)
    .where(eq(schema.workflows.id, row.workflowId));
  if (!wf || !wf.workflowJson) return null;

  const config = await getComfyConfig();
  const baseUrl = wf.overrideBaseUrl || config.baseUrl || "http://localhost:8188";

  const draft = parseInputMap(row.draftMap) ?? { ...EMPTY_MAP, fields: [] };
  const session: MappingSession = {
    id: row.id,
    workflowId: wf.id,
    workflowName: wf.name,
    workflowJson: wf.workflowJson,
    workflowType: wf.workflowType,
    baseUrl,
    draft,
    messages: JSON.parse(row.messages || "[]") as AgenticMessage[],
    pendingQuestion: null,
    meta: {},
  };
  return { session, row };
}

async function saveSession(session: MappingSession): Promise<void> {
  await db.update(schema.workflowMapSessions).set({
    draftMap: JSON.stringify(session.draft),
    messages: JSON.stringify(session.messages),
    updatedAt: new Date().toISOString(),
  }).where(eq(schema.workflowMapSessions.id, session.id));
}

/** Everything the panel needs to render: draft, validation state, meta. */
function sessionPayload(session: MappingSession, extra: Record<string, unknown> = {}) {
  const validation = validateInputMap(session.draft, session.workflowJson);
  // Type-implied expectations ride alongside graph validation so the panel can
  // flag "fflf workflow whose end frame is optional" before it becomes a video
  // that looks wrong rather than one that errors.
  const typeIssues = session.draft.fields.length > 0
    ? checkTypeExpectations(session.draft, session.meta.workflowType ?? session.workflowType)
    : [];
  return {
    sessionId: session.id,
    workflowId: session.workflowId,
    workflowName: session.workflowName,
    draft: session.draft,
    summary: summarizeMap(session.draft),
    issues: [...validation.issues, ...typeIssues],
    pendingQuestion: session.pendingQuestion,
    meta: session.meta,
    ...extra,
  };
}

// Create (or resume) a mapping session for a workflow.
app.post("/plugins/comfyui/workflows/:id/map-sessions", async (c) => {
  const workflowId = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const trigger = ["upload", "replace", "manual", "failure"].includes(body.trigger) ? body.trigger : "manual";

  const [wf] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, workflowId));
  if (!wf) return c.json({ error: "Workflow not found" }, 404);
  if (!wf.workflowJson) return c.json({ error: "Workflow has no JSON to map" }, 400);

  // Resume an open session rather than stacking drafts for the same workflow -
  // reopening the panel should land you back where you were.
  if (!body.restart) {
    const [existing] = await db.select().from(schema.workflowMapSessions)
      .where(and(
        eq(schema.workflowMapSessions.workflowId, workflowId),
        eq(schema.workflowMapSessions.status, "open"),
      ))
      .orderBy(desc(schema.workflowMapSessions.createdAt));
    if (existing) {
      const loaded = await loadSession(existing.id);
      if (loaded) return c.json(sessionPayload(loaded.session, { resumed: true, trigger: existing.trigger }));
    }
  }

  const now = new Date().toISOString();
  const id = newId();
  // Seed the draft from any previously confirmed map so a re-map revises rather
  // than restarts.
  const seed = parseInputMap(wf.inputMap);
  await db.insert(schema.workflowMapSessions).values({
    id,
    workflowId,
    status: "open",
    draftMap: JSON.stringify(seed ?? { ...EMPTY_MAP, fields: [] }),
    messages: "[]",
    trigger,
    openingContext: typeof body.context === "string" ? body.context : null,
    createdAt: now,
    updatedAt: now,
  });

  const loaded = await loadSession(id);
  if (!loaded) return c.json({ error: "Failed to create session" }, 500);
  return c.json(sessionPayload(loaded.session, { resumed: false, trigger }), 201);
});

// Current session state (used on panel open / reconnect).
app.get("/plugins/comfyui/map-sessions/:id", async (c) => {
  const loaded = await loadSession(c.req.param("id"));
  if (!loaded) return c.json({ error: "Session not found" }, 404);
  return c.json(sessionPayload(loaded.session, {
    status: loaded.row.status,
    trigger: loaded.row.trigger,
    transcript: renderTranscript(loaded.session.messages),
  }));
});

/**
 * Replay the transcript for the panel. Tool calls become compact activity lines
 * rather than raw JSON - the panel shows what the agent did, not its wire format.
 */
function renderTranscript(messages: AgenticMessage[]) {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ kind: "user", text: typeof m.content === "string" ? m.content : "" });
    } else if (m.role === "assistant") {
      const text = typeof m.content === "string" ? m.content : "";
      if (text.trim()) out.push({ kind: "assistant", text });
      for (const tc of m.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch { /* ignore */ }
        out.push({ kind: "tool", name: tc.function.name, args });
      }
    }
  }
  return out;
}

// Run one agent turn, streaming over SSE. `message` is the user's reply (absent
// on the opening turn, which is seeded from the graph digest instead).
app.get("/plugins/comfyui/map-sessions/:id/stream", async (c) => {
  const sessionId = c.req.param("id");
  const message = c.req.query("message") ?? null;

  const loaded = await loadSession(sessionId);
  if (!loaded) return c.json({ error: "Session not found" }, 404);
  const { session, row } = loaded;

  let userMessage = message;
  if (session.messages.length === 0) {
    userMessage = await buildOpeningBrief(session, row.trigger, row.openingContext);
  }

  return createAgenticSSEResponse(
    c.req.raw.signal,
    async (sse) => {
      const { askedUser } = await runMappingTurn(session, sse, userMessage);
      await saveSession(session);
      // The draft moves as the agent works, so ship the authoritative state with
      // the turn's end rather than making the panel re-fetch and risk a race.
      sse.send("mapping_state", sessionPayload(session, { askedUser }) as unknown as Record<string, unknown>);
      sse.send("done", { askedUser });
    },
    (msg) => console.error("[workflow-map] stream error:", msg),
  );
});

/**
 * Direct edit from the field table. Applied to the draft AND recorded as a user
 * message, so the agent sees the decision on its next turn and can revise the
 * field's guidance to match - the table and the conversation stay one state.
 */
app.post("/plugins/comfyui/map-sessions/:id/field", async (c) => {
  const loaded = await loadSession(c.req.param("id"));
  if (!loaded) return c.json({ error: "Session not found" }, 404);
  const { session } = loaded;

  const body = await c.req.json().catch(() => ({}));
  const key = String(body.key ?? "");
  const idx = session.draft.fields.findIndex((f) => f.key === key);
  if (idx < 0) return c.json({ error: `No field "${key}"` }, 404);

  const field = session.draft.fields[idx];
  const notes: string[] = [];

  if (body.remove) {
    session.draft.fields.splice(idx, 1);
    notes.push(`I removed the "${field.label}" (${key}) field from the map.`);
  } else {
    if (body.requirement && body.requirement !== field.requirement) {
      notes.push(`For "${field.label}" (${key}): ${REQUIREMENT_WORDS[body.requirement as FieldRequirement]}.`);
      field.requirement = body.requirement;
    }
    if (typeof body.guidance === "string" && body.guidance !== field.guidance) {
      field.guidance = body.guidance;
      notes.push(`I rewrote the guidance for "${key}" to: ${body.guidance}`);
    }
    if (typeof body.label === "string") field.label = body.label;
    if (body.default !== undefined) field.default = body.default;
    if (body.unit !== undefined) {
      const unit = body.unit === "seconds" || body.unit === "frames" ? body.unit : undefined;
      if (unit !== field.unit) {
        field.unit = unit;
        notes.push(unit
          ? `"${field.key}" takes its value in ${unit} - I set the unit explicitly.`
          : `I cleared the declared unit on "${field.key}".`);
      }
    }
  }

  if (notes.length > 0) {
    session.messages.push({ role: "user", content: `[table edit] ${notes.join(" ")}` });
  }
  await saveSession(session);
  return c.json(sessionPayload(session));
});

app.post("/plugins/comfyui/map-sessions/:id/dry-run", async (c) => {
  const loaded = await loadSession(c.req.param("id"));
  if (!loaded) return c.json({ error: "Session not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  const result = await runDryRun(loaded.session, body.include_optional !== false);
  return c.json(result);
});

// Confirm the draft onto the workflow. This is the only path that changes how
// the workflow renders.
app.post("/plugins/comfyui/map-sessions/:id/accept", async (c) => {
  const loaded = await loadSession(c.req.param("id"));
  if (!loaded) return c.json({ error: "Session not found" }, 404);
  const { session } = loaded;

  const validation = validateInputMap(session.draft, session.workflowJson);
  const errors = validation.issues.filter((i) => i.severity === "error");
  if (errors.length > 0) {
    return c.json({ error: "Map has unresolved errors", issues: errors }, 400);
  }
  if (session.draft.fields.length === 0) {
    return c.json({ error: "Map has no fields" }, 400);
  }

  const map: WorkflowInputMap = session.draft;
  const now = new Date().toISOString();
  const updates: Record<string, unknown> = {
    inputMap: JSON.stringify(map),
    mapStatus: "confirmed",
    updatedAt: now,
  };
  if (map.outputNodeId) updates.outputNodeId = map.outputNodeId;

  const body = await c.req.json().catch(() => ({}));
  if (typeof body.workflowType === "string") updates.workflowType = body.workflowType;
  if (typeof body.description === "string") updates.description = body.description;

  await db.update(schema.workflows).set(updates).where(eq(schema.workflows.id, session.workflowId));
  await db.update(schema.workflowMapSessions)
    .set({ status: "accepted", updatedAt: now })
    .where(eq(schema.workflowMapSessions.id, session.id));

  const [wf] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, session.workflowId));
  // The skill is written against the confirmed input contract, so the first
  // confirmed map is the moment to research one.
  const skillStarted = !!wf && !wf.promptGuide?.trim() && startSkillBuild(wf.id);
  return c.json({ success: true, workflow: { ...wf, workflowJson: undefined }, summary: summarizeMap(map), skillStarted });
});

app.post("/plugins/comfyui/map-sessions/:id/abandon", async (c) => {
  const id = c.req.param("id");
  await db.update(schema.workflowMapSessions)
    .set({ status: "abandoned", updatedAt: new Date().toISOString() })
    .where(eq(schema.workflowMapSessions.id, id));
  return c.json({ success: true });
});

export default app;

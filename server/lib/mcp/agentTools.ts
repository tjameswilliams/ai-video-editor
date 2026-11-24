import { basename } from "path";
import { readFile, readdir, stat } from "fs/promises";
import { db, schema } from "../../db/client";
import { eq, desc } from "drizzle-orm";
import { registry, RunConflictError } from "../agentRuns";
import { startChatRun, type ChatAttachment } from "../startChatRun";
import { saveUploadBuffer, resolveUploadPath, ensureUploadsDir } from "../uploadPaths";
import { registerUploadAsset } from "../assetRegistry";
import { describeImageCached } from "../vision";
import { executeToolCall } from "../toolExecutor";
import type { McpToolSession, McpToolResult } from "./directTools";

// The "agent interface" surface: an external agent drives the in-app chat
// agent as a subagent. Poll-oriented by design - runs can outlive any one
// MCP request, so send_message returns a run id and the caller watches it
// with get_run_events / wait_for_run.

type ChatMessageRow = typeof schema.chatMessages.$inferSelect;

const projectIdProp = {
  project_id: {
    type: "string" as const,
    description: "Project ID (uses active project if omitted)",
  },
};

export const AGENT_TOOL_SCHEMAS: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {
  send_message: {
    description:
      "Send a message to the in-app editing agent and start a run. Returns { run_id, assistant_msg_id }; watch progress with get_run_events or wait_for_run. Images can be attached by absolute file path or base64. If a run is already active for the project, the error includes its id: steer_run, wait_for_run, or cancel_run it instead.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The user-turn text for the agent" },
        image_paths: {
          type: "array",
          items: { type: "string" },
          description: "Absolute paths of image files on this machine to attach",
        },
        images_base64: {
          type: "array",
          items: {
            type: "object",
            properties: {
              data: { type: "string", description: "Base64 image data (no data: prefix)" },
              media_type: { type: "string", description: "e.g. image/png" },
              name: { type: "string" },
            },
            required: ["data", "media_type"],
          },
          description: "Inline base64 images to attach",
        },
        ...projectIdProp,
      },
      required: ["message"],
    },
  },
  get_run_status: {
    description: "Get the status of an agent run: running, complete, error, or cancelled.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
  get_run_events: {
    description:
      "Read a run's event stream from a cursor: agent text, tool results, plan updates, done/error. Returns { events, next_cursor, has_more, status }; pass next_cursor back to page forward while the run progresses.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        cursor: { type: "number", description: "Return events with seq greater than this (default 0)" },
        max_chars: { type: "number", description: "Approximate response size cap (default 20000)" },
      },
      required: ["run_id"],
    },
  },
  wait_for_run: {
    description: "Block until a run finishes or the timeout elapses. Returns { status, timed_out, final_text }.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string" },
        timeout_seconds: { type: "number", description: "Default 60, max 300" },
      },
      required: ["run_id"],
    },
  },
  steer_run: {
    description: "Inject a user prompt into a running agent run at its next turn boundary.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" }, message: { type: "string" } },
      required: ["run_id", "message"],
    },
  },
  cancel_run: {
    description: "Cancel a running agent run.",
    inputSchema: {
      type: "object",
      properties: { run_id: { type: "string" } },
      required: ["run_id"],
    },
  },
  get_transcript: {
    description: "Get the recent chat transcript for a project (newest last).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max messages (default 20)" },
        ...projectIdProp,
      },
    },
  },
  export_project: {
    description:
      "Render the project timeline to a video file and return { file_name, file_path, http_url }. Runs inline; exports can take minutes, so raise your client's tool timeout if needed.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", description: "mp4 (default), webm, mov" },
        quality: { type: "string" },
        resolution: { type: "string", description: "e.g. 1920x1080" },
        ...projectIdProp,
      },
    },
  },
  list_outputs: {
    description:
      "List generated media and exports for a project, newest first. Each entry has file_path (absolute, on this machine) and http_url (streamable, supports Range).",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["export", "video", "image", "audio"], description: "Filter by kind" },
        limit: { type: "number", description: "Default 20" },
        ...projectIdProp,
      },
    },
  },
  get_output: {
    description: "Resolve a stored output file name to { file_path, http_url, size, mime_type }.",
    inputSchema: {
      type: "object",
      properties: { file_name: { type: "string", description: "Stored file name, e.g. export_abc123.mp4" } },
      required: ["file_name"],
    },
  },
};

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", tiff: "image/tiff", svg: "image/svg+xml",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", avi: "video/x-msvideo",
  wav: "audio/wav", mp3: "audio/mpeg", ogg: "audio/ogg", flac: "audio/flac", aac: "audio/aac", m4a: "audio/mp4",
};

function mimeForName(name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

function ok(data: unknown): McpToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(data: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    isError: true,
  };
}

function outputEntry(fileName: string, origin: string) {
  return {
    file_name: fileName,
    file_path: resolveUploadPath(fileName),
    http_url: `${origin}/api/uploads/${fileName}`,
  };
}

async function resolveProjectId(args: Record<string, unknown>, session: McpToolSession): Promise<string | McpToolResult> {
  const projectId = (args.project_id as string) || session.activeProjectId;
  if (!projectId) {
    return fail("No project selected. Use set_active_project or pass project_id.");
  }
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) return fail(`Project "${projectId}" not found.`);
  return projectId;
}

// Upper bound on how long send_message waits for the vision describe of
// attached images before starting the run. The web client fires describe
// the moment a file is attached, so by send time it is usually done; an
// MCP caller hands us the image and the message together, so we give the
// describe a head start here. Past the bound the run starts anyway and the
// description lands on the asset row when it finishes.
const DESCRIBE_WAIT_MS = 30_000;

/**
 * Store one attachment, register it as a project asset (so it shows in the
 * asset library and the agent's recent-asset context), and kick off the
 * vision describe for images. Mirrors what the web client does on attach.
 */
async function storeAttachment(
  projectId: string,
  buffer: Buffer,
  name: string,
  mime: string,
  describes: Array<Promise<unknown>>
): Promise<ChatAttachment> {
  const { url, storedName, filePath } = await saveUploadBuffer(buffer, name);
  const registered = await registerUploadAsset({ projectId, storedName, fileName: name, fileSize: buffer.length });
  if (registered?.type === "image" && /\.(png|jpg|jpeg|gif|webp|bmp|tiff)$/i.test(storedName)) {
    describes.push(
      describeImageCached(filePath, storedName, name).catch((err) => {
        console.warn(`[mcp] vision describe failed for "${name}":`, (err as Error).message);
      })
    );
  }
  return { url, name, type: mime };
}

async function collectAttachments(
  args: Record<string, unknown>,
  projectId: string
): Promise<ChatAttachment[] | McpToolResult> {
  const attachments: ChatAttachment[] = [];
  const describes: Array<Promise<unknown>> = [];

  const imagePaths = (args.image_paths as string[] | undefined) || [];
  for (const path of imagePaths) {
    const mime = mimeForName(path);
    if (!mime.startsWith("image/")) return fail(`Not an image file: ${path}`);
    let buffer: Buffer;
    try {
      buffer = await readFile(path);
    } catch {
      return fail(`Cannot read file: ${path}`);
    }
    attachments.push(await storeAttachment(projectId, buffer, basename(path), mime, describes));
  }

  const imagesBase64 = (args.images_base64 as Array<{ data: string; media_type: string; name?: string }> | undefined) || [];
  for (const img of imagesBase64) {
    if (!img.media_type?.startsWith("image/")) return fail(`Not an image media type: ${img.media_type}`);
    const ext = img.media_type.split("/").pop() || "png";
    const name = img.name || `attachment.${ext === "jpeg" ? "jpg" : ext}`;
    let buffer: Buffer;
    try {
      buffer = Buffer.from(img.data, "base64");
    } catch {
      return fail("Invalid base64 image data.");
    }
    if (buffer.length === 0) return fail("Empty base64 image data.");
    attachments.push(await storeAttachment(projectId, buffer, name, img.media_type, describes));
  }

  if (describes.length > 0) {
    // Bounded wait so the run's system prompt (recent assets) carries the
    // descriptions. Failures were already swallowed per-describe above.
    await Promise.race([
      Promise.all(describes),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, DESCRIBE_WAIT_MS);
        (t as { unref?: () => void }).unref?.();
      }),
    ]);
  }

  return attachments;
}

async function sendMessage(args: Record<string, unknown>, session: McpToolSession): Promise<McpToolResult> {
  const projectIdOrErr = await resolveProjectId(args, session);
  if (typeof projectIdOrErr !== "string") return projectIdOrErr;
  const projectId = projectIdOrErr;

  const message = args.message as string;
  if (!message || !message.trim()) return fail("message is required.");

  const attachmentsOrErr = await collectAttachments(args, projectId);
  if (!Array.isArray(attachmentsOrErr)) return attachmentsOrErr;
  const attachments = attachmentsOrErr;

  // Durable history substitutes for the message array the web client re-sends
  // each turn. Roles other than user/assistant are dropped: summaries are
  // persisted as system rows, and startChatRun prepends its own system prompt.
  const rows = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.projectId, projectId))
    .orderBy(schema.chatMessages.createdAt);
  const history = rows
    .filter((r: ChatMessageRow) => r.role === "user" || r.role === "assistant")
    .map((r: ChatMessageRow) => ({ role: r.role, content: r.content || "" }));

  try {
    const { runId, assistantMsgId } = await startChatRun({
      projectId,
      clientMessages: [
        ...history,
        { role: "user", content: message, attachments: attachments.length > 0 ? attachments : undefined },
      ],
    });
    return ok({ run_id: runId, assistant_msg_id: assistantMsgId });
  } catch (err) {
    if (err instanceof RunConflictError) {
      return fail({
        error: "A run is already active for this project.",
        active_run_id: err.existingRunId,
        hint: "Use steer_run to add to it, wait_for_run to let it finish, or cancel_run to stop it.",
      });
    }
    throw err;
  }
}

async function getRunStatus(args: Record<string, unknown>): Promise<McpToolResult> {
  const runId = args.run_id as string;
  const run = registry.get(runId);
  if (run) {
    return ok({ status: run.status, last_seq: run.lastSeq, error: run.error || undefined });
  }
  const [row] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
  if (!row) return fail(`Run "${runId}" not found.`);
  return ok({ status: row.status, error: row.error || undefined });
}

interface SimplifiedEvent {
  seq: number;
  type: string;
  [key: string]: unknown;
}

function truncate(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}... [truncated ${text.length - max} chars]`;
}

function getRunEvents(args: Record<string, unknown>): McpToolResult {
  const runId = args.run_id as string;
  const cursor = typeof args.cursor === "number" ? args.cursor : 0;
  const maxChars = Math.min(typeof args.max_chars === "number" ? args.max_chars : 20000, 200000);

  const run = registry.get(runId);
  if (!run) {
    return fail(`Run "${runId}" is not in memory (finished more than a minute ago, or unknown). Use get_run_status for its final state and get_transcript for the conversation.`);
  }

  // Replay is synchronous; unsubscribe immediately so this poll never holds
  // a live subscription.
  const raw: Array<{ seq: number; type: string; data: Record<string, unknown> }> = [];
  run.subscribe(cursor, (ev) => { raw.push(ev); })();

  const events: SimplifiedEvent[] = [];
  let used = 0;
  let included = 0;
  let hasMore = false;

  const push = (ev: SimplifiedEvent, size: number) => {
    if (used + size > maxChars && events.length > 0) return false;
    events.push(ev);
    used += size;
    return true;
  };

  for (const ev of raw) {
    let out: SimplifiedEvent | null = null;
    switch (ev.type) {
      case "content":
      case "thinking": {
        const text = String(ev.data.text ?? "");
        const last = events[events.length - 1];
        // Coalesce streaming deltas into one block per contiguous stretch.
        if (last && last.type === ev.type) {
          last.text = String(last.text || "") + text;
          last.seq = ev.seq;
          used += text.length;
          included = ev.seq;
          if (used > maxChars) { hasMore = true; break; }
          continue;
        }
        out = { seq: ev.seq, type: ev.type, text };
        break;
      }
      case "tool_call_result":
        out = {
          seq: ev.seq,
          type: "tool_result",
          name: ev.data.name,
          success: ev.data.success,
          result: truncate(ev.data.result, 600),
        };
        break;
      case "plan_update":
        out = { seq: ev.seq, type: "plan_update", plan: ev.data };
        break;
      case "steer":
        out = { seq: ev.seq, type: "steer", message: ev.data.content };
        break;
      case "subagent_event": {
        const kind = ev.data.kind;
        if (kind === "start" || kind === "end") {
          out = { seq: ev.seq, type: "subagent", kind, delegate_id: ev.data.delegateId };
        }
        break;
      }
      case "done":
        out = { seq: ev.seq, type: "done" };
        break;
      case "error":
        out = { seq: ev.seq, type: "error", message: ev.data.message };
        break;
      default:
        // context_status, assistant_msg_id, summarizing, tool_call_start and
        // other UI-oriented events are noise for an external agent.
        break;
    }
    if (out) {
      const size = JSON.stringify(out).length;
      if (!push(out, size)) { hasMore = true; break; }
    }
    included = ev.seq;
  }

  const nextCursor = events.length > 0 ? Number(events[events.length - 1].seq) : Math.max(cursor, included);
  return ok({
    events,
    next_cursor: nextCursor,
    has_more: hasMore,
    status: run.status,
  });
}

async function waitForRun(args: Record<string, unknown>): Promise<McpToolResult> {
  const runId = args.run_id as string;
  const requested = typeof args.timeout_seconds === "number" ? args.timeout_seconds : 60;
  const timeoutMs = Math.max(1, Math.min(requested, 300)) * 1000;

  const run = registry.get(runId);
  if (!run) {
    const [row] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, runId));
    if (!row) return fail(`Run "${runId}" not found.`);
    return ok({ status: row.status, timed_out: false });
  }

  let unsubscribe: () => void = () => {};
  const outcome = await new Promise<"finished" | "timeout">((resolve) => {
    if (run.isTerminal()) { resolve("finished"); return; }
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    unsubscribe = run.subscribe(run.lastSeq, (ev) => {
      if (ev.type === "done" || ev.type === "error") {
        clearTimeout(timer);
        resolve("finished");
      }
    });
    // A terminal event may have landed between the check above and subscribe;
    // subscribe() replayed it synchronously if so, but re-check to be safe.
    if (run.isTerminal()) { clearTimeout(timer); resolve("finished"); }
  });
  unsubscribe();

  if (outcome === "timeout") {
    return ok({ status: run.status, timed_out: true });
  }
  return ok({
    status: run.status,
    timed_out: false,
    final_text: run.content || undefined,
    error: run.error || undefined,
  });
}

function steerRun(args: Record<string, unknown>): McpToolResult {
  const runId = args.run_id as string;
  const message = args.message as string;
  if (!message || !message.trim()) return fail("message is required.");
  const run = registry.get(runId);
  if (!run) return fail(`Run "${runId}" is not active.`);
  const res = run.steer(message);
  if (!res) return fail(`Run "${runId}" already finished; use send_message instead.`);
  return ok({ ok: true, message_id: res.messageId });
}

function cancelRun(args: Record<string, unknown>): McpToolResult {
  const runId = args.run_id as string;
  const run = registry.get(runId);
  if (!run) return fail(`Run "${runId}" is not active.`);
  run.cancel();
  return ok({ ok: true });
}

async function getTranscript(args: Record<string, unknown>, session: McpToolSession): Promise<McpToolResult> {
  const projectIdOrErr = await resolveProjectId(args, session);
  if (typeof projectIdOrErr !== "string") return projectIdOrErr;
  const limit = Math.min(typeof args.limit === "number" ? args.limit : 20, 200);

  const rows = await db.select().from(schema.chatMessages)
    .where(eq(schema.chatMessages.projectId, projectIdOrErr))
    .orderBy(desc(schema.chatMessages.createdAt))
    .limit(limit);

  const messages = rows.reverse().map((r: ChatMessageRow) => {
    let toolNames: string[] | undefined;
    try {
      const calls = r.toolCalls ? JSON.parse(r.toolCalls) : null;
      if (Array.isArray(calls) && calls.length > 0) {
        toolNames = calls.map((tc: { name?: string }) => tc.name || "unknown");
      }
    } catch {}
    return {
      role: r.role,
      content: r.content,
      tool_calls: toolNames,
      created_at: r.createdAt,
    };
  });
  return ok({ project_id: projectIdOrErr, messages });
}

async function exportProject(args: Record<string, unknown>, session: McpToolSession, origin: string): Promise<McpToolResult> {
  const projectIdOrErr = await resolveProjectId(args, session);
  if (typeof projectIdOrErr !== "string") return projectIdOrErr;

  const toolArgs: Record<string, unknown> = {};
  if (args.format) toolArgs.format = args.format;
  if (args.quality) toolArgs.quality = args.quality;
  if (args.resolution) toolArgs.resolution = args.resolution;

  const res = await executeToolCall("compose_and_export", toolArgs, projectIdOrErr);
  if (!res.success) return fail(res.result);

  const { downloadUrl, fileName } = res.result as { downloadUrl: string; fileName: string };
  const storedName = downloadUrl.replace("/api/uploads/", "");
  return ok({
    ...outputEntry(storedName, origin),
    display_name: fileName,
  });
}

async function listOutputs(args: Record<string, unknown>, session: McpToolSession, origin: string): Promise<McpToolResult> {
  const projectIdOrErr = await resolveProjectId(args, session);
  if (typeof projectIdOrErr !== "string") return projectIdOrErr;
  const limit = Math.min(typeof args.limit === "number" ? args.limit : 20, 100);
  const typeFilter = args.type as string | undefined;

  const entries: Array<Record<string, unknown>> = [];

  if (!typeFilter || typeFilter !== "export") {
    const assetRows = await db.select().from(schema.assets)
      .where(eq(schema.assets.projectId, projectIdOrErr))
      .orderBy(desc(schema.assets.createdAt))
      .limit(limit);
    for (const a of assetRows) {
      if (typeFilter && a.type !== typeFilter) continue;
      const storedName = basename(a.filePath || "");
      if (!storedName) continue;
      entries.push({
        source: "asset",
        type: a.type,
        ...outputEntry(storedName, origin),
        description: a.description || undefined,
        prompt: a.prompt || undefined,
        on_timeline: a.onTimeline === 1,
        created_at: a.createdAt,
      });
    }
  }

  if (!typeFilter || typeFilter === "export") {
    // Exports have no DB row; they only exist as export_<id>.<ext> files.
    const dir = ensureUploadsDir();
    const names = (await readdir(dir)).filter((n) => n.startsWith("export_"));
    const withTimes = await Promise.all(names.map(async (n) => {
      try {
        const s = await stat(`${dir}/${n}`);
        return { name: n, mtime: s.mtime.toISOString(), size: s.size };
      } catch {
        return null;
      }
    }));
    for (const f of withTimes.filter(Boolean) as Array<{ name: string; mtime: string; size: number }>) {
      entries.push({
        source: "export",
        type: "export",
        ...outputEntry(f.name, origin),
        size: f.size,
        created_at: f.mtime,
      });
    }
  }

  entries.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  return ok({ outputs: entries.slice(0, limit) });
}

async function getOutput(args: Record<string, unknown>, origin: string): Promise<McpToolResult> {
  const fileName = args.file_name as string;
  if (!fileName) return fail("file_name is required.");
  const filePath = resolveUploadPath(fileName);
  if (!filePath) return fail(`Invalid file name: ${fileName}`);
  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch {
    return fail(`File not found: ${fileName}`);
  }
  return ok({
    ...outputEntry(fileName, origin),
    size,
    mime_type: mimeForName(fileName),
  });
}

export async function callAgentTool(
  name: string,
  args: Record<string, unknown>,
  session: McpToolSession,
  origin: string
): Promise<McpToolResult> {
  switch (name) {
    case "send_message": return sendMessage(args, session);
    case "get_run_status": return getRunStatus(args);
    case "get_run_events": return getRunEvents(args);
    case "wait_for_run": return waitForRun(args);
    case "steer_run": return steerRun(args);
    case "cancel_run": return cancelRun(args);
    case "get_transcript": return getTranscript(args, session);
    case "export_project": return exportProject(args, session, origin);
    case "list_outputs": return listOutputs(args, session, origin);
    case "get_output": return getOutput(args, origin);
    default:
      return fail(`Unknown tool: ${name}`);
  }
}

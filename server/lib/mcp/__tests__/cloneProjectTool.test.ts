import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { createTestProject, createTestTrack, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { callDirectTool, DIRECT_TOOL_SCHEMAS, type McpToolSession } from "../directTools";
import { subscribeAppEvents, type AppEvent } from "../../appEvents";

let sourceId: string;
const created: string[] = [];

beforeAll(async () => {
  sourceId = await createTestProject("Clone Tool Source");
  await createTestTrack(sourceId, { name: "V1" });
});

afterAll(async () => {
  for (const id of created) await cleanupProject(id);
  await cleanupProject(sourceId);
});

function parse(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0].text);
}

describe("clone_project MCP tool", () => {
  test("is advertised in the direct tool schemas", () => {
    expect(DIRECT_TOOL_SCHEMAS.clone_project).toBeDefined();
  });

  test("clones the active project, activates the clone, and publishes project_created", async () => {
    const session: McpToolSession = { activeProjectId: sourceId };
    const seen: AppEvent[] = [];
    const unsub = subscribeAppEvents((ev) => seen.push(ev));
    let result;
    try {
      result = await callDirectTool("clone_project", { name: "Tool Clone" }, session);
    } finally {
      unsub();
    }
    expect(result.isError).toBeFalsy();
    const body = parse(result);
    created.push(body.id);

    expect(body.id).not.toBe(sourceId);
    expect(body.name).toBe("Tool Clone");
    expect(body.source_project_id).toBe(sourceId);
    expect(body.counts.tracks).toBe(1);
    expect(session.activeProjectId).toBe(body.id);
    expect(seen).toEqual([{ type: "project_created", projectId: body.id }]);

    const [row] = await db.select().from(schema.projects).where(eq(schema.projects.id, body.id));
    expect(row.name).toBe("Tool Clone");
  });

  test("accepts an explicit project_id with no active project", async () => {
    const session: McpToolSession = { activeProjectId: null };
    const result = await callDirectTool("clone_project", { project_id: sourceId }, session);
    expect(result.isError).toBeFalsy();
    const body = parse(result);
    created.push(body.id);
    expect(body.source_project_id).toBe(sourceId);
    expect(session.activeProjectId).toBe(body.id);
  });

  test("errors without a project", async () => {
    const result = await callDirectTool("clone_project", {}, { activeProjectId: null });
    expect(result.isError).toBe(true);
  });

  test("errors for an unknown source project", async () => {
    const result = await callDirectTool("clone_project", { project_id: "nope" }, { activeProjectId: null });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Clone failed");
  });
});

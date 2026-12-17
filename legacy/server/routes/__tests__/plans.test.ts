import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import plans from "../plans";
import { db, schema, eq } from "../../__tests__/testHelper";
import { createTestProject, newId } from "../../__tests__/testHelper";
import { call } from "./routeHarness";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Plans Route Test");
});

afterEach(async () => {
  await db.delete(schema.plans).where(eq(schema.plans.projectId, projectId));
});

async function insertPlan(opts: { status: string; title?: string; steps?: unknown[] }): Promise<string> {
  const id = newId();
  const now = new Date().toISOString();
  await db.insert(schema.plans).values({
    id,
    projectId,
    title: opts.title || "Plan",
    status: opts.status,
    steps: JSON.stringify(opts.steps || []),
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe("GET /projects/:projectId/plan", () => {
  test("returns null when no plans exist", async () => {
    const r = await call<unknown>(plans, "GET", `/projects/${projectId}/plan`);
    expect(r.status).toBe(200);
    expect(r.json).toBeNull();
  });

  test("returns null when only completed/cancelled plans exist", async () => {
    await insertPlan({ status: "completed" });
    await insertPlan({ status: "cancelled" });
    const r = await call<unknown>(plans, "GET", `/projects/${projectId}/plan`);
    expect(r.json).toBeNull();
  });

  test("returns active plan with steps parsed", async () => {
    const steps = [
      { id: "s1", label: "Step 1", status: "in_progress" },
      { id: "s2", label: "Step 2", status: "pending" },
    ];
    await insertPlan({ status: "executing", title: "Active", steps });

    const r = await call<{ status: string; title: string; steps: typeof steps }>(
      plans, "GET", `/projects/${projectId}/plan`,
    );
    expect(r.status).toBe(200);
    expect(r.json.status).toBe("executing");
    expect(r.json.title).toBe("Active");
    expect(r.json.steps).toEqual(steps);
  });

  test("returns the first non-terminal plan when multiple exist", async () => {
    await insertPlan({ status: "draft", title: "Draft plan" });
    await insertPlan({ status: "completed", title: "Done plan" });

    const r = await call<{ title: string }>(plans, "GET", `/projects/${projectId}/plan`);
    expect(r.json.title).toBe("Draft plan");
  });
});

describe("DELETE /projects/:projectId/plan", () => {
  test("transitions an active plan to cancelled", async () => {
    const id = await insertPlan({ status: "executing" });
    const r = await call<{ success: boolean }>(plans, "DELETE", `/projects/${projectId}/plan`);
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);

    const [row] = await db.select().from(schema.plans).where(eq(schema.plans.id, id));
    expect(row.status).toBe("cancelled");
  });

  test("succeeds even when no active plan exists", async () => {
    const r = await call<{ success: boolean }>(plans, "DELETE", `/projects/${projectId}/plan`);
    expect(r.json.success).toBe(true);
  });

  test("does not touch already-completed plans", async () => {
    const id = await insertPlan({ status: "completed" });
    await call(plans, "DELETE", `/projects/${projectId}/plan`);
    const [row] = await db.select().from(schema.plans).where(eq(schema.plans.id, id));
    expect(row.status).toBe("completed");
  });
});

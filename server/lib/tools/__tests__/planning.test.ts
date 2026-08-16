import { describe, test, expect, beforeAll, afterEach } from "bun:test";
import { createTestProject, cleanupProject, db, schema, eq } from "../../../__tests__/testHelper";
import { planningTools } from "../planning";

let projectId: string;

beforeAll(async () => {
  projectId = await createTestProject("Plan Test Project");
});

afterEach(async () => {
  await db.delete(schema.plans).where(eq(schema.plans.projectId, projectId));
});

describe("update_plan - create", () => {
  test("creates a plan with steps in draft status", async () => {
    const result = await planningTools.update_plan({
      action: "create",
      title: "Edit Video",
      steps: [{ label: "Trim clip" }, { label: "Add transition" }],
    }, projectId);

    expect(result.success).toBe(true);
    const plan = result.result as any;
    expect(plan.title).toBe("Edit Video");
    expect(plan.status).toBe("draft");
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0].label).toBe("Trim clip");
    expect(plan.steps[0].status).toBe("pending");
    expect(plan.steps[1].label).toBe("Add transition");
  });

  test("rejects plan with no steps", async () => {
    const result = await planningTools.update_plan({
      action: "create",
      title: "Empty",
      steps: [],
    }, projectId);
    expect(result.success).toBe(false);
  });

  test("cancels existing active plan when creating new one", async () => {
    await planningTools.update_plan({
      action: "create",
      title: "Plan A",
      steps: [{ label: "Step 1" }],
    }, projectId);

    const result = await planningTools.update_plan({
      action: "create",
      title: "Plan B",
      steps: [{ label: "Step 1" }],
    }, projectId);

    expect(result.success).toBe(true);
    expect((result.result as any).title).toBe("Plan B");

    // Old plan should be cancelled
    const plans = await db.select().from(schema.plans).where(eq(schema.plans.projectId, projectId));
    const cancelled = plans.filter((p) => p.status === "cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0].title).toBe("Plan A");
  });
});

describe("update_plan - revise", () => {
  test("replaces steps on active plan", async () => {
    await planningTools.update_plan({
      action: "create",
      title: "Original",
      steps: [{ label: "Old step" }],
    }, projectId);

    const result = await planningTools.update_plan({
      action: "revise",
      title: "Revised",
      steps: [{ label: "New step A" }, { label: "New step B" }],
    }, projectId);

    expect(result.success).toBe(true);
    const plan = result.result as any;
    expect(plan.title).toBe("Revised");
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0].label).toBe("New step A");
  });

  test("fails when no active plan", async () => {
    const result = await planningTools.update_plan({
      action: "revise",
      steps: [{ label: "Step" }],
    }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("update_plan - add_steps", () => {
  test("appends steps to existing plan", async () => {
    await planningTools.update_plan({
      action: "create",
      title: "Extendable",
      steps: [{ label: "Step 1" }],
    }, projectId);

    const result = await planningTools.update_plan({
      action: "add_steps",
      steps: [{ label: "Step 2" }, { label: "Step 3" }],
    }, projectId);

    expect(result.success).toBe(true);
    expect((result.result as any).steps).toHaveLength(3);
  });
});

describe("update_plan - set_status", () => {
  test("transitions plan to executing and marks first step in_progress", async () => {
    await planningTools.update_plan({
      action: "create",
      title: "Execute Me",
      steps: [{ label: "Step A" }, { label: "Step B" }],
    }, projectId);

    const result = await planningTools.update_plan({
      action: "set_status",
      plan_status: "executing",
    }, projectId);

    expect(result.success).toBe(true);
    const plan = result.result as any;
    expect(plan.status).toBe("executing");
    expect(plan.steps[0].status).toBe("in_progress");
    expect(plan.steps[1].status).toBe("pending");
  });
});

describe("update_plan - update_step", () => {
  test("marks a step as completed", async () => {
    const createResult = await planningTools.update_plan({
      action: "create",
      title: "Step Test",
      steps: [{ label: "Do thing" }],
    }, projectId);
    const stepId = (createResult.result as any).steps[0].id;

    const result = await planningTools.update_plan({
      action: "update_step",
      step_id: stepId,
      step_status: "completed",
      step_notes: "Done successfully",
    }, projectId);

    expect(result.success).toBe(true);
    const plan = result.result as any;
    expect(plan.steps[0].status).toBe("completed");
    expect(plan.steps[0].notes).toBe("Done successfully");
  });

  test("auto-completes plan when all steps are done", async () => {
    const createResult = await planningTools.update_plan({
      action: "create",
      title: "Auto Complete",
      steps: [{ label: "Only step" }],
    }, projectId);
    const stepId = (createResult.result as any).steps[0].id;

    const result = await planningTools.update_plan({
      action: "update_step",
      step_id: stepId,
      step_status: "completed",
    }, projectId);

    expect(result.success).toBe(true);
    expect((result.result as any).status).toBe("completed");
  });

  test("auto-sets plan to executing when step marked in_progress", async () => {
    const createResult = await planningTools.update_plan({
      action: "create",
      title: "Auto Execute",
      steps: [{ label: "Step 1" }],
    }, projectId);
    const stepId = (createResult.result as any).steps[0].id;

    const result = await planningTools.update_plan({
      action: "update_step",
      step_id: stepId,
      step_status: "in_progress",
    }, projectId);

    expect(result.success).toBe(true);
    expect((result.result as any).status).toBe("executing");
  });

  test("returns error for non-existent step", async () => {
    await planningTools.update_plan({
      action: "create",
      title: "Bad Step",
      steps: [{ label: "Step" }],
    }, projectId);

    const result = await planningTools.update_plan({
      action: "update_step",
      step_id: "nonexistent",
      step_status: "completed",
    }, projectId);
    expect(result.success).toBe(false);
  });
});

describe("update_plan - unknown action", () => {
  test("returns error for unknown action", async () => {
    const result = await planningTools.update_plan({ action: "fly_to_moon" }, projectId);
    expect(result.success).toBe(false);
  });
});

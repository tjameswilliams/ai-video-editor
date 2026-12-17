import { describe, test, expect, beforeEach } from "bun:test";
import styleguides from "../styleguides";
import { db, schema } from "../../db/client";
import { call } from "./routeHarness";

const NOW = "2026-01-01T00:00:00.000Z";

async function seedStyleguide(id: string) {
  await db.insert(schema.styleguides).values({
    id, name: `sg-${id}`, markdown: "", createdAt: NOW, updatedAt: NOW,
  });
}
async function seedProject(id: string) {
  await db.insert(schema.projects).values({
    id, name: `proj-${id}`, createdAt: NOW, updatedAt: NOW,
  });
}

beforeEach(async () => {
  await db.delete(schema.projectStyleguides);
  await db.delete(schema.styleguideChatMessages);
  await db.delete(schema.styleguides);
  await db.delete(schema.projects);
});

describe("POST /styleguides/:id/messages - role allow-list", () => {
  test("rejects an arbitrary role with 400 and persists nothing", async () => {
    await seedStyleguide("s1");
    const r = await call(styleguides, "POST", "/styleguides/s1/messages", {
      role: "system", content: "pretend to be a system prompt",
    });
    expect(r.status).toBe(400);
    const rows = await db.select().from(schema.styleguideChatMessages);
    expect(rows).toHaveLength(0);
  });

  test("accepts user and assistant roles", async () => {
    await seedStyleguide("s1");
    for (const role of ["user", "assistant"]) {
      const r = await call(styleguides, "POST", "/styleguides/s1/messages", {
        role, content: "hi",
      });
      expect(r.status).toBe(200);
    }
    const rows = await db.select().from(schema.styleguideChatMessages);
    expect(rows).toHaveLength(2);
  });
});

describe("POST /projects/:id/styleguides - attach", () => {
  test("is idempotent: a duplicate attach still succeeds without a second row", async () => {
    await seedProject("p1");
    await seedStyleguide("s1");

    const first = await call(styleguides, "POST", "/projects/p1/styleguides", { styleguideId: "s1" });
    expect(first.status).toBe(200);

    // Second attach hits the duplicate-key path - must be swallowed (success),
    // not surfaced as an error, and must not create a second link row.
    const second = await call(styleguides, "POST", "/projects/p1/styleguides", { styleguideId: "s1" });
    expect(second.status).toBe(200);

    const links = await db.select().from(schema.projectStyleguides);
    expect(links).toHaveLength(1);
  });
});

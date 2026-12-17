import { describe, test, expect, beforeEach } from "bun:test";
import projects from "../projects";
import { db, schema } from "../../db/client";
import { call } from "./routeHarness";

beforeEach(async () => {
  // routes use the full schema - wipe the projects table between tests.
  await db.delete(schema.projects);
});

describe("GET /", () => {
  test("returns empty array when no projects exist", async () => {
    const r = await call<unknown[]>(projects, "GET", "/");
    expect(r.status).toBe(200);
    expect(r.json).toEqual([]);
  });

  test("returns existing projects", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.projects).values({
      id: "p1", name: "First", createdAt: now, updatedAt: now,
    });
    const r = await call<Array<{ id: string }>>(projects, "GET", "/");
    expect(r.json).toHaveLength(1);
    expect(r.json[0].id).toBe("p1");
  });
});

describe("GET /:id", () => {
  test("returns the project", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.projects).values({
      id: "p1", name: "Get me", createdAt: now, updatedAt: now,
    });
    const r = await call<{ id: string; name: string }>(projects, "GET", "/p1");
    expect(r.status).toBe(200);
    expect(r.json.name).toBe("Get me");
  });

  test("404 when missing", async () => {
    const r = await call<{ error: string }>(projects, "GET", "/missing");
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("Not found");
  });
});

describe("POST /", () => {
  test("creates a project with defaults", async () => {
    const r = await call<{ id: string; name: string; frameRate: number; resolution: string }>(
      projects, "POST", "/", { name: "New" },
    );
    expect(r.status).toBe(201);
    expect(r.json.name).toBe("New");
    expect(r.json.frameRate).toBe(30);
    expect(r.json.resolution).toBe("1920x1080");
    expect(r.json.id).toBeTruthy();
  });

  test("'Untitled Project' name when omitted", async () => {
    const r = await call<{ name: string }>(projects, "POST", "/", {});
    expect(r.json.name).toBe("Untitled Project");
  });

  test("custom frameRate and resolution are stored", async () => {
    const r = await call<{ frameRate: number; resolution: string }>(
      projects, "POST", "/",
      { name: "60fps", frameRate: 60, resolution: "3840x2160" },
    );
    expect(r.json.frameRate).toBe(60);
    expect(r.json.resolution).toBe("3840x2160");
  });
});

describe("PUT /:id", () => {
  test("updates the project", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.projects).values({
      id: "p1", name: "Old", createdAt: now, updatedAt: now,
    });
    const r = await call<{ name: string }>(projects, "PUT", "/p1", { name: "New" });
    expect(r.status).toBe(200);
    expect(r.json.name).toBe("New");
  });
});

describe("DELETE /:id", () => {
  test("removes the project", async () => {
    const now = new Date().toISOString();
    await db.insert(schema.projects).values({
      id: "p1", name: "Bye", createdAt: now, updatedAt: now,
    });
    const r = await call<{ success: boolean }>(projects, "DELETE", "/p1");
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);

    const remaining = await db.select().from(schema.projects);
    expect(remaining).toHaveLength(0);
  });
});

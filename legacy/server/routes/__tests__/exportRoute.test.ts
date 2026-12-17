import { describe, test, expect } from "bun:test";
import exportRoute from "../exportRoute";
import { call } from "./routeHarness";

describe("POST /projects/:projectId/export", () => {
  test("404 when project does not exist", async () => {
    const r = await call<{ error: string }>(
      exportRoute, "POST", "/projects/missing/export", { format: "mp4" },
    );
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("Project not found");
  });
});

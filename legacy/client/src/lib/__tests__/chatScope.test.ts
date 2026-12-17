import { describe, test, expect } from "bun:test";
import { resolveChatSaveTarget } from "../chatScope";

describe("resolveChatSaveTarget", () => {
  test("component editing wins over everything", () => {
    expect(resolveChatSaveTarget({ editingHash: "abc", styleguideId: "s1", projectId: "p1" }))
      .toBe("component");
  });

  test("styleguide wins over project when not editing a component", () => {
    expect(resolveChatSaveTarget({ editingHash: null, styleguideId: "s1", projectId: "p1" }))
      .toBe("styleguide");
  });

  test("falls through to project", () => {
    expect(resolveChatSaveTarget({ editingHash: null, styleguideId: null, projectId: "p1" }))
      .toBe("project");
  });

  test("null when no scope is set", () => {
    expect(resolveChatSaveTarget({})).toBeNull();
    expect(resolveChatSaveTarget({ editingHash: null, styleguideId: null, projectId: null }))
      .toBeNull();
  });

  test("is deterministic for a given snapshot - the same scope always routes the same way", () => {
    // This is the whole point: user-message save and assistant-message save call
    // this with the SAME snapshot, so they can never diverge mid-stream.
    const snapshot = { editingHash: null, styleguideId: "s1", projectId: "p1" };
    const first = resolveChatSaveTarget(snapshot);
    const second = resolveChatSaveTarget(snapshot);
    expect(first).toBe(second);
    expect(first).toBe("styleguide");
  });
});

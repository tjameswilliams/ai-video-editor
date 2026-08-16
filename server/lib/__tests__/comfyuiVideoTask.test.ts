import { describe, test, expect } from "bun:test";
import { taskTagNote } from "../plugins/comfyui-video";

describe("taskTagNote", () => {
  test("no task means no note, whatever the prompt says", () => {
    expect(taskTagNote(undefined, "anything at all")).toBeUndefined();
  });

  test("a matching tag passes", () => {
    expect(taskTagNote("edit", "summary:\n[video editing + audio reuse] The table changes.")).toBeUndefined();
    expect(taskTagNote("continue", "[video continuation] The shot keeps going.")).toBeUndefined();
    expect(taskTagNote("assemble", "[reference generation] A new clip.")).toBeUndefined();
    // Keyframe completion is a legitimate assembly opener too.
    expect(taskTagNote("assemble", "[keyframe completion + reference generation] From this frame.")).toBeUndefined();
  });

  test("a missing or mismatched tag is called out with the expected tag", () => {
    expect(taskTagNote("edit", "[reference generation] Change the table.")).toContain("[video editing]");
    expect(taskTagNote("continue", "The shot continues.")).toContain("[video continuation]");
    expect(taskTagNote("assemble", "[video editing] Build a clip.")).toContain("[reference generation]");
  });
});

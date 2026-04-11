import { describe, test, expect } from "bun:test";
import { compactToolResults, estimateFullContextUsage, detectToolNarration } from "../chatHelpers";

// --- compactToolResults ---

describe("compactToolResults", () => {
  test("compacts old tool results but keeps recent ones", () => {
    const conversation: any[] = [
      { role: "system", content: "You are an AI." },
      { role: "user", content: "Do something" },
      { role: "assistant", content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "foo", arguments: "{}" } }] },
      { role: "tool", content: '{"success":true,"result":{"data":"lots of data here"}}', tool_call_id: "t1" },
      { role: "assistant", content: "", tool_calls: [{ id: "t2", type: "function", function: { name: "bar", arguments: "{}" } }] },
      { role: "tool", content: '{"success":false,"result":"some error details"}', tool_call_id: "t2" },
      { role: "assistant", content: "", tool_calls: [{ id: "t3", type: "function", function: { name: "baz", arguments: "{}" } }] },
      { role: "tool", content: '{"success":true,"result":{"big":"payload"}}', tool_call_id: "t3" },
    ];

    compactToolResults(conversation, 2);

    // First tool result should be compacted
    expect(conversation[3].content).toBe('{"success":true,"result":"(completed)"}');
    // Last two should be preserved
    expect(conversation[5].content).toBe('{"success":false,"result":"some error details"}');
    expect(conversation[7].content).toBe('{"success":true,"result":{"big":"payload"}}');
  });

  test("compacts failed tool results correctly", () => {
    const conversation: any[] = [
      { role: "tool", content: '{"success":false,"result":"error stuff"}', tool_call_id: "t1" },
      { role: "tool", content: '{"success":true,"result":"ok"}', tool_call_id: "t2" },
    ];

    compactToolResults(conversation, 0);

    expect(conversation[0].content).toBe('{"success":false,"result":"(failed)"}');
    expect(conversation[1].content).toBe('{"success":true,"result":"(completed)"}');
  });

  test("handles non-JSON tool content gracefully", () => {
    const conversation: any[] = [
      { role: "tool", content: "not json", tool_call_id: "t1" },
      { role: "tool", content: '{"success":true,"result":"ok"}', tool_call_id: "t2" },
    ];

    compactToolResults(conversation, 0);

    // Non-JSON should be left unchanged
    expect(conversation[0].content).toBe("not json");
    expect(conversation[1].content).toBe('{"success":true,"result":"(completed)"}');
  });

  test("no-ops when all results are within keepRecent", () => {
    const conversation: any[] = [
      { role: "tool", content: '{"success":true,"result":"data"}', tool_call_id: "t1" },
    ];

    compactToolResults(conversation, 4);

    expect(conversation[0].content).toBe('{"success":true,"result":"data"}');
  });

  test("handles empty conversation", () => {
    const conversation: any[] = [];
    compactToolResults(conversation);
    expect(conversation).toHaveLength(0);
  });
});

// --- estimateFullContextUsage ---

describe("estimateFullContextUsage", () => {
  test("returns non-zero for non-empty conversation", () => {
    const conversation = [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Hello world" },
    ];
    const result = estimateFullContextUsage(conversation, "[]");
    expect(result).toBeGreaterThan(0);
  });

  test("includes tool tokens in estimate", () => {
    const conversation = [{ role: "user", content: "hi" }];
    const smallTools = "[]";
    const bigTools = JSON.stringify([{ name: "a".repeat(1000) }]);

    const smallResult = estimateFullContextUsage(conversation, smallTools);
    const bigResult = estimateFullContextUsage(conversation, bigTools);

    expect(bigResult).toBeGreaterThan(smallResult);
  });

  test("returns zero for empty inputs", () => {
    const result = estimateFullContextUsage([], "");
    expect(result).toBe(0);
  });
});

// --- detectToolNarration ---

const TOOL_NAMES = ["trim_clip", "split_clip", "add_track", "generate_video", "set_track_mute", "add_overlay"];

describe("detectToolNarration", () => {
  test("detects 'I'll trim the clip' as narration", () => {
    const result = detectToolNarration("I'll trim the clip to 5 seconds for you.", TOOL_NAMES);
    expect(result).not.toBeNull();
  });

  test("detects 'Let me use trim_clip' as narration", () => {
    const result = detectToolNarration("Let me use trim_clip to adjust the timing.", TOOL_NAMES);
    expect(result).not.toBeNull();
  });

  test("detects 'I'm going to generate a video' as narration", () => {
    const result = detectToolNarration("I'm going to generate a new video from that image.", TOOL_NAMES);
    expect(result).not.toBeNull();
  });

  test("detects 'I will add an overlay' as narration", () => {
    const result = detectToolNarration("I will add an overlay with the title text.", TOOL_NAMES);
    expect(result).not.toBeNull();
  });

  test("does NOT flag a genuine response", () => {
    const result = detectToolNarration("The clip has been trimmed successfully. It now starts at 2.5s.", TOOL_NAMES);
    expect(result).toBeNull();
  });

  test("does NOT flag a question", () => {
    const result = detectToolNarration("Would you like me to also add a transition between these clips?", TOOL_NAMES);
    expect(result).toBeNull();
  });

  test("does NOT flag short content", () => {
    const result = detectToolNarration("Done!", TOOL_NAMES);
    expect(result).toBeNull();
  });

  test("does NOT flag empty content", () => {
    expect(detectToolNarration("", TOOL_NAMES)).toBeNull();
    expect(detectToolNarration(null as any, TOOL_NAMES)).toBeNull();
  });

  test("detects 'I can mute that track' as narration", () => {
    const result = detectToolNarration("I can mute that track for you. Let me call set_track_mute.", TOOL_NAMES);
    expect(result).not.toBeNull();
  });
});

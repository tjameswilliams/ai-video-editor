import { describe, test, expect } from "bun:test";
import { eventsToSuggestions, type DetectedEvent } from "../zoomDetector";

const click = (startTime: number, endTime: number, x = 50, y = 50): DetectedEvent => ({
  type: "click",
  startTime,
  endTime,
  centerX: x,
  centerY: y,
  detectionCount: 2,
});

const typing = (startTime: number, endTime: number, x = 50, y = 50): DetectedEvent => ({
  type: "typing",
  startTime,
  endTime,
  centerX: x,
  centerY: y,
  detectionCount: 6,
});

const scroll = (startTime: number, endTime: number, x = 50, y = 50): DetectedEvent => ({
  type: "scroll",
  startTime,
  endTime,
  centerX: x,
  centerY: y,
  detectionCount: 4,
});

describe("eventsToSuggestions - best-practice shaping", () => {
  test("single click extends with pre-roll and hold-after", () => {
    const out = eventsToSuggestions([click(5, 5.5)], 30);
    expect(out).toHaveLength(1);
    const r = out[0];
    expect(r.startTime).toBeCloseTo(5 - 0.5, 5); // PRE_ROLL = 0.5
    expect(r.endTime).toBeCloseTo(5.5 + 1.5, 5); // HOLD_AFTER = 1.5
    expect(r.endTime - r.startTime).toBeGreaterThanOrEqual(2);
  });

  test("uses asymmetric transitions (snappy in, gentler out)", () => {
    const out = eventsToSuggestions([click(5, 5.5)], 30);
    expect(out[0].transitionIn).toBe(0.3);
    expect(out[0].transitionOut).toBe(0.55);
  });

  test("scale chosen by event type (click > typing > scroll)", () => {
    const c = eventsToSuggestions([click(5, 5.5)], 30)[0];
    const t = eventsToSuggestions([typing(5, 7)], 30)[0];
    const s = eventsToSuggestions([scroll(5, 7)], 30)[0];
    expect(c.scale).toBe(2.3);
    expect(t.scale).toBe(1.8);
    expect(s.scale).toBe(1.4);
  });

  test("nearby events (within MERGE_GAP) merge into ONE region - no bouncing", () => {
    // Two clicks 1.5s apart - well within MERGE_GAP (2.5s)
    const out = eventsToSuggestions([
      click(5, 5.5, 30, 30),
      click(7.5, 8, 70, 70),
    ], 30);
    expect(out).toHaveLength(1);
    // Merged region spans from first event's pre-roll to second event's hold-after
    expect(out[0].startTime).toBeCloseTo(5 - 0.5, 5);
    expect(out[0].endTime).toBeCloseTo(8 + 1.5, 5);
    // Centroid is weighted average of the two click positions
    expect(out[0].targetX).toBe(50); // (30*2 + 70*2) / 4 = 50
    expect(out[0].targetY).toBe(50);
  });

  test("distant events (gap > MERGE_GAP) stay separate", () => {
    const out = eventsToSuggestions([
      click(5, 5.5),
      click(15, 15.5), // 10s gap - way past MERGE_GAP
    ], 30);
    expect(out).toHaveLength(2);
  });

  test("merging picks the broader event type (click + scroll → scroll)", () => {
    const out = eventsToSuggestions([
      click(5, 5.5),
      scroll(7, 8),
    ], 30);
    expect(out).toHaveLength(1);
    expect(out[0].scale).toBe(1.4); // scroll-level scale
  });

  test("sub-2s regions are dropped", () => {
    // An event at the very end of the clip can't get full hold-after,
    // so the resulting region is too short and should be filtered out.
    const out = eventsToSuggestions([click(29.6, 29.7)], 30);
    // pre-roll → 29.1, hold-after clamped to 30 → end = 30; length = 0.9s
    expect(out).toHaveLength(0);
  });

  test("cooldown enforced between unmerged regions (~1s breathing room)", () => {
    // Gap > MERGE_GAP (2.5s after pre-roll/hold padding), so no merge.
    const out = eventsToSuggestions([
      click(5, 5.5),  // padded → [4.5, 7]
      click(11, 11.5), // padded → [10.5, 13]
    ], 30);
    expect(out).toHaveLength(2);
    const [a, b] = out;
    // Gap between regions must be at least COOLDOWN_GAP (1s)
    expect(b.startTime - a.endTime).toBeGreaterThanOrEqual(1);
  });

  test("region targets are clamped to [0, 100]", () => {
    const out = eventsToSuggestions([click(5, 5.5, -10, 120)], 30);
    expect(out[0].targetX).toBeGreaterThanOrEqual(0);
    expect(out[0].targetX).toBeLessThanOrEqual(100);
    expect(out[0].targetY).toBeGreaterThanOrEqual(0);
    expect(out[0].targetY).toBeLessThanOrEqual(100);
  });

  test("reason describes the event type and hold time", () => {
    const out = eventsToSuggestions([click(5, 5.5)], 30);
    expect(out[0].reason).toContain("Click");
    expect(out[0].reason).toContain("hold");
  });

  test("all suggestions use easeInOut by default", () => {
    const out = eventsToSuggestions([
      click(5, 5.5),
      typing(15, 17),
    ], 30);
    for (const s of out) {
      expect(s.easing).toBe("easeInOut");
    }
  });
});

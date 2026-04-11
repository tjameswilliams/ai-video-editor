import { describe, test, expect } from "bun:test";
import { buildTransitionPipeline, buildAudioTransitionPipeline } from "../transitionFilters";

describe("buildTransitionPipeline", () => {
  test("returns empty for no clips", () => {
    const result = buildTransitionPipeline([], []);
    expect(result.filterParts).toEqual([]);
    expect(result.finalLabel).toBe("");
    expect(result.totalDuration).toBe(0);
  });

  test("handles single clip with copy filter", () => {
    const result = buildTransitionPipeline(
      [{ label: "v0", effectiveDuration: 5 }],
      [],
    );
    expect(result.filterParts).toHaveLength(1);
    expect(result.filterParts[0]).toContain("copy");
    expect(result.finalLabel).toBe("vout");
    expect(result.totalDuration).toBe(5);
  });

  test("concatenates multiple clips without transitions", () => {
    const result = buildTransitionPipeline(
      [
        { label: "v0", effectiveDuration: 5 },
        { label: "v1", effectiveDuration: 3 },
        { label: "v2", effectiveDuration: 7 },
      ],
      [],
    );
    expect(result.filterParts).toHaveLength(1);
    expect(result.filterParts[0]).toContain("concat=n=3");
    expect(result.totalDuration).toBe(15);
  });

  test("builds xfade between two clips", () => {
    const result = buildTransitionPipeline(
      [
        { label: "v0", effectiveDuration: 5 },
        { label: "v1", effectiveDuration: 5 },
      ],
      [{ clipAIndex: 0, clipBIndex: 1, type: "crossfade", duration: 1 }],
    );
    // Should have settb + settb + xfade = 3 filter parts
    expect(result.filterParts).toHaveLength(3);
    expect(result.filterParts[2]).toContain("xfade=transition=fade");
    expect(result.filterParts[2]).toContain("duration=1.000");
    expect(result.filterParts[2]).toContain("offset=4.000"); // 5 - 1
    // Total duration: 5 + 5 - 1 = 9
    expect(result.totalDuration).toBe(9);
  });

  test("maps transition types to xfade names", () => {
    const types = [
      ["wipeLeft", "wipeleft"],
      ["slideRight", "slideright"],
      ["fadeBlack", "fadeblack"],
      ["zoomIn", "circlecrop"],
    ] as const;

    for (const [input, expected] of types) {
      const result = buildTransitionPipeline(
        [
          { label: "v0", effectiveDuration: 5 },
          { label: "v1", effectiveDuration: 5 },
        ],
        [{ clipAIndex: 0, clipBIndex: 1, type: input, duration: 1 }],
      );
      expect(result.filterParts.some((p) => p.includes(`transition=${expected}`))).toBe(true);
    }
  });

  test("falls back to fade for unknown transition type", () => {
    const result = buildTransitionPipeline(
      [
        { label: "v0", effectiveDuration: 5 },
        { label: "v1", effectiveDuration: 5 },
      ],
      [{ clipAIndex: 0, clipBIndex: 1, type: "unknownType", duration: 1 }],
    );
    expect(result.filterParts.some((p) => p.includes("transition=fade"))).toBe(true);
  });

  test("clamps transition duration to 90% of clip duration", () => {
    const result = buildTransitionPipeline(
      [
        { label: "v0", effectiveDuration: 2 },
        { label: "v1", effectiveDuration: 2 },
      ],
      [{ clipAIndex: 0, clipBIndex: 1, type: "crossfade", duration: 5 }], // 5 > 2*0.9
    );
    // Duration capped to min(5, 2*0.9, 2*0.9) = 1.8
    expect(result.filterParts.some((p) => p.includes("duration=1.800"))).toBe(true);
  });

  test("handles mix of transitions and no-transitions", () => {
    const result = buildTransitionPipeline(
      [
        { label: "v0", effectiveDuration: 5 },
        { label: "v1", effectiveDuration: 5 },
        { label: "v2", effectiveDuration: 5 },
      ],
      [{ clipAIndex: 0, clipBIndex: 1, type: "crossfade", duration: 1 }],
      // No transition between v1 and v2
    );
    // Should have xfade parts + concat part
    expect(result.filterParts.length).toBeGreaterThan(1);
    expect(result.filterParts.some((p) => p.includes("xfade"))).toBe(true);
    expect(result.filterParts.some((p) => p.includes("concat=n=2"))).toBe(true);
  });
});

describe("buildAudioTransitionPipeline", () => {
  test("returns empty for no clips", () => {
    const result = buildAudioTransitionPipeline([], []);
    expect(result.filterParts).toEqual([]);
    expect(result.finalLabel).toBe("");
  });

  test("handles single clip with acopy", () => {
    const result = buildAudioTransitionPipeline(
      [{ label: "a0", effectiveDuration: 5 }],
      [],
    );
    expect(result.filterParts[0]).toContain("acopy");
    expect(result.finalLabel).toBe("aout");
  });

  test("concatenates multiple clips without transitions", () => {
    const result = buildAudioTransitionPipeline(
      [
        { label: "a0", effectiveDuration: 5 },
        { label: "a1", effectiveDuration: 3 },
      ],
      [],
    );
    expect(result.filterParts[0]).toContain("concat=n=2:v=0:a=1");
  });

  test("builds acrossfade between clips", () => {
    const result = buildAudioTransitionPipeline(
      [
        { label: "a0", effectiveDuration: 5 },
        { label: "a1", effectiveDuration: 5 },
      ],
      [{ clipAIndex: 0, clipBIndex: 1, type: "crossfade", duration: 1 }],
    );
    expect(result.filterParts).toHaveLength(1);
    expect(result.filterParts[0]).toContain("acrossfade=d=1.000");
    expect(result.filterParts[0]).toContain("c1=tri:c2=tri");
  });
});

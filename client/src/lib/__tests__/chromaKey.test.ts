import { describe, test, expect } from "bun:test";
import { hexToRgb, chromaDistance, chromaAlpha } from "../chromaKey";

describe("hexToRgb", () => {
  test("parses 6-char hex with leading #", () => {
    expect(hexToRgb("#00ff00")).toEqual([0, 255, 0]);
    expect(hexToRgb("#ff0000")).toEqual([255, 0, 0]);
    expect(hexToRgb("#0000ff")).toEqual([0, 0, 255]);
  });

  test("parses without leading #", () => {
    expect(hexToRgb("ffffff")).toEqual([255, 255, 255]);
    expect(hexToRgb("000000")).toEqual([0, 0, 0]);
  });

  test("uppercase and lowercase both work", () => {
    expect(hexToRgb("#AABBCC")).toEqual([0xaa, 0xbb, 0xcc]);
    expect(hexToRgb("#aabbcc")).toEqual([0xaa, 0xbb, 0xcc]);
  });
});

describe("chromaDistance", () => {
  test("identical pixel and key returns ~0", () => {
    expect(chromaDistance(0, 255, 0, 0, 255, 0)).toBeCloseTo(0, 5);
  });

  test("opposite hues produce large distance", () => {
    // green vs magenta - far apart in chroma
    const d = chromaDistance(255, 0, 255, 0, 255, 0);
    expect(d).toBeGreaterThan(200);
  });

  test("luminance-only changes have low chroma distance", () => {
    // Two greys differ in brightness but not in chroma
    const d = chromaDistance(50, 50, 50, 200, 200, 200);
    expect(d).toBeCloseTo(0, 5);
  });

  test("symmetric: swapping pixel and key gives same distance", () => {
    const a = chromaDistance(120, 200, 80, 0, 255, 0);
    const b = chromaDistance(0, 255, 0, 120, 200, 80);
    expect(a).toBeCloseTo(b, 5);
  });
});

describe("chromaAlpha", () => {
  test("inside the key band → fully transparent (0)", () => {
    // dist 10, similarity 0.3 → maxDist 76.5 → 10 < 76.5 → erase
    expect(chromaAlpha(10, 0.3, 0.05)).toBe(0);
  });

  test("inside blend band → softened alpha proportional to distance", () => {
    // similarity 0.3 → maxDist 76.5; blend 0.1 → blendRange 25.5
    // dist 89.25 (halfway through blend) → alpha = 0.5 * 255 = 128 (round)
    const a = chromaAlpha(76.5 + 12.75, 0.3, 0.1);
    expect(a).toBe(128);
  });

  test("outside blend band → null (alpha untouched)", () => {
    // similarity 0.3 → maxDist 76.5; blend 0.05 → blendRange 12.75
    // dist 100 > 89.25 → outside
    expect(chromaAlpha(100, 0.3, 0.05)).toBeNull();
  });

  test("blend disabled (0) means hard cutoff", () => {
    expect(chromaAlpha(76.5, 0.3, 0)).toBeNull();
    expect(chromaAlpha(76.4, 0.3, 0)).toBe(0);
  });

  test("alpha is clamped to 255 in the blend band", () => {
    const a = chromaAlpha(1000, 0.3, 1.0);
    expect(a === null || a <= 255).toBe(true);
  });

  test("similarity 0 with blend 0 → nothing keyed", () => {
    expect(chromaAlpha(5, 0, 0)).toBeNull();
  });

  test("similarity 0 with blend > 0 → still soft-keys close pixels via blend band", () => {
    // maxDist=0, blendRange=12.75 → dist 5 lands inside blend band.
    expect(chromaAlpha(5, 0, 0.05)).toBe(100);
  });
});

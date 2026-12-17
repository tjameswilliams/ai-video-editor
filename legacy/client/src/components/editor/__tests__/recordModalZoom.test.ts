import { describe, test, expect } from "bun:test";
import { computeZoomPresets, formatZoom } from "../RecordModal";

describe("computeZoomPresets", () => {
  test("iPhone-style 1×–3× range yields the wide + tele lens picks", () => {
    expect(computeZoomPresets(1, 3)).toEqual([1, 2, 3]);
  });

  test("ultra-wide-capable range includes 0.5×", () => {
    expect(computeZoomPresets(0.5, 5)).toEqual([0.5, 1, 2, 3, 5]);
  });

  test("keeps the true max as a reachable endpoint even when it isn't a round lens", () => {
    expect(computeZoomPresets(1, 2.9)).toEqual([1, 2, 2.9]);
  });

  test("keeps a non-round min as the first pick", () => {
    expect(computeZoomPresets(1.2, 4)).toEqual([1.2, 2, 3, 4]);
  });

  test("collapses an endpoint that coincides with a candidate (no duplicate buttons)", () => {
    expect(computeZoomPresets(1, 2)).toEqual([1, 2]);
  });

  test("returns nothing when there is no usable range", () => {
    expect(computeZoomPresets(1, 1)).toEqual([]);
    expect(computeZoomPresets(2, 1)).toEqual([]);
  });
});

describe("formatZoom", () => {
  test("renders integers without a decimal and fractions with one", () => {
    expect(formatZoom(1)).toBe("1×");
    expect(formatZoom(3)).toBe("3×");
    expect(formatZoom(0.5)).toBe("0.5×");
    expect(formatZoom(2.9)).toBe("2.9×");
  });
});

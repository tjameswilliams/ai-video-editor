import { describe, test, expect } from "bun:test";
import { inferComponentId } from "../inferComponent";
import type { Overlay } from "../../types";

function makeOverlay(over: Partial<Overlay>): Overlay {
  return {
    id: "o1",
    trackId: "t1",
    type: "text",
    name: "",
    startTime: 0,
    endTime: 5,
    x: 50, y: 50, width: 50, height: 10,
    rotation: 0, opacity: 1, anchorX: 0.5, anchorY: 0.5,
    properties: {},
    enterAnimation: "none", exitAnimation: "none",
    enterDuration: 0, exitDuration: 0,
    keyframes: [], order: 0,
    createdAt: "", updatedAt: "",
    ...over,
  };
}

describe("inferComponentId", () => {
  test("returns existing component when set", () => {
    expect(inferComponentId(makeOverlay({ component: "callout.circle" }))).toBe("callout.circle");
  });

  test("text → text.basic", () => {
    expect(inferComponentId(makeOverlay({ type: "text" }))).toBe("text.basic");
  });

  test("image → image.basic", () => {
    expect(inferComponentId(makeOverlay({ type: "image" }))).toBe("image.basic");
  });

  test("shape with circle prop → shape.circle", () => {
    expect(inferComponentId(makeOverlay({ type: "shape", properties: { shape: "circle" } }))).toBe(
      "shape.circle",
    );
  });

  test("shape with rect prop → shape.rect", () => {
    expect(inferComponentId(makeOverlay({ type: "shape", properties: { shape: "rect" } }))).toBe(
      "shape.rect",
    );
  });

  test("shape with no prop defaults to shape.rect", () => {
    expect(inferComponentId(makeOverlay({ type: "shape", properties: {} }))).toBe("shape.rect");
  });

  test("parses string properties", () => {
    expect(
      inferComponentId(
        makeOverlay({ type: "shape", properties: JSON.stringify({ shape: "circle" }) }),
      ),
    ).toBe("shape.circle");
  });

  test("malformed string properties falls back to shape.rect for shape", () => {
    expect(inferComponentId(makeOverlay({ type: "shape", properties: "{not json" }))).toBe(
      "shape.rect",
    );
  });

  test("ignores empty-string component (not truthy)", () => {
    expect(inferComponentId(makeOverlay({ component: "", type: "text" }))).toBe("text.basic");
  });

  test("falls back to text.basic for unknown type", () => {
    expect(inferComponentId(makeOverlay({ type: "unknown" as Overlay["type"] }))).toBe(
      "text.basic",
    );
  });
});

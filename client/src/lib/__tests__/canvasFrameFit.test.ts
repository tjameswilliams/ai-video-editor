import { describe, test, expect } from "bun:test";
import {
  clipRenderAspect,
  fitCanvasBox,
  coverCanvasBox,
  matchesCanvasBox,
} from "../canvasFrameFit";

const FRAME_W = 1920;
const FRAME_H = 1080;

describe("clipRenderAspect", () => {
  test("returns width/height for unrotated clips", () => {
    expect(clipRenderAspect({ width: 1920, height: 1080, rotation: 0 })).toBeCloseTo(16 / 9);
  });

  test("swaps dimensions for 90 and 270 degree rotation", () => {
    expect(clipRenderAspect({ width: 1920, height: 1080, rotation: 90 })).toBeCloseTo(9 / 16);
    expect(clipRenderAspect({ width: 1920, height: 1080, rotation: 270 })).toBeCloseTo(9 / 16);
    expect(clipRenderAspect({ width: 1920, height: 1080, rotation: 180 })).toBeCloseTo(16 / 9);
  });

  test("returns null when dimensions are unknown", () => {
    expect(clipRenderAspect({ width: null, height: 1080, rotation: 0 })).toBeNull();
    expect(clipRenderAspect({ width: 1920, height: null, rotation: 0 })).toBeNull();
  });
});

describe("fitCanvasBox (contain)", () => {
  test("vertical phone clip on a horizontal project shrinks width, keeps full height", () => {
    const box = fitCanvasBox({ width: 1080, height: 1920, rotation: 0 }, FRAME_W, FRAME_H);
    expect(box).not.toBeNull();
    expect(box!.canvasHeight).toBe(100);
    // 9:16 inside 16:9: width percent = (0.5625 / 1.7778) * 100
    expect(box!.canvasWidth).toBeCloseTo(31.64, 1);
    expect(box!.canvasX).toBe(50);
    expect(box!.canvasY).toBe(50);
    // The resulting pixel box keeps the clip's aspect ratio.
    const pxAspect = (FRAME_W * box!.canvasWidth) / 100 / ((FRAME_H * box!.canvasHeight) / 100);
    expect(pxAspect).toBeCloseTo(1080 / 1920, 3);
  });

  test("ultrawide clip on a horizontal project shrinks height, keeps full width", () => {
    const box = fitCanvasBox({ width: 3840, height: 1080, rotation: 0 }, FRAME_W, FRAME_H);
    expect(box!.canvasWidth).toBe(100);
    expect(box!.canvasHeight).toBeCloseTo(50, 1);
  });

  test("matching aspect stays full frame", () => {
    const box = fitCanvasBox({ width: 3840, height: 2160, rotation: 0 }, FRAME_W, FRAME_H);
    expect(box).toEqual({ canvasX: 50, canvasY: 50, canvasWidth: 100, canvasHeight: 100 });
  });

  test("a rotated landscape clip fits like a vertical clip", () => {
    const box = fitCanvasBox({ width: 1920, height: 1080, rotation: 90 }, FRAME_W, FRAME_H);
    expect(box!.canvasHeight).toBe(100);
    expect(box!.canvasWidth).toBeCloseTo(31.64, 1);
  });

  test("returns null without source dimensions", () => {
    expect(fitCanvasBox({ width: null, height: null, rotation: 0 }, FRAME_W, FRAME_H)).toBeNull();
  });
});

describe("coverCanvasBox (fill)", () => {
  test("vertical phone clip on a horizontal project overflows height", () => {
    const box = coverCanvasBox({ width: 1080, height: 1920, rotation: 0 }, FRAME_W, FRAME_H);
    expect(box!.canvasWidth).toBe(100);
    expect(box!.canvasHeight).toBeCloseTo(316.05, 1);
  });

  test("matches the legacy crop-to-fill math for a wide source in a portrait frame", () => {
    const box = coverCanvasBox({ width: 1920, height: 1080, rotation: 0 }, 1080, 1920);
    // videoAspect / frameAspect * 100 = (16/9) / (9/16) * 100
    expect(box!.canvasWidth).toBeCloseTo(316.05, 1);
    expect(box!.canvasHeight).toBe(100);
  });
});

describe("matchesCanvasBox", () => {
  test("treats null clip fields as defaults", () => {
    const target = { canvasX: 50, canvasY: 50, canvasWidth: 100, canvasHeight: 100 };
    expect(
      matchesCanvasBox(
        { canvasX: null, canvasY: null, canvasWidth: null, canvasHeight: null },
        target
      )
    ).toBe(true);
  });

  test("detects a match within tolerance and rejects a mismatch", () => {
    const target = { canvasX: 50, canvasY: 50, canvasWidth: 31.64, canvasHeight: 100 };
    expect(
      matchesCanvasBox(
        { canvasX: 50, canvasY: 50, canvasWidth: 31.66, canvasHeight: 100 },
        target
      )
    ).toBe(true);
    expect(
      matchesCanvasBox({ canvasX: 50, canvasY: 50, canvasWidth: 100, canvasHeight: 100 }, target)
    ).toBe(false);
  });

  test("never matches a null target", () => {
    expect(
      matchesCanvasBox({ canvasX: 50, canvasY: 50, canvasWidth: 100, canvasHeight: 100 }, null)
    ).toBe(false);
  });
});

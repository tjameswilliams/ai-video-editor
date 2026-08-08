import { describe, test, expect } from "bun:test";
import { placeMenu } from "../useMenuPosition";

// Viewport used by most cases.
const VW = 1000;
const VH = 800;

describe("placeMenu", () => {
  test("opens at the cursor when there is room", () => {
    expect(placeMenu(100, 100, 200, 300, VW, VH)).toEqual({ left: 100, top: 100, maxHeight: null });
  });

  test("flips left when the menu would overflow the right edge", () => {
    // 950 + 200 > 1000 → open leftwards from the cursor.
    expect(placeMenu(950, 100, 200, 300, VW, VH)).toEqual({ left: 750, top: 100, maxHeight: null });
  });

  test("flips above the cursor for a track near the bottom of the window", () => {
    // The reported bug: a tall track menu opened at the last track ran off the
    // bottom and most items were unreachable.
    expect(placeMenu(300, 760, 200, 400, VW, VH)).toEqual({ left: 300, top: 360, maxHeight: null });
  });

  test("clamps and scrolls when the menu fits neither above nor below", () => {
    const p = placeMenu(300, 400, 200, 900, VW, VH);
    expect(p.top).toBe(400);
    expect(p.maxHeight).toBe(392); // 800 - 8 - 400
  });

  test("prefers the roomier side when scrolling is unavoidable", () => {
    const p = placeMenu(300, 700, 200, 900, VW, VH);
    expect(p.top).toBe(8);
    expect(p.maxHeight).toBe(692); // 700 - 8
  });

  test("never positions the menu off the left/top edge", () => {
    const p = placeMenu(4, 2, 300, 100, VW, VH);
    expect(p.left).toBe(8);
    expect(p.top).toBe(8);
  });

  test("keeps a menu wider than the viewport pinned to the left margin", () => {
    const p = placeMenu(500, 100, 1200, 100, VW, VH);
    expect(p.left).toBe(8);
  });
});

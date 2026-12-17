import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

/** Gap kept between a menu and the window edge. */
const MARGIN = 8;

export interface MenuPlacement {
  left: number;
  top: number;
  /** Set when the menu can't fit in either direction and must scroll. */
  maxHeight: number | null;
}

/**
 * Geometry for a menu of `width` × `height` opened at (x, y) inside a viewport,
 * flipping and clamping so it always lands fully on screen. Pure so it can be
 * exercised without a DOM.
 */
export function placeMenu(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): MenuPlacement {
  let left = x;
  if (left + width > viewportWidth - MARGIN) left = x - width; // flip to the left of the cursor
  left = Math.max(MARGIN, Math.min(left, viewportWidth - MARGIN - width));

  let top = y;
  let maxHeight: number | null = null;
  const spaceBelow = viewportHeight - MARGIN - y;
  const spaceAbove = y - MARGIN;
  if (height <= spaceBelow) {
    top = y;
  } else if (height <= spaceAbove) {
    top = y - height; // flip above the cursor
  } else if (spaceAbove > spaceBelow) {
    top = MARGIN;
    maxHeight = spaceAbove;
  } else {
    top = y;
    maxHeight = spaceBelow;
  }
  top = Math.max(MARGIN, Math.min(top, viewportHeight - MARGIN - Math.min(height, maxHeight ?? height)));

  return { left, top, maxHeight };
}

/**
 * Position a `fixed` popup at (x, y) while keeping it fully on screen.
 *
 * Menus opened near the bottom/right of the window used to be clipped by the
 * viewport, leaving most of their items unreachable (a track context menu on
 * the last track was the worst offender). This measures the rendered menu and:
 *  - flips it to the left of the cursor when it would overflow the right edge,
 *  - flips it above the cursor when it would overflow the bottom edge,
 *  - falls back to clamping + an internal scroll when it fits in neither.
 *
 * The menu is hidden for the first paint (it renders at the raw cursor point to
 * be measured) so the user never sees it jump.
 *
 * Re-measures on window resize and whenever the menu's own content changes size
 * (e.g. a submenu expanding), via ResizeObserver.
 */
export function useMenuPosition<T extends HTMLElement = HTMLDivElement>(x: number, y: number) {
  const ref = useRef<T>(null);
  const [style, setStyle] = useState<CSSProperties>({ left: x, top: y, visibility: "hidden" });
  // Last applied geometry, so an observer callback triggered by our own style
  // update doesn't loop.
  const lastRef = useRef<{ left: number; top: number; maxHeight: number | null } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const place = () => {
      // scrollHeight is the natural height even when a previous pass capped the
      // element with maxHeight, so the decision below stays stable.
      const { left, top, maxHeight } = placeMenu(
        x,
        y,
        el.offsetWidth,
        Math.max(el.offsetHeight, el.scrollHeight),
        window.innerWidth,
        window.innerHeight,
      );

      const last = lastRef.current;
      if (last && last.left === left && last.top === top && last.maxHeight === maxHeight) return;
      lastRef.current = { left, top, maxHeight };
      setStyle({
        left,
        top,
        ...(maxHeight != null ? { maxHeight, overflowY: "auto" as const } : {}),
      });
    };

    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [x, y]);

  return { ref, style };
}

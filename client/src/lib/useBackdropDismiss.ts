import { useRef } from "react";

/**
 * Props for a modal's backdrop that make "click outside to close" safe.
 *
 * A plain `onClick` on the backdrop closes the dialog whenever the mouse is
 * RELEASED outside it — so dragging to select text in a field and overshooting
 * the edge threw the whole edit away. The browser fires `click` on the common
 * ancestor of the press and release targets, which for that gesture is the
 * backdrop itself, so checking the click target isn't enough: we have to know
 * where the press started.
 *
 * `blocked` additionally refuses the dismissal outright — pass the dialog's
 * "has unsaved changes" (or "busy") flag so discarding work has to go through
 * an explicit Cancel.
 *
 * Spread the result onto the backdrop element; the dialog itself should still
 * stop click propagation.
 */
export function useBackdropDismiss(onDismiss: () => void, blocked = false) {
  const pressedOnBackdrop = useRef(false);
  return {
    onMouseDown: (e: React.MouseEvent) => {
      pressedOnBackdrop.current = e.target === e.currentTarget;
    },
    onClick: (e: React.MouseEvent) => {
      if (e.target !== e.currentTarget) return;
      if (!pressedOnBackdrop.current || blocked) return;
      onDismiss();
    },
  };
}

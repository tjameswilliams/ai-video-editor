/**
 * Defaults that derive zoom-region params from a hotspot's `kind`.
 *
 * Stored as actual values on the hotspot row at insert time so the user
 * can edit any field independently. We re-apply these only when the user
 * explicitly changes the kind without overriding params (clean kind-switch UX).
 *
 * Numbers reflect the best-practice timing codified in zoomShaping.ts —
 * see plan: "Best practices for zoom cuts in screen recordings".
 */

export type HotspotKind = "click" | "typing" | "scroll" | "look";

export interface HotspotDefaults {
  scale: number;
  preRoll: number;
  holdAfter: number;
  transitionIn: number;
  transitionOut: number;
  easing: "linear" | "easeIn" | "easeOut" | "easeInOut";
}

const TRANSITION_IN = 0.3;
const TRANSITION_OUT = 0.55;
const EASING = "easeInOut" as const;

// Generous defaults — better to err on holding too long than too short.
// Users tweak per-hotspot via the SelectedHotspotEditor.
const TABLE: Record<HotspotKind, HotspotDefaults> = {
  click: {
    scale: 2.3,
    preRoll: 0.5,
    holdAfter: 3.0,    // bumped from 1.5 — covers click → modal/animation → linger
    transitionIn: TRANSITION_IN,
    transitionOut: TRANSITION_OUT,
    easing: EASING,
  },
  typing: {
    scale: 1.8,
    preRoll: 0.5,
    holdAfter: 4.0,    // bumped from 2.0 — typing sessions are longer than they feel
    transitionIn: TRANSITION_IN,
    transitionOut: TRANSITION_OUT,
    easing: EASING,
  },
  scroll: {
    scale: 1.4,
    preRoll: 0.4,
    holdAfter: 2.5,    // bumped from 1.5
    transitionIn: TRANSITION_IN,
    transitionOut: TRANSITION_OUT,
    easing: EASING,
  },
  look: {
    scale: 1.5,
    preRoll: 0.3,
    holdAfter: 3.0,    // bumped from 2.0 — "look here" needs time to register
    transitionIn: TRANSITION_IN,
    transitionOut: TRANSITION_OUT,
    easing: EASING,
  },
};

export function defaultsForKind(kind: HotspotKind): HotspotDefaults {
  return TABLE[kind] ?? TABLE.click;
}

export function isHotspotKind(s: unknown): s is HotspotKind {
  return s === "click" || s === "typing" || s === "scroll" || s === "look";
}

/**
 * Maps a component id (e.g. "text.basic") to its React component.
 * Consumed by Composition.tsx on both preview and export sides.
 *
 * Built-ins live in builtinRegistry.ts so the server can build a scoped
 * Remotion bundle that imports just those + a chosen subset of customs,
 * skipping the static-imports-everything graph that customRegistry.generated
 * pulls in.
 */

import type { ComponentType } from "react";
import { BUILTIN_REGISTRY } from "./builtinRegistry";
import { CUSTOM_REGISTRY } from "./customRegistry.generated";

// Re-export so existing callers that import from registry.ts keep working.
export { BUILTIN_REGISTRY };

// When the server authors a new custom.<hash> component it rewrites
// customRegistry.generated.ts. Vite propagates the update but can't re-
// evaluate the spread below, so freshly-added components stay invisible
// to getComponent() until a full reload. Invalidate this module on any
// update to force Vite to reload every consumer — including the editor
// preview, so a newly-created custom overlay plays immediately.
if (import.meta.hot) {
  import.meta.hot.accept("./customRegistry.generated", () => {
    import.meta.hot?.invalidate();
  });
}

/**
 * Final registry the Remotion Composition resolves against. Built-in
 * templates first, then any LLM-authored `custom.<hash>` components written
 * by the code-gen pipeline — the latter are auto-generated at runtime, so
 * this file's import of them is opaque to TS until a rebuild.
 */
export const REGISTRY: Record<string, ComponentType<any>> = {
  ...BUILTIN_REGISTRY,
  ...CUSTOM_REGISTRY,
};

export function getComponent(id: string): ComponentType<any> | undefined {
  return REGISTRY[id];
}

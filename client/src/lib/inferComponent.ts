import type { Overlay } from "../types";

/**
 * Client-side fallback for determining a component id when a legacy overlay
 * row has not yet been backfilled by the server migration
 * (server/lib/overlayMigration.ts). Mirrors that logic exactly.
 */
export function inferComponentId(overlay: Overlay): string {
  if (overlay.component) return overlay.component;
  const props =
    typeof overlay.properties === "string"
      ? safeJson(overlay.properties)
      : overlay.properties ?? {};
  if (overlay.type === "text") return "text.basic";
  if (overlay.type === "image") return "image.basic";
  if (overlay.type === "shape") {
    return (props as Record<string, unknown>).shape === "circle"
      ? "shape.circle"
      : "shape.rect";
  }
  return "text.basic";
}

function safeJson(s: string): Record<string, unknown> {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return {};
  }
}

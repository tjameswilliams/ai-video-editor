import React from "react";
import { AbsoluteFill } from "remotion";
import { getComponent } from "infographics/registry";
import { useDynamicComponent } from "../../lib/dynamicComponent";

/**
 * Client-side wrapper around the registry dispatch for `custom.<hash>`
 * components. Falls back to dynamic-import (server compiles TSX → ESM via
 * /custom-components/:hash/module.js) when:
 *
 *   - The bundled registry doesn't have the component (newly authored
 *     after the last `vite build`), OR
 *   - The caller passes `__forceDynamic` (the in-editor canvas — the
 *     bundled version is stale-by-design after every patch).
 *
 * Lives client-only because @remotion/renderer on the server uses scoped
 * per-render bundling and doesn't need this fallback path. Server-side
 * exports continue to use the plain `InfographicFrame` from
 * infographics/Composition.tsx.
 *
 * Reads `__cacheBust` and `__forceDynamic` from inputProps. They start with
 * `__` so they don't collide with a component's real schema props.
 */
export const ClientInfographicFrame: React.FC<Record<string, unknown>> = (raw) => {
  const componentId = (raw.component as string) ?? "";
  const props = (raw.props as Record<string, unknown>) ?? {};
  const cacheBust = (raw.__cacheBust as number) ?? 0;
  const forceDynamic = (raw.__forceDynamic as boolean) ?? false;

  const isCustom = componentId.startsWith("custom.");
  const hash = isCustom ? componentId.slice("custom.".length) : null;
  const bundledComp = getComponent(componentId);

  const wantDynamic = isCustom && hash !== null && (forceDynamic || !bundledComp);
  const dyn = useDynamicComponent(wantDynamic ? hash : null, cacheBust);

  // Resolution priority:
  //   forceDynamic + custom → dynamic only (bundled is stale, ignore it)
  //   bundled present → use bundled (instant, no fetch)
  //   custom + no bundle → use dynamic
  //   builtin missing → null (renders error frame)
  const Comp =
    forceDynamic && isCustom
      ? dyn.Comp
      : bundledComp ?? (isCustom ? dyn.Comp : null);

  if (!Comp) {
    if (isCustom && hash) {
      // Loading or compile-failed: show the smoke poster as a graceful
      // fallback. The poster is regenerated on every save so it's at least
      // the most recent successfully-rendered frame.
      const cacheParam = cacheBust ? `?v=${cacheBust}` : "";
      return (
        <AbsoluteFill style={{ background: "#000" }}>
          <img
            src={`/api/custom-components/${hash}/preview${cacheParam}`}
            alt={dyn.error ? `compile failed: ${dyn.error}` : "loading…"}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "contain",
              opacity: dyn.loading ? 0.6 : 1,
            }}
          />
        </AbsoluteFill>
      );
    }
    return (
      <AbsoluteFill
        style={{
          background: "rgba(255,0,0,0.25)",
          color: "#fff",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontFamily: "monospace",
          fontSize: 20,
        }}
      >
        Unknown infographic component: {componentId}
      </AbsoluteFill>
    );
  }

  return <Comp {...props} />;
};

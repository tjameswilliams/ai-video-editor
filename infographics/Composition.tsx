import React from "react";
import { AbsoluteFill, Composition, registerRoot } from "remotion";
import { getComponent } from "./registry";
import { ensureApiOriginBase } from "./apiOriginBase";

/**
 * Props passed to each render. `component` selects which React component
 * from the registry to mount; `props` is the component's validated schema.
 * `baseUrl` lets components resolve asset URLs differently in preview
 * (http://…) vs export (file://…).
 */
export interface InfographicInputProps {
  component: string;
  props: Record<string, unknown>;
  baseUrl?: string;
}

/**
 * InfographicFrame is the component Remotion mounts per render.
 * Dispatch happens here so the registry is the single source of truth
 * for both preview (@remotion/player) and export (@remotion/renderer).
 *
 * Typed as Record<string, unknown> so Remotion's Composition accepts it;
 * the real shape is narrowed at runtime via the registry.
 */
export const InfographicFrame: React.FC<Record<string, unknown>> = (raw) => {
  ensureApiOriginBase(raw.apiOrigin as string | undefined);
  const component = (raw.component as string) ?? "";
  const props = (raw.props as Record<string, unknown>) ?? {};
  const Comp = getComponent(component);
  if (!Comp) {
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
        Unknown infographic component: {component}
      </AbsoluteFill>
    );
  }
  return <Comp {...props} />;
};

/**
 * RemotionRoot — registered entry point used by @remotion/bundler.
 * The `id` is referenced in renderMedia() calls on the server.
 */
export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="Infographic"
        component={InfographicFrame}
        durationInFrames={60}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={{
          component: "text.basic",
          props: { text: "" },
        }}
      />
    </>
  );
};

export default RemotionRoot;

registerRoot(RemotionRoot);

import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { AnnotationHighlightProps } from "../../schemas";

/**
 * annotation.highlight — semi-transparent "marker highlight" that wipes in
 * from left to right over the bounding box. Great for calling attention to
 * a region of UI without obscuring it.
 */
export const AnnotationHighlight: React.FC<AnnotationHighlightProps> = ({
  color,
  opacity,
  borderRadius,
  padding,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const wipeDur = fps * 0.4;
  const t = interpolate(frame, [0, wipeDur], [0, 1], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill style={{ padding, boxSizing: "border-box" }}>
      <div
        style={{
          width: `${t * 100}%`,
          height: "100%",
          background: color,
          opacity,
          borderRadius,
          mixBlendMode: "normal",
        }}
      />
    </AbsoluteFill>
  );
};

export default AnnotationHighlight;

import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { CalloutCircleProps } from "../../schemas";

/**
 * callout.circle — animated circle drawn around a target region.
 * The stroke draws in via strokeDasharray offset, then gently pulses to
 * keep attention. Intended to be positioned (x,y,width,height) so the
 * bounding box tightly frames the item (returned by suggest_annotation_position).
 */
export const CalloutCircle: React.FC<CalloutCircleProps> = ({
  strokeColor,
  strokeWidth,
  fillColor,
  drawDuration,
  pulse,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const drawFrames = Math.max(1, Math.round(drawDuration * fps));

  const drawT = interpolate(frame, [0, drawFrames], [0, 1], {
    extrapolateRight: "clamp",
  });
  const pulseT = pulse
    ? 1 + 0.03 * Math.sin(((frame - drawFrames) / fps) * Math.PI * 2 * 1.1)
    : 1;

  // Use SVG circle. Its circumference is ~2πr, so strokeDasharray = C and
  // strokeDashoffset = C*(1-t) gives a draw-in effect.
  const VIEW = 200;
  const R = VIEW / 2 - strokeWidth;
  const C = 2 * Math.PI * R;

  return (
    <AbsoluteFill>
      <svg
        viewBox={`0 0 ${VIEW} ${VIEW}`}
        preserveAspectRatio="none"
        width="100%"
        height="100%"
        style={{ transform: `scale(${pulseT})`, transformOrigin: "center" }}
      >
        <ellipse
          cx={VIEW / 2}
          cy={VIEW / 2}
          rx={R}
          ry={R}
          fill={fillColor === "transparent" ? "none" : fillColor}
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeDasharray={C}
          strokeDashoffset={C * (1 - drawT)}
          strokeLinecap="round"
          transform={`rotate(-90 ${VIEW / 2} ${VIEW / 2})`}
        />
      </svg>
    </AbsoluteFill>
  );
};

export default CalloutCircle;

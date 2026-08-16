import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { CalloutPointerProps } from "../../schemas";

/**
 * callout.pointer - a pulsing dot with a text label just below. Lightweight
 * annotation when a full circle/arrow is too heavy.
 */
export const CalloutPointer: React.FC<CalloutPointerProps> = ({
  color,
  label,
  labelColor,
  labelSize,
  dotRadius,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const entry = spring({ frame, fps, config: { damping: 14, stiffness: 180 } });
  const pulse = 1 + 0.25 * Math.sin((frame / fps) * Math.PI * 2 * 1.4);
  const labelOpacity = interpolate(frame, [0, fps * 0.25, fps * 0.5], [0, 0, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: dotRadius,
      }}
    >
      <div
        style={{
          width: dotRadius * 2,
          height: dotRadius * 2,
          borderRadius: "50%",
          background: color,
          boxShadow: `0 0 ${dotRadius * pulse * 1.5}px ${color}`,
          transform: `scale(${entry * pulse})`,
        }}
      />
      {label && (
        <div
          style={{
            color: labelColor,
            fontSize: labelSize,
            fontFamily: "sans-serif",
            fontWeight: "bold",
            opacity: labelOpacity,
            textShadow: "0 1px 3px rgba(0,0,0,0.6)",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </div>
      )}
    </AbsoluteFill>
  );
};

export default CalloutPointer;

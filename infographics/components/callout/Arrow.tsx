import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { CalloutArrowProps } from "../../schemas";

const DIR_DELTAS: Record<string, { dx: number; dy: number }> = {
  up:        { dx:  0, dy: -1 },
  down:      { dx:  0, dy:  1 },
  left:      { dx: -1, dy:  0 },
  right:     { dx:  1, dy:  0 },
  upLeft:    { dx: -0.7, dy: -0.7 },
  upRight:   { dx:  0.7, dy: -0.7 },
  downLeft:  { dx: -0.7, dy:  0.7 },
  downRight: { dx:  0.7, dy:  0.7 },
};

/**
 * callout.arrow — animated arrow that draws from the opposite edge toward
 * the target, with an optional label at the origin end.
 */
export const CalloutArrow: React.FC<CalloutArrowProps> = ({
  color,
  thickness,
  direction,
  label,
  labelColor,
  labelSize,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const dir = DIR_DELTAS[direction] ?? DIR_DELTAS.down;

  const drawT = spring({ frame, fps, config: { damping: 18, stiffness: 120, mass: 1 } });

  // Arrow renders within a normalized viewBox so it scales with overlay size.
  // Origin is opposite to direction vector, tip is along direction vector.
  const VIEW = 200;
  const CENTER = VIEW / 2;
  const LEN = VIEW * 0.45;
  const tipX = CENTER + dir.dx * LEN;
  const tipY = CENTER + dir.dy * LEN;
  const tailX = CENTER - dir.dx * LEN;
  const tailY = CENTER - dir.dy * LEN;

  // Interpolate the current tip so the shaft "grows" from tail to tip.
  const curTipX = tailX + (tipX - tailX) * drawT;
  const curTipY = tailY + (tipY - tailY) * drawT;

  // Arrowhead: two short lines perpendicular to the shaft at the tip.
  const perpX = -dir.dy;
  const perpY = dir.dx;
  const headLen = VIEW * 0.1;

  const labelOffset = 18;
  const labelOpacity = interpolate(frame, [0, fps * 0.25, fps * 0.5], [0, 0, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill>
      <svg viewBox={`0 0 ${VIEW} ${VIEW}`} preserveAspectRatio="none" width="100%" height="100%">
        <line
          x1={tailX} y1={tailY} x2={curTipX} y2={curTipY}
          stroke={color} strokeWidth={thickness} strokeLinecap="round"
        />
        {drawT > 0.9 && (
          <>
            <line
              x1={tipX} y1={tipY}
              x2={tipX - dir.dx * headLen + perpX * headLen * 0.6}
              y2={tipY - dir.dy * headLen + perpY * headLen * 0.6}
              stroke={color} strokeWidth={thickness} strokeLinecap="round"
            />
            <line
              x1={tipX} y1={tipY}
              x2={tipX - dir.dx * headLen - perpX * headLen * 0.6}
              y2={tipY - dir.dy * headLen - perpY * headLen * 0.6}
              stroke={color} strokeWidth={thickness} strokeLinecap="round"
            />
          </>
        )}
        {label && (
          <text
            x={tailX - dir.dx * labelOffset}
            y={tailY - dir.dy * labelOffset}
            fill={labelColor}
            fontSize={labelSize}
            fontFamily="sans-serif"
            textAnchor="middle"
            dominantBaseline="middle"
            opacity={labelOpacity}
          >
            {label}
          </text>
        )}
      </svg>
    </AbsoluteFill>
  );
};

export default CalloutArrow;

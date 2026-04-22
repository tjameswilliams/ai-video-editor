import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { DataVizCounterProps } from "../../schemas";

/**
 * dataViz.counter — eased count-up from `from` to `to` over `duration`.
 * Optional label below. Prefix/suffix for units/currency.
 */
export const DataVizCounter: React.FC<DataVizCounterProps> = ({
  from,
  to,
  prefix,
  suffix,
  decimals,
  color,
  fontSize,
  fontWeight,
  duration,
  label,
  labelColor,
  labelSize,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const durFrames = Math.max(1, Math.round(duration * fps));

  // easeOutCubic for a confident count
  const t = interpolate(frame, [0, durFrames], [0, 1], { extrapolateRight: "clamp" });
  const eased = 1 - Math.pow(1 - t, 3);
  const value = from + (to - from) * eased;

  const formatted = value.toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

  const labelOpacity = interpolate(frame, [durFrames * 0.5, durFrames], [0, 1], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
      }}
    >
      <div
        style={{
          color,
          fontSize,
          fontFamily: "sans-serif",
          fontWeight,
          fontVariantNumeric: "tabular-nums",
          lineHeight: 1,
          letterSpacing: -2,
        }}
      >
        {prefix}{formatted}{suffix}
      </div>
      {label && (
        <div
          style={{
            color: labelColor,
            fontSize: labelSize,
            fontFamily: "sans-serif",
            opacity: labelOpacity,
            textTransform: "uppercase",
            letterSpacing: 1,
          }}
        >
          {label}
        </div>
      )}
    </AbsoluteFill>
  );
};

export default DataVizCounter;

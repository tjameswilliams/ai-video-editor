import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { DataVizProgressBarProps } from "../../schemas";

/**
 * dataViz.progressBar — horizontal progress bar that fills to `percent`
 * over `duration`. Label above, optional percentage inside the filled
 * portion once it has enough room.
 */
export const DataVizProgressBar: React.FC<DataVizProgressBarProps> = ({
  percent,
  label,
  barColor,
  trackColor,
  labelColor,
  labelSize,
  height,
  borderRadius,
  duration,
  showPercent,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const durFrames = Math.max(1, Math.round(duration * fps));
  const t = interpolate(frame, [0, durFrames], [0, 1], { extrapolateRight: "clamp" });
  const eased = 1 - Math.pow(1 - t, 3);
  const currentPct = percent * eased;

  return (
    <AbsoluteFill
      style={{
        padding: 24,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        gap: 12,
      }}
    >
      {label && (
        <div
          style={{
            color: labelColor,
            fontSize: labelSize,
            fontFamily: "sans-serif",
            fontWeight: 600,
          }}
        >
          {label}
        </div>
      )}
      <div
        style={{
          width: "100%",
          height,
          background: trackColor,
          borderRadius,
          overflow: "hidden",
          position: "relative",
        }}
      >
        <div
          style={{
            width: `${currentPct}%`,
            height: "100%",
            background: barColor,
            borderRadius,
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            padding: currentPct > 10 ? "0 12px" : 0,
          }}
        >
          {showPercent && currentPct > 12 && (
            <span
              style={{
                color: "#000000",
                fontSize: Math.max(12, height * 0.55),
                fontFamily: "sans-serif",
                fontWeight: 700,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {Math.round(currentPct)}%
            </span>
          )}
        </div>
      </div>
    </AbsoluteFill>
  );
};

export default DataVizProgressBar;

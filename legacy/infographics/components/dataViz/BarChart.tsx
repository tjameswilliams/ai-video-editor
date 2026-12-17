import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { DataVizBarChartProps } from "../../schemas";

/**
 * dataViz.barChart - horizontal bars grow with staggered spring animation.
 * Values appear after the bars finish animating. Title at top if present.
 */
export const DataVizBarChart: React.FC<DataVizBarChartProps> = ({
  title,
  data,
  barColor,
  labelColor,
  valueColor,
  titleColor,
  backgroundColor,
  titleSize,
  labelSize,
  valueSize,
  showValues,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const maxValue = Math.max(1, ...data.map((d) => d.value));

  const titleOpacity = interpolate(frame, [0, fps * 0.3], [0, 1], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        background: backgroundColor,
        padding: 24,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      {title && (
        <div
          style={{
            color: titleColor,
            fontSize: titleSize,
            fontFamily: "sans-serif",
            fontWeight: "bold",
            opacity: titleOpacity,
          }}
        >
          {title}
        </div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 10, flex: 1, justifyContent: "center" }}>
        {data.map((d, i) => {
          const delayFrames = i * Math.round(fps * 0.12);
          const t = spring({
            frame: Math.max(0, frame - delayFrames),
            fps,
            config: { damping: 20, stiffness: 120 },
          });
          const barW = (d.value / maxValue) * 100 * t;
          const valueOpacity = interpolate(frame - delayFrames, [fps * 0.5, fps * 0.75], [0, 1], {
            extrapolateRight: "clamp",
            extrapolateLeft: "clamp",
          });
          return (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 12 }}>
              <div
                style={{
                  color: labelColor,
                  fontSize: labelSize,
                  fontFamily: "sans-serif",
                  width: 120,
                  textAlign: "right",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {d.label}
              </div>
              <div style={{ flex: 1, position: "relative", height: labelSize + 8 }}>
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    width: `${barW}%`,
                    background: d.color || barColor,
                    borderRadius: 4,
                    transition: "none",
                  }}
                />
              </div>
              {showValues && (
                <div
                  style={{
                    color: valueColor,
                    fontSize: valueSize,
                    fontFamily: "sans-serif",
                    fontWeight: "bold",
                    width: 80,
                    opacity: valueOpacity,
                  }}
                >
                  {d.value}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

export default DataVizBarChart;

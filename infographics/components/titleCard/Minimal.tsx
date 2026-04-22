import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { TitleCardMinimalProps } from "../../schemas";

/**
 * titleCard.minimal — thin horizontal lines draw in from each side, meeting
 * in the middle where the title fades + rises into place.
 */
export const TitleCardMinimal: React.FC<TitleCardMinimalProps> = ({
  title,
  lineColor,
  titleColor,
  backgroundColor,
  titleSize,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const lineT = interpolate(frame, [0, fps * 0.5], [0, 1], { extrapolateRight: "clamp" });
  const titleT = interpolate(frame, [fps * 0.35, fps * 0.75], [0, 1], { extrapolateRight: "clamp" });
  const titleY = interpolate(frame, [fps * 0.35, fps * 0.75], [14, 0], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        background: backgroundColor === "transparent" ? undefined : backgroundColor,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          width: "100%",
          gap: 20,
        }}
      >
        <div
          style={{
            height: 2,
            background: lineColor,
            flex: 1,
            transformOrigin: "right center",
            transform: `scaleX(${lineT})`,
          }}
        />
        <div
          style={{
            color: titleColor,
            fontSize: titleSize,
            fontFamily: "serif",
            fontWeight: 300,
            letterSpacing: 4,
            textTransform: "uppercase",
            opacity: titleT,
            transform: `translateY(${titleY}px)`,
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </div>
        <div
          style={{
            height: 2,
            background: lineColor,
            flex: 1,
            transformOrigin: "left center",
            transform: `scaleX(${lineT})`,
          }}
        />
      </div>
    </AbsoluteFill>
  );
};

export default TitleCardMinimal;

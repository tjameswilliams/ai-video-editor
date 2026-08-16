import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { LowerThirdModernProps } from "../../schemas";

/**
 * lowerThird.modern - minimal: a thick horizontal bar scales in from the
 * left, title + subtitle fade in above it. No solid background behind the
 * text - lets the video show through.
 */
export const LowerThirdModern: React.FC<LowerThirdModernProps> = ({
  title,
  subtitle,
  barColor,
  titleColor,
  subtitleColor,
  titleSize,
  subtitleSize,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const barScale = spring({ frame, fps, config: { damping: 18, stiffness: 130 } });
  const titleOpacity = interpolate(frame, [fps * 0.1, fps * 0.45], [0, 1], { extrapolateRight: "clamp" });
  const subOpacity = interpolate(frame, [fps * 0.35, fps * 0.7], [0, 1], { extrapolateRight: "clamp" });
  const titleY = interpolate(frame, [fps * 0.1, fps * 0.45], [12, 0], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        padding: 24,
      }}
    >
      <div
        style={{
          color: titleColor,
          fontSize: titleSize,
          fontFamily: "sans-serif",
          fontWeight: 800,
          opacity: titleOpacity,
          transform: `translateY(${titleY}px)`,
          textShadow: "0 2px 8px rgba(0,0,0,0.8)",
          lineHeight: 1,
          letterSpacing: -0.5,
        }}
      >
        {title}
      </div>
      <div
        style={{
          height: 6,
          background: barColor,
          transformOrigin: "left center",
          transform: `scaleX(${barScale})`,
          margin: "12px 0",
          width: "30%",
        }}
      />
      {subtitle && (
        <div
          style={{
            color: subtitleColor,
            fontSize: subtitleSize,
            fontFamily: "sans-serif",
            opacity: subOpacity,
            textShadow: "0 1px 4px rgba(0,0,0,0.8)",
            lineHeight: 1.2,
          }}
        >
          {subtitle}
        </div>
      )}
    </AbsoluteFill>
  );
};

export default LowerThirdModern;

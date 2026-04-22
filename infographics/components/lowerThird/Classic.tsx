import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { LowerThirdClassicProps } from "../../schemas";

/**
 * lowerThird.classic — solid bar with accent stripe, title + subtitle,
 * slide-in from the left on enter.
 */
export const LowerThirdClassic: React.FC<LowerThirdClassicProps> = ({
  title,
  subtitle,
  accentColor,
  titleColor,
  subtitleColor,
  backgroundColor,
  titleSize,
  subtitleSize,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const slide = spring({ frame, fps, config: { damping: 22, stiffness: 140 } });
  const subOpacity = interpolate(frame, [fps * 0.35, fps * 0.7], [0, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        transform: `translateX(${(slide - 1) * 100}%)`,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "stretch",
          width: "100%",
          background: backgroundColor,
          backdropFilter: "blur(6px)",
        }}
      >
        <div style={{ width: 12, background: accentColor }} />
        <div style={{ padding: "16px 24px", flex: 1 }}>
          <div
            style={{
              color: titleColor,
              fontSize: titleSize,
              fontFamily: "sans-serif",
              fontWeight: "bold",
              lineHeight: 1.05,
              letterSpacing: -0.5,
            }}
          >
            {title}
          </div>
          {subtitle && (
            <div
              style={{
                color: subtitleColor,
                fontSize: subtitleSize,
                fontFamily: "sans-serif",
                marginTop: 6,
                opacity: subOpacity,
                lineHeight: 1.2,
              }}
            >
              {subtitle}
            </div>
          )}
        </div>
      </div>
    </AbsoluteFill>
  );
};

export default LowerThirdClassic;

import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { TitleCardFullscreenProps } from "../../schemas";

/**
 * titleCard.fullscreen — full-bleed background with accent underline,
 * giant title scales + fades in, subtitle slides up below.
 */
export const TitleCardFullscreen: React.FC<TitleCardFullscreenProps> = ({
  title,
  subtitle,
  backgroundColor,
  titleColor,
  subtitleColor,
  titleSize,
  subtitleSize,
  accentColor,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const titleScale = spring({ frame, fps, config: { damping: 15, stiffness: 100 } });
  const titleOpacity = interpolate(frame, [0, fps * 0.4], [0, 1], { extrapolateRight: "clamp" });
  const barScale = interpolate(frame, [fps * 0.35, fps * 0.75], [0, 1], { extrapolateRight: "clamp" });
  const subOpacity = interpolate(frame, [fps * 0.55, fps * 0.85], [0, 1], { extrapolateRight: "clamp" });
  const subY = interpolate(frame, [fps * 0.55, fps * 0.85], [20, 0], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        background: backgroundColor,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: 48,
      }}
    >
      <div
        style={{
          color: titleColor,
          fontSize: titleSize,
          fontFamily: "sans-serif",
          fontWeight: 900,
          letterSpacing: -2,
          lineHeight: 1,
          textAlign: "center",
          transform: `scale(${titleScale})`,
          opacity: titleOpacity,
        }}
      >
        {title}
      </div>
      <div
        style={{
          height: 8,
          width: "30%",
          background: accentColor,
          margin: "24px 0",
          transformOrigin: "center",
          transform: `scaleX(${barScale})`,
        }}
      />
      {subtitle && (
        <div
          style={{
            color: subtitleColor,
            fontSize: subtitleSize,
            fontFamily: "sans-serif",
            textAlign: "center",
            opacity: subOpacity,
            transform: `translateY(${subY}px)`,
          }}
        >
          {subtitle}
        </div>
      )}
    </AbsoluteFill>
  );
};

export default TitleCardFullscreen;

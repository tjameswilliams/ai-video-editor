import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { ListTimelineProps } from "../../schemas";

/**
 * list.timeline - vertical timeline. Each step animates in with a dot
 * expanding on an accent-colored rail, then the label/caption fade up.
 */
export const ListTimeline: React.FC<ListTimelineProps> = ({
  steps,
  accentColor,
  textColor,
  captionColor,
  labelSize,
  captionSize,
  staggerDelay,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const staggerFrames = Math.max(1, Math.round(staggerDelay * fps));

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        padding: 24,
        boxSizing: "border-box",
      }}
    >
      <div style={{ position: "relative", width: 40, flexShrink: 0 }}>
        {/* Rail */}
        <div
          style={{
            position: "absolute",
            left: 18,
            top: 0,
            bottom: 0,
            width: 4,
            background: accentColor,
            opacity: 0.25,
          }}
        />
      </div>
      <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 20, marginLeft: -40 }}>
        {steps.map((s, i) => {
          const start = staggerFrames * i;
          const entry = spring({
            frame: Math.max(0, frame - start),
            fps,
            config: { damping: 18, stiffness: 160 },
          });
          const textOpacity = interpolate(frame - start, [fps * 0.15, fps * 0.45], [0, 1], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          const textY = interpolate(frame - start, [fps * 0.15, fps * 0.45], [8, 0], {
            extrapolateLeft: "clamp",
            extrapolateRight: "clamp",
          });
          return (
            <div key={i} style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
              <div
                style={{
                  width: 40,
                  height: labelSize,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: "50%",
                    background: accentColor,
                    transform: `scale(${entry})`,
                    boxShadow: `0 0 0 4px ${accentColor}33`,
                  }}
                />
              </div>
              <div style={{ opacity: textOpacity, transform: `translateY(${textY}px)`, flex: 1 }}>
                <div
                  style={{
                    color: textColor,
                    fontSize: labelSize,
                    fontFamily: "sans-serif",
                    fontWeight: 700,
                    lineHeight: 1.1,
                  }}
                >
                  {s.label}
                </div>
                {s.caption && (
                  <div
                    style={{
                      color: captionColor,
                      fontSize: captionSize,
                      fontFamily: "sans-serif",
                      marginTop: 4,
                      lineHeight: 1.3,
                    }}
                  >
                    {s.caption}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

export default ListTimeline;

import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { ListChecklistProps } from "../../schemas";

/**
 * list.checklist - bullets reveal one after another with a stagger. Each
 * item shows a check box that fills when done=true. Title at top if set.
 */
export const ListChecklist: React.FC<ListChecklistProps> = ({
  title,
  items,
  checkColor,
  textColor,
  titleColor,
  backgroundColor,
  titleSize,
  itemSize,
  staggerDelay,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const staggerFrames = Math.max(1, Math.round(staggerDelay * fps));

  const titleOpacity = interpolate(frame, [0, fps * 0.3], [0, 1], { extrapolateRight: "clamp" });
  const titleY = interpolate(frame, [0, fps * 0.3], [12, 0], { extrapolateRight: "clamp" });

  return (
    <AbsoluteFill
      style={{
        background: backgroundColor,
        padding: 32,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: 18,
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
            transform: `translateY(${titleY}px)`,
          }}
        >
          {title}
        </div>
      )}
      {items.map((item, i) => {
        const start = staggerFrames * (i + 1);
        const entry = spring({
          frame: Math.max(0, frame - start),
          fps,
          config: { damping: 18, stiffness: 160 },
        });
        const checkT = interpolate(frame - start, [fps * 0.2, fps * 0.45], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        });
        const boxSize = itemSize * 1.1;
        return (
          <div
            key={i}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 16,
              opacity: entry,
              transform: `translateX(${(1 - entry) * 20}px)`,
            }}
          >
            <div
              style={{
                width: boxSize,
                height: boxSize,
                borderRadius: 6,
                border: `3px solid ${checkColor}`,
                background: item.done ? checkColor : "transparent",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              {item.done && (
                <svg width={boxSize * 0.7} height={boxSize * 0.7} viewBox="0 0 24 24">
                  <polyline
                    points="5,12 10,17 19,7"
                    fill="none"
                    stroke="#000000"
                    strokeWidth={3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={30}
                    strokeDashoffset={30 * (1 - (item.done ? checkT : 0))}
                  />
                </svg>
              )}
            </div>
            <div
              style={{
                color: textColor,
                fontSize: itemSize,
                fontFamily: "sans-serif",
                textDecoration: item.done ? "line-through" : "none",
                opacity: item.done ? 0.7 : 1,
              }}
            >
              {item.text}
            </div>
          </div>
        );
      })}
    </AbsoluteFill>
  );
};

export default ListChecklist;

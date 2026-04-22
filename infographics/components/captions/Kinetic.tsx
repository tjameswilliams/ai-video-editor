import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { CaptionsKineticProps } from "../../schemas";

/**
 * captions.kinetic — word-timed caption reveal driven by an array of spans.
 * The builder tool (server/lib/tools/captionsOps.ts) maps transcription rows
 * to spans whose start/end are OVERLAY-relative seconds (0 = overlay start).
 *
 * Styles:
 *   - "tiktok"   — current word scales in with spring, others shown dim/static.
 *   - "karaoke"  — full line visible; current word bright, past/future dim.
 *   - "subtitle" — classic: the span's line fades in at its start.
 *
 * If a span carries a `words` array, per-word timing is used; otherwise the
 * component distributes its text evenly across the span's duration.
 */

interface DisplayWord {
  text: string;
  start: number;
  end: number;
}

function expandSpan(span: { start: number; end: number; text: string; words?: DisplayWord[] }): DisplayWord[] {
  if (span.words && span.words.length > 0) return span.words;
  const tokens = span.text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const dur = Math.max(0.001, span.end - span.start);
  const step = dur / tokens.length;
  return tokens.map((t, i) => ({
    text: t,
    start: span.start + i * step,
    end: span.start + (i + 1) * step,
  }));
}

export const CaptionsKinetic: React.FC<CaptionsKineticProps> = ({
  spans,
  style,
  fontSize,
  fontFamily,
  fontWeight,
  color,
  highlightColor,
  backgroundColor,
  textShadow,
  maxWordsPerLine,
  align,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;

  // Find the active span (first whose [start, end] contains t, else the one
  // closest to t within a small grace window).
  const active = spans.find((s) => t >= s.start && t <= s.end)
    ?? [...spans].reverse().find((s) => t >= s.end && t - s.end < 0.3);

  if (!active) {
    return <AbsoluteFill style={{ background: backgroundColor === "transparent" ? undefined : backgroundColor }} />;
  }

  const words = expandSpan(active);

  // Chunk into lines of at most maxWordsPerLine words.
  const lines: DisplayWord[][] = [];
  for (let i = 0; i < words.length; i += maxWordsPerLine) {
    lines.push(words.slice(i, i + maxWordsPerLine));
  }

  const justify = align === "left" ? "flex-start" : align === "right" ? "flex-end" : "center";

  return (
    <AbsoluteFill
      style={{
        background: backgroundColor === "transparent" ? undefined : backgroundColor,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: fontSize * 0.1,
          width: "100%",
        }}
      >
        {lines.map((line, li) => (
          <div
            key={li}
            style={{
              display: "flex",
              justifyContent: justify,
              gap: fontSize * 0.25,
              flexWrap: "wrap",
              width: "100%",
              textAlign: align,
            }}
          >
            {line.map((w, wi) => {
              const isActive = t >= w.start && t < w.end;
              const isPast = t >= w.end;

              let opacity = 1;
              let scale = 1;
              let wordColor = color;

              if (style === "tiktok") {
                if (isActive) {
                  // Spring pop-in keyed off the word's start frame.
                  const activeFrame = Math.max(0, Math.round((t - w.start) * fps));
                  scale = 0.7 + spring({ frame: activeFrame, fps, config: { damping: 10, stiffness: 220 } }) * 0.35;
                  wordColor = highlightColor;
                } else if (isPast) {
                  opacity = 0.55;
                } else {
                  opacity = 0.25;
                }
              } else if (style === "karaoke") {
                if (isActive) {
                  wordColor = highlightColor;
                } else if (!isPast) {
                  opacity = 0.55;
                }
              } else {
                // subtitle: whole line fades in with the span
                const lineOpacity = interpolate(
                  t,
                  [active.start, active.start + 0.15],
                  [0, 1],
                  { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
                );
                opacity = lineOpacity;
              }

              return (
                <span
                  key={wi}
                  style={{
                    color: wordColor,
                    fontSize,
                    fontFamily,
                    fontWeight,
                    opacity,
                    transform: `scale(${scale})`,
                    textShadow,
                    lineHeight: 1.15,
                    whiteSpace: "nowrap",
                    display: "inline-block",
                  }}
                >
                  {w.text}
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};

export default CaptionsKinetic;

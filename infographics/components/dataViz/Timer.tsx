import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { DataVizTimerProps } from "../../schemas";

/**
 * dataViz.timer - a real, frame-accurate on-screen clock.
 *
 * Counts DOWN from `startSeconds` to zero, or UP as a stopwatch (`mode`).
 * Unlike dataViz.counter (which just eases an arbitrary number over its own
 * `duration` prop), this tracks true elapsed time on the timeline:
 * `useCurrentFrame()/fps` is the number of seconds since the overlay started,
 * so the reading is exact to the frame.
 *
 * The clock advances for as long as the overlay is placed on the timeline.
 * To show a full 60→0 countdown, place the overlay ~60s long (endTime =
 * startTime + startSeconds); otherwise it simply shows whatever it reaches
 * before the overlay ends.
 */

function pad(n: number, width: number): string {
  const s = Math.floor(n).toString();
  return s.length >= width ? s : "0".repeat(width - s.length) + s;
}

/** Format a signed number of seconds into the chosen clock format. */
function formatTime(totalSeconds: number, format: string, decimals: number): string {
  const neg = totalSeconds < 0;
  const abs = Math.abs(totalSeconds);
  const whole = Math.floor(abs);
  const frac = abs - whole;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;

  let fracStr = "";
  if (decimals > 0) {
    // Truncate (not round) so a countdown never briefly shows a tick too high.
    const scaled = Math.floor(frac * Math.pow(10, decimals));
    fracStr = "." + pad(scaled, decimals);
  }

  let body: string;
  switch (format) {
    case "s":
      body = `${whole}${fracStr}`;
      break;
    case "m:ss":
      body = `${m + h * 60}:${pad(s, 2)}${fracStr}`;
      break;
    case "h:mm:ss":
      body = `${h}:${pad(m, 2)}:${pad(s, 2)}${fracStr}`;
      break;
    case "mm:ss":
    default:
      body = `${pad(m + h * 60, 2)}:${pad(s, 2)}${fracStr}`;
      break;
  }
  return (neg ? "-" : "") + body;
}

export const DataVizTimer: React.FC<DataVizTimerProps> = ({
  mode,
  startSeconds,
  format,
  decimals,
  freezeAtZero,
  prefix,
  suffix,
  color,
  fontSize,
  fontWeight,
  fontFamily,
  backgroundColor,
  padding,
  borderRadius,
  textAlign,
  shadow,
  label,
  labelColor,
  labelSize,
  warnThreshold,
  warnColor,
  pulseOnWarn,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const elapsed = frame / fps; // seconds since this overlay started

  // Raw seconds to display on the clock.
  let value = mode === "down" ? startSeconds - elapsed : startSeconds + elapsed;

  // Quantize whole-second display so it ticks naturally:
  //   countdown shows the ceiling (60 → … → 1 → 0);
  //   count-up   shows the floor   (0 → 1 → …).
  if (decimals === 0) {
    value = mode === "down" ? Math.ceil(value) : Math.floor(value);
  }

  // Countdown holds at 0 unless the user opts into overtime (negative) display.
  const allowNegative = mode === "down" && !freezeAtZero;
  const displayValue = allowNegative ? value : Math.max(0, value);

  // Warning state (only meaningful when counting down), keyed off true remaining.
  const remaining = mode === "down" ? Math.max(0, startSeconds - elapsed) : Infinity;
  const warned = warnThreshold > 0 && remaining <= warnThreshold;
  const activeColor = warned ? warnColor : color;

  // Gentle ~2 Hz opacity pulse while inside the warning window.
  const pulse =
    warned && pulseOnWarn
      ? interpolate(Math.sin(elapsed * Math.PI * 2 * 2), [-1, 1], [0.55, 1])
      : 1;

  const alignItems =
    textAlign === "left" ? "flex-start" : textAlign === "right" ? "flex-end" : "center";

  return (
    <AbsoluteFill
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems,
        justifyContent: "center",
        gap: 10,
        backgroundColor:
          backgroundColor && backgroundColor !== "transparent" ? backgroundColor : "transparent",
        padding,
        borderRadius,
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          color: activeColor,
          fontSize,
          fontFamily,
          fontWeight,
          fontVariantNumeric: "tabular-nums",
          fontFeatureSettings: '"tnum" 1',
          lineHeight: 1,
          textAlign,
          textShadow: shadow || undefined,
          opacity: pulse,
        }}
      >
        {prefix}
        {formatTime(displayValue, format, decimals)}
        {suffix}
      </div>
      {label && (
        <div
          style={{
            color: labelColor,
            fontSize: labelSize,
            fontFamily,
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

export default DataVizTimer;

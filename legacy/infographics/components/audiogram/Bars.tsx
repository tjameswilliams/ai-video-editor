import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import type { AudiogramBarsProps } from "../../schemas";

/**
 * audiogram.bars - reactive visualization driven by a pre-computed `samples`
 * array of 0..1 amplitude values uniformly distributed across the overlay's
 * duration. The builder tool fills this array from FFmpeg's waveform data
 * (server/lib/video.ts:generateWaveformData).
 *
 * At each frame the component picks a small window of samples centered on
 * the current time, buckets them into `barCount` bars (with a log-ish
 * distribution so low-frequency-of-samples visual feel isn't perfectly flat),
 * and renders.
 *
 * Style options:
 *   - "bars"     - classic mirrored columns
 *   - "wave"     - continuous smooth SVG wave
 *   - "circular" - radial bars around a center
 */

function sampleAt(samples: number[], relT: number, totalDuration: number): number {
  if (samples.length === 0 || totalDuration <= 0) return 0;
  const idx = Math.floor((relT / totalDuration) * samples.length);
  return samples[Math.max(0, Math.min(samples.length - 1, idx))] ?? 0;
}

/**
 * Build a bar-bucket array for the current moment. We draw from a short
 * window (~2 × barCount samples) around the playhead so each bar represents
 * a tiny slice of nearby audio, giving a dance-y effect similar to FFT
 * visualizers without actually doing an FFT.
 */
function buildBuckets(
  samples: number[],
  relT: number,
  totalDuration: number,
  barCount: number,
  reactiveness: number,
  minHeightPct: number,
): number[] {
  const buckets = new Array<number>(barCount).fill(0);
  if (samples.length === 0) return buckets;

  const cursor = (relT / Math.max(0.0001, totalDuration)) * samples.length;
  const window = Math.max(barCount * 2, 16);
  const half = window / 2;
  const minPct = minHeightPct / 100;

  for (let i = 0; i < barCount; i++) {
    const offset = (i / Math.max(1, barCount - 1) - 0.5) * window;
    const sampleIdx = Math.max(0, Math.min(samples.length - 1, Math.round(cursor + offset)));
    const s = samples[sampleIdx] ?? 0;
    // Exaggerate by reactiveness; clamp to [min, 1].
    const h = Math.min(1, Math.pow(s, 1 / Math.max(0.1, reactiveness)));
    buckets[i] = Math.max(minPct, h);
  }
  return buckets;
}

export const AudiogramBars: React.FC<AudiogramBarsProps> = ({
  samples,
  barCount,
  barColor,
  backgroundColor,
  mirrored,
  reactiveness,
  minHeightPct,
  roundedCaps,
  style,
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const relT = frame / fps;
  const totalDuration = durationInFrames / fps;
  const buckets = buildBuckets(samples, relT, totalDuration, barCount, reactiveness, minHeightPct);

  const bg = backgroundColor === "transparent" ? undefined : backgroundColor;

  if (style === "circular") {
    return (
      <AbsoluteFill style={{ background: bg }}>
        <Circular buckets={buckets} color={barColor} />
      </AbsoluteFill>
    );
  }
  if (style === "wave") {
    return (
      <AbsoluteFill style={{ background: bg }}>
        <Wave buckets={buckets} color={barColor} mirrored={mirrored} />
      </AbsoluteFill>
    );
  }

  return (
    <AbsoluteFill
      style={{
        background: bg,
        display: "flex",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        padding: "6%",
        gap: "1%",
        boxSizing: "border-box",
      }}
    >
      {buckets.map((h, i) => (
        <div
          key={i}
          style={{
            flex: 1,
            height: `${h * (mirrored ? 80 : 100)}%`,
            background: barColor,
            borderRadius: roundedCaps ? 9999 : 2,
            minHeight: 4,
          }}
        />
      ))}
    </AbsoluteFill>
  );
};

const Wave: React.FC<{ buckets: number[]; color: string; mirrored: boolean }> = ({ buckets, color, mirrored }) => {
  const W = 1000;
  const H = 400;
  const mid = H / 2;
  const step = buckets.length > 1 ? W / (buckets.length - 1) : W;
  const points = buckets.map((b, i) => `${i * step},${mid - b * (mirrored ? mid * 0.9 : H * 0.45)}`).join(" ");
  const bottom = mirrored
    ? buckets.map((b, i) => `${(buckets.length - 1 - i) * step},${mid + b * mid * 0.9}`).join(" ")
    : null;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height="100%">
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth={4}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {bottom && (
        <polyline
          points={bottom}
          fill="none"
          stroke={color}
          strokeWidth={4}
          strokeLinecap="round"
          strokeLinejoin="round"
          opacity={0.6}
        />
      )}
    </svg>
  );
};

const Circular: React.FC<{ buckets: number[]; color: string }> = ({ buckets, color }) => {
  const S = 400;
  const CX = S / 2;
  const CY = S / 2;
  const innerR = S * 0.22;
  const maxLen = S * 0.22;
  return (
    <svg viewBox={`0 0 ${S} ${S}`} preserveAspectRatio="xMidYMid meet" width="100%" height="100%">
      {buckets.map((b, i) => {
        const angle = (i / buckets.length) * Math.PI * 2 - Math.PI / 2;
        const len = innerR + b * maxLen;
        const x1 = CX + Math.cos(angle) * innerR;
        const y1 = CY + Math.sin(angle) * innerR;
        const x2 = CX + Math.cos(angle) * len;
        const y2 = CY + Math.sin(angle) * len;
        return (
          <line
            key={i}
            x1={x1} y1={y1} x2={x2} y2={y2}
            stroke={color}
            strokeWidth={S / buckets.length * 0.6}
            strokeLinecap="round"
          />
        );
      })}
    </svg>
  );
};

export default AudiogramBars;

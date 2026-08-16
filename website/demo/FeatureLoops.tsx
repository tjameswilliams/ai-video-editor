import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";

/**
 * Six small looping animations, one per feature card on the landing page's
 * "A full editor with an agent inside." grid. Each is 640x400 @30fps,
 * 240 frames (8s), on the card's own panel color so the video blends into
 * the card. Everything returns to its start state for a clean loop.
 */

const C = {
  panel: "#15151c",
  panel2: "#1a1a23",
  canvas: "#0d0d12",
  line: "#26262f",
  ink: "#ededf2",
  inkDim: "#a0a0ae",
  inkFaint: "#6d6d7b",
  accent: "#8b5cf6",
  blue: "#37b6ff",
  green: "#34d399",
  red: "#f43f5e",
  amber: "#fbbf24",
};
const FONT = "Arial, Helvetica, sans-serif";
const MONO = "Menlo, Consolas, monospace";
const DUR = 240;

const useLoopFade = () => {
  const frame = useCurrentFrame();
  return interpolate(frame, [0, 12, DUR - 24, DUR - 4], [0, 1, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
};

const Frame: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const fade = useLoopFade();
  return (
    <AbsoluteFill style={{ background: C.panel, fontFamily: FONT, overflow: "hidden" }}>
      <div style={{ position: "absolute", inset: 0, opacity: fade }}>{children}</div>
    </AbsoluteFill>
  );
};

const usePop = (at: number, damping = 13) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < at) return 0;
  return spring({ frame: frame - at, fps, config: { damping, mass: 0.6 } });
};

const Chip: React.FC<{ at: number; color?: string; children: React.ReactNode; style?: React.CSSProperties }> = ({ at, color = C.accent, children, style }) => {
  const s = usePop(at);
  if (s === 0) return null;
  return (
    <div
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 8,
        fontFamily: MONO,
        fontSize: 16,
        color,
        background: `${color}18`,
        border: `1px solid ${color}66`,
        padding: "6px 13px",
        borderRadius: 8,
        transform: `scale(${0.9 + 0.1 * s})`,
        opacity: Math.min(1, s * 1.4),
        ...style,
      }}
    >
      <span style={{ width: 7, height: 7, borderRadius: 7, background: C.green }} />
      {children}
    </div>
  );
};

const MiniTrack: React.FC<{ y: number; children: React.ReactNode }> = ({ y, children }) => (
  <div style={{ position: "absolute", left: 28, right: 28, top: y, height: 42, background: C.canvas, border: `1px solid ${C.line}`, borderRadius: 7 }}>{children}</div>
);

const MiniClip: React.FC<{ at: number; x: number; w: number; color: string; label?: string; shiftTo?: number; shiftAt?: number }> = ({ at, x, w, color, label, shiftTo, shiftAt }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const s = usePop(at);
  if (s === 0) return null;
  let left = x;
  if (shiftTo !== undefined && shiftAt !== undefined && frame >= shiftAt) {
    const sh = spring({ frame: frame - shiftAt, fps, config: { damping: 16 } });
    left = x + (shiftTo - x) * sh;
  }
  return (
    <div
      style={{
        position: "absolute",
        left: `${left}%`,
        width: `${w}%`,
        top: 4,
        bottom: 4,
        borderRadius: 5,
        background: `linear-gradient(180deg, ${color}cc, ${color}88)`,
        border: `1px solid ${color}`,
        transform: `scaleY(${0.5 + 0.5 * s})`,
        opacity: Math.min(1, s * 1.5),
        display: "flex",
        alignItems: "center",
        paddingLeft: 8,
        fontFamily: MONO,
        fontSize: 12,
        color: "#fff",
        overflow: "hidden",
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </div>
  );
};

const TypedBubble: React.FC<{ at: number; text: string; cps?: number }> = ({ at, text, cps = 1.3 }) => {
  const frame = useCurrentFrame();
  if (frame < at) return null;
  const chars = Math.min(text.length, Math.floor((frame - at) * cps));
  return (
    <div style={{ position: "absolute", top: 40, right: 28, maxWidth: 380, background: C.accent, color: "#fff", padding: "11px 16px", borderRadius: "13px 13px 4px 13px", fontSize: 20 }}>
      {text.slice(0, chars)}
      {chars < text.length && <span style={{ opacity: frame % 16 < 8 ? 1 : 0 }}>|</span>}
    </div>
  );
};

/* 1 — Edit by conversation: one clip splits, silence removed, gap closes. */
export const LoopConversation: React.FC = () => {
  const frame = useCurrentFrame();
  const cut = usePop(120, 20);
  return (
    <Frame>
      <TypedBubble at={14} text="Cut the dead air" />
      <Chip at={104} style={{ position: "absolute", top: 130, left: 28 }}>split_clip</Chip>
      <MiniTrack y={230}>
        {frame < 120 ? (
          <MiniClip at={0} x={4} w={88} color={C.accent} label="interview_raw" />
        ) : (
          <>
            <MiniClip at={120} x={4} w={34} color={C.accent} label="take_01" />
            <MiniClip at={120} x={46} w={46} color={C.accent} label="take_02" shiftTo={40.5} shiftAt={150} />
          </>
        )}
        {/* removed silence flash */}
        {frame >= 120 && frame < 150 && (
          <div style={{ position: "absolute", left: "40%", width: "5%", top: 4, bottom: 4, borderRadius: 4, background: `${C.red}44`, border: `1px dashed ${C.red}`, opacity: 1 - cut * 0.5 }} />
        )}
      </MiniTrack>
      <MiniTrack y={286}>
        <MiniClip at={0} x={4} w={82.5} color={C.blue} label="audio" />
      </MiniTrack>
    </Frame>
  );
};

/* 2 — Kinetic captions: waveform + words popping on the beat. */
export const LoopCaptions: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const words = ["MAKE", "EVERY", "WORD", "LAND"];
  const BEAT = 34;
  const active = Math.floor((frame - 30) / BEAT);
  const idx = active >= 0 ? active % words.length : -1;
  const wf = active >= 0 ? (frame - 30) % BEAT : 0;
  const s = idx >= 0 ? spring({ frame: wf, fps, config: { damping: 11, mass: 0.5 } }) : 0;
  return (
    <Frame>
      {idx >= 0 && (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div
            style={{
              fontWeight: 900,
              fontSize: 74,
              letterSpacing: -2,
              color: "#fff",
              background: idx % 2 ? C.accent : C.blue,
              padding: "8px 26px",
              borderRadius: 14,
              transform: `scale(${0.75 + 0.25 * s}) rotate(${(idx % 2 ? 1 : -1) * (1 - s) * 4}deg)`,
              opacity: Math.min(1, s * 1.5),
            }}
          >
            {words[idx]}
          </div>
        </div>
      )}
      {/* waveform */}
      <div style={{ position: "absolute", left: 40, right: 40, bottom: 44, height: 54, display: "flex", alignItems: "center", gap: 5 }}>
        {Array.from({ length: 40 }, (_, i) => (
          <div
            key={i}
            style={{
              flex: 1,
              height: 8 + 40 * Math.abs(Math.sin(i * 1.7 + frame / 7)) * (0.35 + 0.65 * Math.abs(Math.sin(i / 3))),
              borderRadius: 3,
              background: i / 40 < ((frame % 136) / 136) ? C.green : C.line,
            }}
          />
        ))}
      </div>
    </Frame>
  );
};

/* 3 — ComfyUI generation: prompt, progress, clip lands on the timeline. */
export const LoopComfy: React.FC = () => {
  const frame = useCurrentFrame();
  const progress = interpolate(frame, [55, 150], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const done = usePop(158);
  return (
    <Frame>
      <Chip at={10} color={C.blue} style={{ position: "absolute", top: 40, left: 28 }}>generate_video "neon city flyover"</Chip>
      {/* progress card */}
      {frame >= 44 && frame < 176 && (
        <div style={{ position: "absolute", top: 108, left: 28, right: 28, background: C.panel2, border: `1px solid ${C.line}`, borderRadius: 10, padding: 18 }}>
          <div style={{ fontFamily: MONO, fontSize: 14, color: C.inkDim, marginBottom: 12 }}>
            ComfyUI · wan_i2v.json · step {Math.min(20, Math.ceil(progress * 20))}/20
          </div>
          <div style={{ height: 10, background: C.canvas, borderRadius: 6, overflow: "hidden" }}>
            <div style={{ width: `${progress * 100}%`, height: "100%", background: `linear-gradient(90deg, ${C.blue}, ${C.accent})` }} />
          </div>
        </div>
      )}
      {/* generated thumb drops in */}
      {done > 0 && (
        <div
          style={{
            position: "absolute",
            top: 96,
            left: "50%",
            width: 240,
            height: 128,
            borderRadius: 10,
            border: `1px solid ${C.accent}`,
            background: `linear-gradient(135deg, #2b1e5e, #0e2f4d 60%, #12101d), radial-gradient(60% 60% at 70% 30%, ${C.blue}55, transparent)`,
            transform: `translateX(-50%) translateY(${(1 - done) * -40}px) scale(${0.8 + 0.2 * done})`,
            opacity: done,
            display: "flex",
            alignItems: "flex-end",
            padding: 10,
            fontFamily: MONO,
            fontSize: 13,
            color: "#fff",
          }}
        >
          neon_city_v1.mp4
        </div>
      )}
      <MiniTrack y={300}>
        <MiniClip at={0} x={4} w={30} color={C.accent} label="intro" />
        <MiniClip at={196} x={37} w={38} color={C.blue} label="neon_city_v1" />
      </MiniTrack>
    </Frame>
  );
};

/* 4 — Motion graphics that write themselves: code types, chart springs up. */
export const LoopCodegen: React.FC = () => {
  const frame = useCurrentFrame();
  const lines = [
    { w: 150, color: C.accent },
    { w: 220, color: C.inkDim },
    { w: 180, color: C.blue },
    { w: 240, color: C.inkDim },
    { w: 130, color: C.green },
    { w: 200, color: C.inkDim },
  ];
  const bars = [0.55, 0.8, 0.4, 1.0, 0.68];
  return (
    <Frame>
      {/* code pane */}
      <div style={{ position: "absolute", top: 34, left: 28, width: 270, bottom: 34, background: C.canvas, border: `1px solid ${C.line}`, borderRadius: 10, padding: 16 }}>
        <div style={{ fontFamily: MONO, fontSize: 12, color: C.inkFaint, marginBottom: 12 }}>custom.9f3ab2/index.tsx</div>
        {lines.map((l, i) => {
          const start = 16 + i * 16;
          const w = interpolate(frame, [start, start + 22], [0, l.w], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
          return <div key={i} style={{ height: 9, width: w, background: `${l.color}88`, borderRadius: 4, marginBottom: 11 }} />;
        })}
        <Chip at={130} color={C.green} style={{ marginTop: 6, fontSize: 12 }}>smoke test passed</Chip>
      </div>
      {/* rendered chart */}
      <div style={{ position: "absolute", top: 34, left: 322, right: 28, bottom: 34, background: C.panel2, border: `1px solid ${C.line}`, borderRadius: 10, padding: 18, display: "flex", alignItems: "flex-end", gap: 12 }}>
        {bars.map((b, i) => {
          const s = usePop(150 + i * 9, 12);
          return (
            <div key={i} style={{ flex: 1, height: `${b * 78 * s}%`, borderRadius: "6px 6px 0 0", background: `linear-gradient(180deg, ${C.accent}, ${C.accent}55)` }} />
          );
        })}
      </div>
    </Frame>
  );
};

/* 5 — Brand styleguide: tokens snap onto a title card. */
export const LoopBrand: React.FC = () => {
  const swatches = [C.accent, C.blue, C.green];
  const applied = usePop(120, 12);
  const titleColor = applied > 0.5 ? C.accent : C.ink;
  return (
    <Frame>
      {/* token row */}
      <div style={{ position: "absolute", top: 42, left: 0, right: 0, display: "flex", justifyContent: "center", gap: 14 }}>
        {swatches.map((c, i) => {
          const s = usePop(12 + i * 10);
          return <div key={c} style={{ width: 34, height: 34, borderRadius: 34, background: c, border: "2px solid #ffffff22", transform: `scale(${s})` }} />;
        })}
        <Chip at={46} color={C.amber} style={{ fontSize: 13 }}>Font: Grotesk Bold</Chip>
        <Chip at={58} color={C.accent} style={{ fontSize: 13 }}>Tone: confident</Chip>
      </div>
      {/* title card */}
      <div
        style={{
          position: "absolute",
          top: 130,
          left: 60,
          right: 60,
          bottom: 60,
          borderRadius: 14,
          background: C.canvas,
          border: `2px solid ${applied > 0.5 ? C.accent : C.line}`,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 12,
          transform: `scale(${1 + 0.03 * Math.sin(applied * Math.PI)})`,
        }}
      >
        <div style={{ fontWeight: 900, fontSize: 44, letterSpacing: -1.5, color: titleColor }}>LAUNCH DAY</div>
        <div style={{ width: 150, height: 6, borderRadius: 4, background: applied > 0.5 ? C.green : C.line }} />
        <div style={{ fontSize: 16, color: C.inkDim }}>Every export. On brand.</div>
      </div>
    </Frame>
  );
};

/* 6 — Any model: providers cycle; local ones glow. */
export const LoopModels: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const providers = [
    { name: "OpenRouter", local: false },
    { name: "Anthropic", local: false },
    { name: "OpenAI", local: false },
    { name: "DeepSeek", local: false },
    { name: "GLM", local: false },
    { name: "LM Studio", local: true },
    { name: "llama.cpp", local: true },
    { name: "vLLM", local: true },
  ];
  const BEAT = 30;
  const idx = Math.floor(frame / BEAT) % providers.length;
  const s = spring({ frame: frame % BEAT, fps, config: { damping: 14, mass: 0.5 } });
  const p = providers[idx];
  return (
    <Frame>
      <div style={{ position: "absolute", top: 60, left: 0, right: 0, textAlign: "center", color: C.inkDim, fontSize: 17 }}>Bring your own model</div>
      <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div
          style={{
            fontWeight: 800,
            fontSize: 52,
            letterSpacing: -1.5,
            color: C.ink,
            background: C.panel2,
            border: `1px solid ${p.local ? C.green : C.line}`,
            padding: "16px 40px",
            borderRadius: 16,
            transform: `translateY(${(1 - s) * 16}px) scale(${0.92 + 0.08 * s})`,
            opacity: Math.min(1, s * 1.6),
            boxShadow: p.local ? `0 0 44px ${C.green}33` : "none",
          }}
        >
          {p.name}
        </div>
      </div>
      <div style={{ position: "absolute", bottom: 58, left: 0, right: 0, display: "flex", justifyContent: "center" }}>
        <div
          style={{
            fontFamily: MONO,
            fontSize: 15,
            padding: "7px 16px",
            borderRadius: 99,
            border: `1px solid ${p.local ? C.green : C.inkFaint}55`,
            color: p.local ? C.green : C.inkFaint,
            background: p.local ? `${C.green}12` : "transparent",
          }}
        >
          {p.local ? "runs on your Mac · free" : "your API key"}
        </div>
      </div>
    </Frame>
  );
};

export const FEATURE_LOOPS: Record<string, React.FC> = {
  conversation: LoopConversation,
  captions: LoopCaptions,
  comfy: LoopComfy,
  codegen: LoopCodegen,
  brand: LoopBrand,
  models: LoopModels,
};

import React from "react";
import { AbsoluteFill, Img, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
// Bundled by @remotion/bundler as a static asset.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import footage from "./assets/footage.jpg";

/**
 * Hero animation for getaivideoeditor.com: a stylized simulation of the
 * editor in use. One 24s seamless loop, three beats:
 *
 *   1. The user asks for a teaser; the agent cuts clips onto the timeline.
 *   2. The user asks for kinetic captions; words pop in the preview.
 *   3. The user gives corrective guidance; the agent restyles live.
 *
 * Everything fades back to the empty state at the end so the loop is clean.
 * Palette mirrors the site tokens (canvas #0d0d12, panels, violet accent).
 */

const C = {
  canvas: "#0d0d12",
  panel: "#15151c",
  panel2: "#1a1a23",
  line: "#26262f",
  ink: "#ededf2",
  inkDim: "#a0a0ae",
  inkFaint: "#6d6d7b",
  accent: "#8b5cf6",
  accentSoft: "#8b5cf655",
  blue: "#37b6ff",
  green: "#34d399",
  red: "#f43f5e",
};

const FONT = "Arial, Helvetica, sans-serif";
const MONO = "Menlo, Consolas, monospace";

/* ------------------------------------------------------------------ */
/* Script timing (frames @30fps, 720 total)                            */
/* ------------------------------------------------------------------ */

const SCRIPT = {
  user1: { start: 10, text: "Make a 30 second teaser from my interview footage" },
  think1: { start: 62, end: 88 },
  agent1: { start: 88, text: "Cutting three highlights, adding an intro title and music.", tool: "place_clip x3" },
  clips: [
    { frame: 100, track: 0, x: 0.02, w: 0.2, label: "intro", color: C.accent },
    { frame: 116, track: 0, x: 0.23, w: 0.3, label: "highlight_01", color: C.accent },
    { frame: 132, track: 0, x: 0.54, w: 0.24, label: "highlight_02", color: C.accent },
    { frame: 148, track: 1, x: 0.02, w: 0.76, label: "music.mp3", color: C.blue },
  ],
  user2: { start: 250, text: "Add kinetic captions" },
  think2: { start: 292, end: 316 },
  agent2: { start: 316, text: "Transcribed the audio. Adding word-timed captions.", tool: "add_captions_from_transcription" },
  captionOverlay: { frame: 330, track: 2, x: 0.02, w: 0.76, label: "captions.kinetic", color: C.green },
  words1: { start: 348, words: ["YOUR", "STORY", "STARTS", "HERE"], style: "small" as const },
  user3: { start: 470, text: "Bigger. Punchier. Make them pop." },
  think3: { start: 512, end: 534 },
  agent3: { start: 534, text: "Done. Restyled 42 captions.", tool: "restyle_overlays" },
  words2: { start: 548, words: ["YOUR", "STORY", "STARTS", "HERE"], style: "big" as const },
  fadeOut: { start: 676, end: 714 },
};

const WORD_BEAT = 26; // frames per caption word

/* ------------------------------------------------------------------ */
/* Small pieces                                                        */
/* ------------------------------------------------------------------ */

const Pop: React.FC<{ at: number; children: React.ReactNode; style?: React.CSSProperties }> = ({ at, children, style }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < at) return null;
  const s = spring({ frame: frame - at, fps, config: { damping: 14, mass: 0.6 } });
  return (
    <div style={{ transform: `scale(${0.9 + 0.1 * s})`, opacity: Math.min(1, s * 1.4), ...style }}>
      {children}
    </div>
  );
};

const ThinkingDots: React.FC<{ from: number; to: number }> = ({ from, to }) => {
  const frame = useCurrentFrame();
  if (frame < from || frame > to) return null;
  return (
    <div style={{ display: "flex", gap: 7, padding: "14px 18px", background: C.panel2, borderRadius: 12, border: `1px solid ${C.line}`, alignSelf: "flex-start" }}>
      {[0, 1, 2].map((i) => (
        <div
          key={i}
          style={{
            width: 9,
            height: 9,
            borderRadius: 9,
            background: C.inkFaint,
            opacity: 0.35 + 0.65 * Math.abs(Math.sin((frame - from) / 6 + i * 1.1)),
          }}
        />
      ))}
    </div>
  );
};

const UserMsg: React.FC<{ start: number; text: string }> = ({ start, text }) => {
  const frame = useCurrentFrame();
  if (frame < start) return null;
  const chars = Math.min(text.length, Math.floor((frame - start) * 1.4));
  const shown = text.slice(0, chars);
  const caret = chars < text.length;
  return (
    <div style={{ alignSelf: "flex-end", maxWidth: "82%", background: C.accent, color: "#fff", padding: "13px 17px", borderRadius: "14px 14px 4px 14px", fontSize: 21, lineHeight: 1.4 }}>
      {shown}
      {caret && <span style={{ opacity: frame % 16 < 8 ? 1 : 0 }}>|</span>}
    </div>
  );
};

const AgentMsg: React.FC<{ start: number; text: string; tool?: string }> = ({ start, text, tool }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < start) return null;
  const s = spring({ frame: frame - start, fps, config: { damping: 16 } });
  return (
    <div style={{ alignSelf: "flex-start", maxWidth: "88%", opacity: s, transform: `translateY(${8 * (1 - s)}px)` }}>
      {tool && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: 7, fontFamily: MONO, fontSize: 15, color: C.accent, background: C.accentSoft.slice(0, 7) + "22", border: `1px solid ${C.accentSoft}`, padding: "5px 11px", borderRadius: 7, marginBottom: 7 }}>
          <span style={{ width: 7, height: 7, borderRadius: 7, background: C.green }} />
          {tool}
        </div>
      )}
      <div style={{ background: C.panel2, border: `1px solid ${C.line}`, color: C.ink, padding: "13px 17px", borderRadius: "14px 14px 14px 4px", fontSize: 21, lineHeight: 1.45 }}>
        {text}
      </div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Preview + captions                                                  */
/* ------------------------------------------------------------------ */

const KineticWords: React.FC<{ start: number; words: string[]; big: boolean }> = ({ start, words, big }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  if (frame < start) return null;
  const idx = Math.floor((frame - start) / WORD_BEAT) % words.length;
  const wordFrame = (frame - start) % WORD_BEAT;
  const s = spring({ frame: wordFrame, fps, config: { damping: big ? 10 : 14, mass: 0.5 } });
  const word = words[idx];
  return (
    <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div
        style={{
          fontFamily: FONT,
          fontWeight: 900,
          fontSize: big ? 110 : 58,
          letterSpacing: big ? -3 : -1,
          color: "#fff",
          background: big ? C.accent : "rgba(0,0,0,0.55)",
          padding: big ? "10px 34px" : "6px 20px",
          borderRadius: big ? 18 : 10,
          transform: `scale(${(big ? 0.7 : 0.85) + (big ? 0.3 : 0.15) * s}) rotate(${big ? (idx % 2 ? 1.5 : -1.5) * (1 - s) * 3 : 0}deg)`,
          opacity: Math.min(1, s * 1.5),
          textShadow: big ? "0 8px 40px rgba(139,92,246,0.5)" : "none",
        }}
      >
        {word}
      </div>
    </div>
  );
};

const Preview: React.FC = () => {
  const frame = useCurrentFrame();
  const hasFootage = frame >= SCRIPT.clips[0].frame;
  const w2 = SCRIPT.words2;
  const showBig = frame >= w2.start;
  return (
    <div style={{ position: "relative", flex: 1, background: "#000", borderRadius: 10, border: `1px solid ${C.line}`, overflow: "hidden" }}>
      {hasFootage ? (
        <Pop at={SCRIPT.clips[0].frame} style={{ position: "absolute", inset: 0 }}>
          {/* Slow push-in so the still reads as rolling footage. */}
          <Img
            src={footage}
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
              objectPosition: "50% 22%",
              transform: `scale(${1.06 + 0.07 * Math.sin(frame / 220)}) translateX(${6 * Math.sin(frame / 180)}px)`,
            }}
          />
          {/* Grade it into the UI: gentle vignette + bottom falloff for caption legibility. */}
          <div
            style={{
              position: "absolute",
              inset: 0,
              background:
                "radial-gradient(120% 90% at 50% 40%, transparent 55%, rgba(8,8,14,0.55) 100%), linear-gradient(180deg, transparent 62%, rgba(8,8,14,0.6) 100%)",
            }}
          />
        </Pop>
      ) : (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", color: C.inkFaint, fontSize: 20 }}>
          No media yet
        </div>
      )}
      {!showBig && <KineticWords start={SCRIPT.words1.start} words={SCRIPT.words1.words} big={false} />}
      {showBig && <KineticWords start={w2.start} words={w2.words} big />}
      {/* REC-style corner chrome */}
      <div style={{ position: "absolute", top: 14, left: 16, fontFamily: MONO, fontSize: 14, color: C.inkDim }}>preview</div>
      <div style={{ position: "absolute", top: 14, right: 16, fontFamily: MONO, fontSize: 14, color: C.inkDim }}>1080p</div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Timeline                                                            */
/* ------------------------------------------------------------------ */

const TRACKS = [
  { name: "V1", color: C.accent },
  { name: "A1", color: C.blue },
  { name: "G1", color: C.green },
];

const Timeline: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  // Playhead sweeps while "playing back" after edits land.
  const playhead = interpolate(
    frame,
    [150, 240, 330, 460, 548, 670],
    [0.02, 0.6, 0.15, 0.72, 0.1, 0.78],
    { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
  );

  const clips = [...SCRIPT.clips, SCRIPT.captionOverlay];

  return (
    <div style={{ height: 210, background: C.panel, border: `1px solid ${C.line}`, borderRadius: 10, padding: "10px 12px", position: "relative" }}>
      {/* ruler */}
      <div style={{ display: "flex", justifyContent: "space-between", fontFamily: MONO, fontSize: 12, color: C.inkFaint, padding: "0 0 8px 46px" }}>
        {["0:00", "0:05", "0:10", "0:15", "0:20", "0:25", "0:30"].map((t) => (
          <span key={t}>{t}</span>
        ))}
      </div>
      {TRACKS.map((tr, ti) => (
        <div key={tr.name} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
          <div style={{ width: 38, fontFamily: MONO, fontSize: 13, color: C.inkDim, textAlign: "right" }}>{tr.name}</div>
          <div style={{ position: "relative", flex: 1, height: 44, background: C.canvas, borderRadius: 6, border: `1px solid ${C.line}` }}>
            {clips
              .filter((c) => c.track === ti)
              .map((c) => {
                if (frame < c.frame) return null;
                const s = spring({ frame: frame - c.frame, fps, config: { damping: 13, mass: 0.5 } });
                return (
                  <div
                    key={c.label}
                    style={{
                      position: "absolute",
                      left: `${c.x * 100}%`,
                      width: `${c.w * 100}%`,
                      top: 4,
                      bottom: 4,
                      borderRadius: 5,
                      background: `linear-gradient(180deg, ${c.color}cc, ${c.color}88)`,
                      border: `1px solid ${c.color}`,
                      transform: `scaleY(${0.5 + 0.5 * s}) scaleX(${0.85 + 0.15 * s})`,
                      transformOrigin: "left center",
                      opacity: Math.min(1, s * 1.5),
                      display: "flex",
                      alignItems: "center",
                      paddingLeft: 9,
                      fontFamily: MONO,
                      fontSize: 12.5,
                      color: "#fff",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                    }}
                  >
                    {c.label}
                  </div>
                );
              })}
          </div>
        </div>
      ))}
      {/* playhead */}
      <div style={{ position: "absolute", top: 8, bottom: 10, left: `calc(58px + ${playhead} * (100% - 70px))`, width: 2, background: C.red, boxShadow: `0 0 10px ${C.red}88` }}>
        <div style={{ position: "absolute", top: -2, left: -5, width: 12, height: 10, background: C.red, clipPath: "polygon(0 0, 100% 0, 50% 100%)" }} />
      </div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Chat pane                                                           */
/* ------------------------------------------------------------------ */

const Chat: React.FC = () => {
  const frame = useCurrentFrame();
  // Slide older messages up as new beats begin so the pane never overflows.
  const scroll = interpolate(frame, [250, 300, 470, 520], [0, 132, 132, 300], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  return (
    <div style={{ width: 460, display: "flex", flexDirection: "column", background: C.panel, border: `1px solid ${C.line}`, borderRadius: 10, overflow: "hidden" }}>
      <div style={{ padding: "12px 16px", borderBottom: `1px solid ${C.line}`, color: C.inkDim, fontSize: 15, display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ width: 8, height: 8, borderRadius: 8, background: C.green }} />
        Assistant
      </div>
      <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>
        <div style={{ position: "absolute", left: 14, right: 14, bottom: 74, display: "flex", flexDirection: "column", gap: 12, transform: `translateY(${-0}px)`, justifyContent: "flex-end" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 12, transform: `translateY(${scroll * 0}px)`, marginTop: -scroll }} />
          <UserMsg start={SCRIPT.user1.start} text={SCRIPT.user1.text} />
          <ThinkingDots from={SCRIPT.think1.start} to={SCRIPT.think1.end} />
          <AgentMsg start={SCRIPT.agent1.start} text={SCRIPT.agent1.text} tool={SCRIPT.agent1.tool} />
          <UserMsg start={SCRIPT.user2.start} text={SCRIPT.user2.text} />
          <ThinkingDots from={SCRIPT.think2.start} to={SCRIPT.think2.end} />
          <AgentMsg start={SCRIPT.agent2.start} text={SCRIPT.agent2.text} tool={SCRIPT.agent2.tool} />
          <UserMsg start={SCRIPT.user3.start} text={SCRIPT.user3.text} />
          <ThinkingDots from={SCRIPT.think3.start} to={SCRIPT.think3.end} />
          <AgentMsg start={SCRIPT.agent3.start} text={SCRIPT.agent3.text} tool={SCRIPT.agent3.tool} />
        </div>
      </div>
      <div style={{ margin: 14, padding: "13px 16px", background: C.canvas, border: `1px solid ${C.line}`, borderRadius: 9, color: C.inkFaint, fontSize: 17 }}>
        Tell the editor what you want...
      </div>
    </div>
  );
};

/* ------------------------------------------------------------------ */
/* Root                                                                */
/* ------------------------------------------------------------------ */

export const HeroDemo: React.FC = () => {
  const frame = useCurrentFrame();
  const fade = interpolate(frame, [SCRIPT.fadeOut.start, SCRIPT.fadeOut.end], [1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill style={{ background: C.canvas, fontFamily: FONT, padding: 26 }}>
      {/* window chrome */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, paddingBottom: 16 }}>
        <div style={{ width: 13, height: 13, borderRadius: 13, background: "#ff5f57" }} />
        <div style={{ width: 13, height: 13, borderRadius: 13, background: "#febc2e" }} />
        <div style={{ width: 13, height: 13, borderRadius: 13, background: "#28c840" }} />
        <div style={{ marginLeft: 14, color: C.inkDim, fontSize: 15, fontWeight: 700, letterSpacing: -0.2 }}>AI Video Editor</div>
        <div style={{ marginLeft: "auto", fontFamily: MONO, fontSize: 13, color: C.inkFaint }}>My First Short</div>
      </div>

      {/* everything that animates fades out for the loop */}
      <div style={{ display: "flex", gap: 18, flex: 1, minHeight: 0, opacity: 1 }}>
        <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 16, minWidth: 0 }}>
          <div style={{ flex: 1, display: "flex", opacity: fade }}>
            <Preview />
          </div>
          <div style={{ opacity: fade }}>
            <Timeline />
          </div>
        </div>
        <div style={{ display: "flex", opacity: fade }}>
          <Chat />
        </div>
      </div>
    </AbsoluteFill>
  );
};

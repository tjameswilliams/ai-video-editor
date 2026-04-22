import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { Highlight, themes as prismThemes, type PrismTheme } from "prism-react-renderer";
import type { CodeRevealProps } from "../../schemas";

/**
 * code.reveal — syntax-highlighted code block that reveals line-by-line (or
 * character-by-character) over `revealDuration`. Uses prism-react-renderer
 * so the same tokens highlight identically in preview (browser) and export
 * (Chromium headless).
 *
 * Themes map onto the built-in prism-react-renderer themes; `nightOwl` ships
 * a calm night-palette that reads well in video.
 */

const THEME_MAP: Record<string, PrismTheme> = {
  dark: prismThemes.vsDark,
  light: prismThemes.vsLight,
  dracula: prismThemes.dracula,
  github: prismThemes.github,
  oneDark: prismThemes.oneDark,
  nightOwl: prismThemes.nightOwl,
};

export const CodeReveal: React.FC<CodeRevealProps> = ({
  code,
  language,
  theme,
  revealMode,
  revealDuration,
  fontSize,
  fontFamily,
  showLineNumbers,
  padding,
  borderRadius,
  backgroundColor,
  caret,
  title,
}) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;

  const chosenTheme = THEME_MAP[theme] ?? prismThemes.nightOwl;
  const bg = backgroundColor || (chosenTheme.plain as { backgroundColor?: string })?.backgroundColor || "#0a0a0a";

  const lines = code.split("\n");
  const totalLines = lines.length;
  const totalChars = code.length;
  const dur = Math.max(0.0001, revealDuration);

  // How many lines/characters are revealed at this moment.
  const revealedLines =
    revealMode === "line"
      ? Math.min(totalLines, Math.floor(interpolate(t, [0, dur], [0, totalLines], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })) + 1)
      : totalLines;
  const revealedChars =
    revealMode === "char"
      ? Math.max(0, Math.min(totalChars, Math.floor(interpolate(t, [0, dur], [0, totalChars], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        }))))
      : totalChars;

  const caretVisible = caret && Math.floor(t * 2) % 2 === 0;

  return (
    <AbsoluteFill
      style={{
        background: bg,
        borderRadius,
        padding,
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {title && (
        <div
          style={{
            color: (chosenTheme.plain as { color?: string })?.color ?? "#d4d4d4",
            fontSize: Math.max(14, fontSize * 0.7),
            fontFamily,
            opacity: 0.65,
            marginBottom: padding * 0.4,
          }}
        >
          {title}
        </div>
      )}
      <Highlight code={code} language={language} theme={chosenTheme}>
        {({ tokens, getLineProps, getTokenProps, style: baseStyle }) => {
          let charCount = 0;
          return (
            <pre
              style={{
                ...baseStyle,
                background: "transparent",
                margin: 0,
                fontSize,
                fontFamily,
                lineHeight: 1.45,
                flex: 1,
                whiteSpace: "pre",
              }}
            >
              {tokens.map((line, i) => {
                if (revealMode === "line" && i >= revealedLines) return null;

                const lineOpacity =
                  revealMode === "line"
                    ? interpolate(
                        t - (i / Math.max(1, totalLines)) * dur,
                        [0, 0.15],
                        [0, 1],
                        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
                      )
                    : 1;
                const lineY =
                  revealMode === "line"
                    ? interpolate(
                        t - (i / Math.max(1, totalLines)) * dur,
                        [0, 0.2],
                        [8, 0],
                        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
                      )
                    : 0;

                const lineProps = getLineProps({ line });
                const isLastLine = i === Math.min(tokens.length - 1, revealedLines - 1);

                return (
                  <div
                    key={i}
                    {...lineProps}
                    style={{
                      ...lineProps.style,
                      display: "flex",
                      opacity: lineOpacity,
                      transform: `translateY(${lineY}px)`,
                    }}
                  >
                    {showLineNumbers && (
                      <span
                        style={{
                          display: "inline-block",
                          width: `${String(totalLines).length + 1}ch`,
                          opacity: 0.35,
                          userSelect: "none",
                          textAlign: "right",
                          paddingRight: "1ch",
                        }}
                      >
                        {i + 1}
                      </span>
                    )}
                    <span style={{ flex: 1 }}>
                      {line.map((token, k) => {
                        const tProps = getTokenProps({ token });
                        const tokenText = token.content;
                        if (revealMode === "char") {
                          const tokenStart = charCount;
                          charCount += tokenText.length;
                          if (tokenStart >= revealedChars) return null;
                          if (tokenStart + tokenText.length > revealedChars) {
                            const visible = tokenText.slice(0, revealedChars - tokenStart);
                            return (
                              <span key={k} {...tProps}>
                                {visible}
                              </span>
                            );
                          }
                        }
                        return <span key={k} {...tProps} />;
                      })}
                      {isLastLine && caretVisible && (
                        <span
                          style={{
                            display: "inline-block",
                            width: "0.6ch",
                            marginLeft: 2,
                            background: (chosenTheme.plain as { color?: string })?.color ?? "#ffffff",
                            height: fontSize,
                            verticalAlign: "middle",
                          }}
                        />
                      )}
                    </span>
                  </div>
                );
              })}
              {revealMode === "char" && (() => {
                // Newline handling for char mode: each line break counts as 1 char
                // (handled via charCount above).
                return null;
              })()}
            </pre>
          );
        }}
      </Highlight>
    </AbsoluteFill>
  );
};

export default CodeReveal;

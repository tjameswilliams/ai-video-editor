import React from "react";
import { AbsoluteFill } from "remotion";
import type { TextBasicProps } from "../../schemas";

/**
 * text.basic - visual equivalent of the legacy canvas/HTML text overlay
 * rendered by server/lib/overlayCanvas.ts:renderText and the preview in
 * client/src/lib/overlayRenderer.ts:computeOverlayStyle.
 *
 * Default props match the legacy defaults exactly so migrated rows render
 * pixel-identically. Keep this component in lockstep with the canvas version
 * until Phase 5 deletes the canvas path.
 */
export const TextBasic: React.FC<TextBasicProps> = ({
  text,
  fontSize,
  fontFamily,
  fontWeight,
  fontStyle,
  color,
  backgroundColor,
  padding,
  borderRadius,
  textAlign,
  verticalAlign,
  lineHeight,
  shadow,
}) => {
  const justifyContent =
    verticalAlign === "top"
      ? "flex-start"
      : verticalAlign === "bottom"
      ? "flex-end"
      : "center";

  return (
    <AbsoluteFill
      style={{
        backgroundColor:
          backgroundColor && backgroundColor !== "transparent"
            ? backgroundColor
            : "transparent",
        borderRadius,
        padding,
        display: "flex",
        flexDirection: "column",
        justifyContent,
        alignItems: "stretch",
        overflow: "hidden",
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          color,
          fontSize,
          fontFamily,
          fontWeight,
          fontStyle,
          lineHeight,
          textAlign,
          textShadow: shadow || undefined,
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          width: "100%",
        }}
      >
        {text}
      </div>
    </AbsoluteFill>
  );
};

export default TextBasic;

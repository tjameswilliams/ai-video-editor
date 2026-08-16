import React from "react";
import { AbsoluteFill } from "remotion";
import type { ShapeRectProps } from "../../schemas";

/**
 * shape.rect - visual equivalent of the legacy canvas shape overlay where
 * properties.shape is "rect" (or unset). Matches overlayCanvas.ts renderShape
 * and overlayRenderer.ts CSS output.
 */
export const ShapeRect: React.FC<ShapeRectProps> = ({
  fillColor,
  strokeColor,
  strokeWidth,
  borderRadius,
}) => {
  return (
    <AbsoluteFill
      style={{
        backgroundColor:
          fillColor && fillColor !== "transparent" ? fillColor : "transparent",
        border:
          strokeWidth > 0
            ? `${strokeWidth}px solid ${strokeColor || "#ffffff"}`
            : undefined,
        borderRadius,
        boxSizing: "border-box",
      }}
    />
  );
};

export default ShapeRect;

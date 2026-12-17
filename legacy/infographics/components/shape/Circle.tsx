import React from "react";
import { AbsoluteFill } from "remotion";
import type { ShapeCircleProps } from "../../schemas";

/**
 * shape.circle - visual equivalent of the legacy canvas circle overlay.
 * The bounding box becomes an ellipse/circle by forcing 50% border-radius.
 */
export const ShapeCircle: React.FC<ShapeCircleProps> = ({
  fillColor,
  strokeColor,
  strokeWidth,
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
        borderRadius: "50%",
        boxSizing: "border-box",
      }}
    />
  );
};

export default ShapeCircle;

import React from "react";
import { AbsoluteFill, Img } from "remotion";
import type { ImageBasicProps } from "../../schemas";

/**
 * image.basic — visual equivalent of the legacy image overlay.
 * `src` is resolved by the caller (preview: HTTP URL; export: file:// or
 * absolute path). objectFit mirrors server/lib/overlayCanvas.ts renderImage.
 */
export const ImageBasic: React.FC<ImageBasicProps> = ({ src, objectFit }) => {
  const fit = objectFit || "contain";
  if (!src) {
    return <AbsoluteFill style={{ backgroundColor: "transparent" }} />;
  }
  return (
    <AbsoluteFill>
      <Img
        src={src}
        style={{
          width: "100%",
          height: "100%",
          objectFit: fit,
        }}
      />
    </AbsoluteFill>
  );
};

export default ImageBasic;

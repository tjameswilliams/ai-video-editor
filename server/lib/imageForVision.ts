import { readFileSync } from "fs";
import { execFileSync } from "child_process";
import { getFfmpegPath } from "./config";

export const MAX_IMAGE_DIMENSION = 1024;

/**
 * The only media types the Anthropic vision API accepts. Sending anything
 * else - or sending one of these with the wrong label - comes back as
 * `400 Could not process image`.
 */
const SUPPORTED_MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;

export interface PreparedImage {
  data: Buffer;
  /** One of SUPPORTED_MEDIA_TYPES - safe to put in a data URL. */
  mediaType: string;
}

/** Identify an image by magic bytes, ignoring whatever the extension claims. */
export function sniffImageMediaType(buf: Buffer): string | null {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString("latin1") === "GIF8") {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("latin1") === "RIFF" &&
    buf.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function isSvg(filePath: string, declaredType?: string): boolean {
  return declaredType === "image/svg+xml" || filePath.toLowerCase().endsWith(".svg");
}

/**
 * Rasterize an SVG to PNG. ffmpeg ships no SVG decoder, and the vision APIs
 * reject `image/svg+xml` outright, so vector input has to be flattened here.
 * @napi-rs/canvas handles width/height, viewBox-only, and percentage sizing.
 */
async function rasterizeSvg(filePath: string): Promise<Buffer> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(readFileSync(filePath));

  const longest = Math.max(img.width, img.height);
  const scale = longest > MAX_IMAGE_DIMENSION ? MAX_IMAGE_DIMENSION / longest : 1;
  const width = Math.max(1, Math.round(img.width * scale));
  const height = Math.max(1, Math.round(img.height * scale));

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  // Most SVGs have a transparent background and dark strokes; flattening onto
  // white keeps them legible instead of rendering black-on-black.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);

  return canvas.toBuffer("image/png");
}

/**
 * Read an image off disk and return bytes the vision API will actually accept,
 * downscaled to MAX_IMAGE_DIMENSION. Returns null when the file is not an
 * image any supported decoder can handle - callers should skip the image block
 * rather than send something that will 400.
 */
export async function prepareImageForVision(
  filePath: string,
  declaredType?: string,
): Promise<PreparedImage | null> {
  if (isSvg(filePath, declaredType)) {
    return { data: await rasterizeSvg(filePath), mediaType: "image/png" };
  }

  try {
    const jpeg = execFileSync(
      getFfmpegPath(),
      [
        "-i", filePath,
        "-vf", `scale='min(${MAX_IMAGE_DIMENSION},iw)':'min(${MAX_IMAGE_DIMENSION},ih)':force_original_aspect_ratio=decrease`,
        "-q:v", "6",
        "-f", "image2",
        "-vcodec", "mjpeg",
        "pipe:1",
      ],
      { maxBuffer: 10 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] },
    );
    if (jpeg.length > 0) return { data: jpeg, mediaType: "image/jpeg" };
  } catch {
    // fall through to the raw-bytes path below
  }

  // ffmpeg couldn't decode it. Send the original only if it is genuinely one of
  // the supported formats - labelling arbitrary bytes as JPEG is exactly what
  // produced "Could not process image".
  const raw = readFileSync(filePath);
  const sniffed = sniffImageMediaType(raw);
  return sniffed ? { data: raw, mediaType: sniffed } : null;
}

export function isSupportedVisionMediaType(mediaType: string): boolean {
  return (SUPPORTED_MEDIA_TYPES as readonly string[]).includes(mediaType);
}

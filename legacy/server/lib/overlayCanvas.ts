/**
 * Pre-render overlays (text, shape, image) to transparent PNG images using
 * @napi-rs/canvas. These PNGs are then composited onto the video via FFmpeg's
 * overlay filter, ensuring pixel-perfect match with the browser preview.
 */

import { createCanvas, loadImage, type SKRSContext2D } from "@napi-rs/canvas";
import { writeFile, unlink } from "fs/promises";
import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { getUploadsDir } from "./config";
import { newId } from "./nanoid";
import type { OverlaySpec } from "./video";

/** Render a rounded rectangle path on the canvas context. */
function roundRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

/** Word-wrap text using actual canvas font metrics. */
function wrapText(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
  const result: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      result.push("");
      continue;
    }
    let currentLine = words[0];
    for (let i = 1; i < words.length; i++) {
      const candidate = currentLine + " " + words[i];
      if (ctx.measureText(candidate).width > maxWidth) {
        result.push(currentLine);
        currentLine = words[i];
      } else {
        currentLine = candidate;
      }
    }
    result.push(currentLine);
  }
  return result;
}

/** Parse a CSS text-shadow string into canvas shadow properties. */
function parseTextShadow(shadow: string): { offsetX: number; offsetY: number; blur: number; color: string } | null {
  if (!shadow || shadow === "none") return null;
  // Format: "2px 2px 4px rgba(0,0,0,0.5)" or "2px 2px 4px black"
  const match = shadow.match(/([-\d.]+)px\s+([-\d.]+)px\s+([-\d.]+)px\s+(.+)/);
  if (!match) return null;
  return {
    offsetX: parseFloat(match[1]),
    offsetY: parseFloat(match[2]),
    blur: parseFloat(match[3]),
    color: match[4].trim(),
  };
}

/** Render a text overlay to canvas. */
function renderText(ctx: SKRSContext2D, width: number, height: number, props: Record<string, unknown>) {
  const text = (props.text as string) || "";
  const fontSize = (props.fontSize as number) || 24;
  const fontFamily = (props.fontFamily as string) || "sans-serif";
  const fontWeight = (props.fontWeight as string) || "normal";
  const fontStyle = (props.fontStyle as string) || "normal";
  const color = (props.color as string) || "#ffffff";
  const bgColor = (props.backgroundColor as string) || "transparent";
  const padding = (props.padding as number) || 0;
  const borderRadius = (props.borderRadius as number) || 0;
  const textAlign = (props.textAlign as string) || "center";
  const verticalAlign = (props.verticalAlign as string) || "center";
  const lineHeight = (props.lineHeight as number) || 1.2;
  const shadow = (props.shadow as string) || "";

  // Draw background with rounded corners
  if (bgColor && bgColor !== "transparent") {
    ctx.fillStyle = bgColor;
    roundRect(ctx, 0, 0, width, height, borderRadius);
    ctx.fill();
  }

  // Set font and measure for wrapping
  ctx.font = `${fontStyle} ${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.fillStyle = color;
  ctx.textBaseline = "top";

  // Word-wrap using actual font metrics
  const innerW = width - padding * 2;
  const lines = wrapText(ctx, text, innerW);
  const lineH = fontSize * lineHeight;
  const totalTextH = lines.length * lineH;

  // Vertical alignment within the overlay box
  let startY: number;
  if (verticalAlign === "top") {
    startY = padding;
  } else if (verticalAlign === "bottom") {
    startY = height - totalTextH - padding;
  } else {
    startY = (height - totalTextH) / 2;
  }

  // Apply text shadow if present
  const shadowProps = parseTextShadow(shadow);
  if (shadowProps) {
    ctx.shadowColor = shadowProps.color;
    ctx.shadowOffsetX = shadowProps.offsetX;
    ctx.shadowOffsetY = shadowProps.offsetY;
    ctx.shadowBlur = shadowProps.blur;
  }

  for (const line of lines) {
    const metrics = ctx.measureText(line);
    let x: number;
    if (textAlign === "left") {
      x = padding;
    } else if (textAlign === "right") {
      x = width - padding - metrics.width;
    } else {
      x = (width - metrics.width) / 2;
    }
    ctx.fillText(line, x, startY);
    startY += lineH;
  }

  // Reset shadow
  if (shadowProps) {
    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
}

/** Render a shape overlay to canvas. */
function renderShape(ctx: SKRSContext2D, width: number, height: number, props: Record<string, unknown>) {
  const shape = (props.shape as string) || "rect";
  const fillColor = (props.fillColor as string) || "transparent";
  const strokeColor = (props.strokeColor as string) || "#ffffff";
  const strokeWidth = (props.strokeWidth as number) || 0;
  const borderRadius = (props.borderRadius as number) || 0;

  if (shape === "circle") {
    // Draw ellipse to fill the bounding box
    const cx = width / 2;
    const cy = height / 2;
    const rx = (width - strokeWidth) / 2;
    const ry = (height - strokeWidth) / 2;

    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);

    if (fillColor && fillColor !== "transparent") {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (strokeWidth > 0) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      ctx.stroke();
    }
  } else {
    // Rectangle with optional border radius
    const offset = strokeWidth / 2;
    if (fillColor && fillColor !== "transparent") {
      ctx.fillStyle = fillColor;
      roundRect(ctx, offset, offset, width - strokeWidth, height - strokeWidth, borderRadius);
      ctx.fill();
    }
    if (strokeWidth > 0) {
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = strokeWidth;
      roundRect(ctx, offset, offset, width - strokeWidth, height - strokeWidth, borderRadius);
      ctx.stroke();
    }
  }
}

/** Render an image overlay to canvas with objectFit handling. */
async function renderImage(ctx: SKRSContext2D, width: number, height: number, props: Record<string, unknown>) {
  const filePath = props.filePath as string;
  if (!filePath) return;

  const objectFit = (props.objectFit as string) || "contain";

  // filePath is already an absolute path when it comes from the export tool.
  // Guard against a missing file or a path that resolved to a directory (e.g. an
  // overlay whose image reference couldn't be resolved) so one bad overlay skips
  // instead of throwing "Is a directory" and failing the whole export.
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    console.warn(`[overlay-canvas] skipping image overlay - not a readable file: ${filePath}`);
    return;
  }
  const image = await loadImage(filePath);
  const imgW = image.width;
  const imgH = image.height;

  if (objectFit === "contain") {
    const scale = Math.min(width / imgW, height / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = (width - dw) / 2;
    const dy = (height - dh) / 2;
    ctx.drawImage(image, dx, dy, dw, dh);
  } else if (objectFit === "cover") {
    const scale = Math.max(width / imgW, height / imgH);
    const dw = imgW * scale;
    const dh = imgH * scale;
    const dx = (width - dw) / 2;
    const dy = (height - dh) / 2;
    ctx.drawImage(image, dx, dy, dw, dh);
  } else {
    // "fill" - stretch to fit
    ctx.drawImage(image, 0, 0, width, height);
  }
}

export interface PreRenderResult {
  /** Modified overlay specs with filePath pointing to rendered PNGs */
  specs: OverlaySpec[];
  /** Temp file paths to clean up after export */
  tempFiles: string[];
}

/**
 * Pre-render all overlays to transparent PNG files.
 * Each overlay is rendered at its exact pixel dimensions in the output resolution.
 * Returns modified specs where every overlay has a filePath to its rendered PNG.
 */
export async function preRenderOverlays(
  overlays: OverlaySpec[],
  resolution: { width: number; height: number },
): Promise<PreRenderResult> {
  const specs: OverlaySpec[] = [];
  const tempFiles: string[] = [];

  for (const overlay of overlays) {
    const pxW = Math.round((overlay.width / 100) * resolution.width);
    const pxH = Math.round((overlay.height / 100) * resolution.height);

    if (pxW <= 0 || pxH <= 0) {
      specs.push(overlay);
      continue;
    }

    // For image overlays that already have a filePath AND no special canvas-only
    // properties (borderRadius, etc.), we could skip rendering. But for consistency
    // and to handle objectFit properly, we render everything through canvas.
    const canvas = createCanvas(pxW, pxH);
    const ctx = canvas.getContext("2d");

    if (overlay.type === "text") {
      renderText(ctx, pxW, pxH, overlay.properties);
    } else if (overlay.type === "shape") {
      renderShape(ctx, pxW, pxH, overlay.properties);
    } else if (overlay.type === "image") {
      // For images, use the existing filePath from the overlay spec
      const imageProps = { ...overlay.properties, filePath: overlay.filePath || overlay.properties.filePath };
      await renderImage(ctx, pxW, pxH, imageProps);
    }

    // Write to temp PNG
    const tempName = `_overlay_${newId()}.png`;
    const tempPath = resolve(getUploadsDir(), tempName);
    const buffer = canvas.toBuffer("image/png");
    await writeFile(tempPath, buffer);
    tempFiles.push(tempPath);

    specs.push({
      ...overlay,
      filePath: tempPath,
    });
  }

  return { specs, tempFiles };
}

/** Clean up temporary overlay render files. */
export async function cleanupOverlayFiles(tempFiles: string[]) {
  for (const f of tempFiles) {
    try {
      await unlink(f);
    } catch {
      // Ignore cleanup errors
    }
  }
}

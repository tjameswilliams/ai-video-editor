import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync } from "fs";
import { resolve } from "path";
import { getUploadsDir } from "./config";
import { runFFmpeg } from "./video";
import { chatCompletion } from "./llm";
import { newId } from "./nanoid";
import { spawnProcess } from "./compat";
import { getFfmpegPath } from "./config";

// pdfjs-dist requires browser globals (DOMMatrix, Path2D, ImageData) even for text-only extraction.
// Provide minimal stubs so it can initialize in Node.js / Electron main process without @napi-rs/canvas.
if (typeof globalThis.DOMMatrix === "undefined") {
  // Minimal 6-value DOMMatrix stub - pdfjs uses it for transform calculations during text extraction
  class DOMMatrixStub {
    a: number; b: number; c: number; d: number; e: number; f: number;
    constructor(init?: number[] | string) {
      if (Array.isArray(init) && init.length >= 6) {
        [this.a, this.b, this.c, this.d, this.e, this.f] = init;
      } else {
        this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.e = 0; this.f = 0;
      }
    }
    isIdentity = true;
    is2D = true;
    m11 = 1; m12 = 0; m13 = 0; m14 = 0;
    m21 = 0; m22 = 1; m23 = 0; m24 = 0;
    m31 = 0; m32 = 0; m33 = 1; m34 = 0;
    m41 = 0; m42 = 0; m43 = 0; m44 = 1;
    multiply() { return new DOMMatrixStub(); }
    inverse() { return new DOMMatrixStub(); }
    translate() { return new DOMMatrixStub(); }
    scale() { return new DOMMatrixStub(); }
    rotate() { return new DOMMatrixStub(); }
    transformPoint(p: any) { return p || { x: 0, y: 0, z: 0, w: 1 }; }
    toFloat32Array() { return new Float32Array([this.a, this.b, this.c, this.d, this.e, this.f]); }
    toFloat64Array() { return new Float64Array([this.a, this.b, this.c, this.d, this.e, this.f]); }
    toString() { return `matrix(${this.a},${this.b},${this.c},${this.d},${this.e},${this.f})`; }
    static fromMatrix() { return new DOMMatrixStub(); }
    static fromFloat32Array(a: Float32Array) { return new DOMMatrixStub(Array.from(a)); }
    static fromFloat64Array(a: Float64Array) { return new DOMMatrixStub(Array.from(a)); }
  }
  (globalThis as any).DOMMatrix = DOMMatrixStub;
}

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as any).ImageData = class ImageData {
    width: number; height: number; data: Uint8ClampedArray;
    constructor(w: number, h: number) {
      this.width = w; this.height = h;
      this.data = new Uint8ClampedArray(w * h * 4);
    }
  };
}

if (typeof globalThis.Path2D === "undefined") {
  (globalThis as any).Path2D = class Path2D {
    moveTo() {} lineTo() {} bezierCurveTo() {} quadraticCurveTo() {}
    arc() {} arcTo() {} ellipse() {} rect() {} closePath() {}
  };
}

const MIN_TEXT_PER_PAGE = 20; // characters - below this, page is likely scanned

function getPdfTempDir(): string {
  const dir = resolve(getUploadsDir(), ".pdftmp");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Extract text from a PDF, handling both text-based and scanned documents.
 * Strategy:
 * 1. Try pdfjs-dist text extraction for each page
 * 2. For pages with little/no text (scanned), render to image and OCR via LLM vision
 */
export async function extractPdfText(filePath: string, fileName: string): Promise<string> {
  const pdfBuffer = readFileSync(filePath);
  const uint8 = new Uint8Array(pdfBuffer);

  let doc: any;
  try {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
    doc = await pdfjsLib.getDocument({ data: uint8, useSystemFonts: true }).promise;
  } catch (err) {
    console.error("[pdf] pdfjs-dist failed to load document, falling back to image OCR:", (err as Error).message);
    return await ocrEntirePdf(filePath, fileName);
  }

  const numPages = doc.numPages;
  const pageTexts: string[] = [];
  const scannedPageIndices: number[] = [];

  // Pass 1: Extract text from all pages
  for (let i = 1; i <= numPages; i++) {
    try {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item: any) => item.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();

      if (pageText.length >= MIN_TEXT_PER_PAGE) {
        pageTexts.push(`[Page ${i}]\n${pageText}`);
      } else {
        pageTexts.push(""); // placeholder
        scannedPageIndices.push(i);
      }
    } catch {
      pageTexts.push("");
      scannedPageIndices.push(i);
    }
  }

  // Pass 2: OCR scanned pages via LLM vision
  if (scannedPageIndices.length > 0) {
    console.log(`[pdf] ${scannedPageIndices.length} of ${numPages} pages appear scanned, running vision OCR`);

    // Render scanned pages to images using sips/convert/ffmpeg
    for (const pageIdx of scannedPageIndices) {
      try {
        const imageData = await renderPdfPageToImage(filePath, pageIdx);
        if (imageData) {
          const ocrText = await ocrImageWithVision(imageData, `Page ${pageIdx} of "${fileName}"`);
          pageTexts[pageIdx - 1] = `[Page ${pageIdx}]\n${ocrText}`;
        } else {
          pageTexts[pageIdx - 1] = `[Page ${pageIdx}] (could not render page for OCR)`;
        }
      } catch (err) {
        console.error(`[pdf] OCR failed for page ${pageIdx}:`, (err as Error).message);
        pageTexts[pageIdx - 1] = `[Page ${pageIdx}] (OCR failed)`;
      }
    }
  }

  const fullText = pageTexts.filter(Boolean).join("\n\n");
  if (fullText.length < 50) {
    return `[PDF document: "${fileName}" - could not extract meaningful text from ${numPages} pages.]`;
  }

  return fullText;
}

/**
 * Render a single PDF page to a JPEG image buffer.
 * Tries multiple approaches: sips (macOS), pdftoppm (poppler), convert (ImageMagick).
 */
async function renderPdfPageToImage(pdfPath: string, pageNumber: number): Promise<Buffer | null> {
  const tempDir = getPdfTempDir();
  const outputPath = resolve(tempDir, `page_${newId()}.jpg`);

  // On macOS, sips ships with the OS - try it first for page 1 so a stock
  // machine needs no installs at all (sips can only render a PDF's first
  // page, so later pages still need poppler/ImageMagick).
  if (process.platform === "darwin" && pageNumber === 1) {
    try {
      const proc = spawnProcess("sips", [
        "-s", "format", "jpeg",
        "-s", "formatOptions", "85",
        pdfPath,
        "--out", outputPath,
      ]);
      await proc.exited;
      if (existsSync(outputPath)) {
        const data = readFileSync(outputPath);
        try { unlinkSync(outputPath); } catch {}
        return data;
      }
    } catch {}
  }

  // Try pdftoppm (poppler-utils) - most reliable
  try {
    const proc = spawnProcess("pdftoppm", [
      "-jpeg", "-r", "150",
      "-f", String(pageNumber), "-l", String(pageNumber),
      "-singlefile",
      pdfPath, outputPath.replace(/\.jpg$/, ""),
    ]);
    await proc.exited;
    const jpgPath = outputPath.replace(/\.jpg$/, ".jpg");
    if (existsSync(jpgPath)) {
      const data = readFileSync(jpgPath);
      try { unlinkSync(jpgPath); } catch {}
      return data;
    }
  } catch {}

  // Try convert (ImageMagick/GraphicsMagick)
  try {
    const proc = spawnProcess("convert", [
      "-density", "150",
      `${pdfPath}[${pageNumber - 1}]`,
      "-quality", "85",
      outputPath,
    ]);
    await proc.exited;
    if (existsSync(outputPath)) {
      const data = readFileSync(outputPath);
      try { unlinkSync(outputPath); } catch {}
      return data;
    }
  } catch {}

  // Try sips (macOS) - only works for single-page PDFs
  try {
    const proc = spawnProcess("sips", [
      "-s", "format", "jpeg",
      "-s", "formatOptions", "85",
      pdfPath,
      "--out", outputPath,
    ]);
    await proc.exited;
    if (existsSync(outputPath)) {
      const data = readFileSync(outputPath);
      try { unlinkSync(outputPath); } catch {}
      return data;
    }
  } catch {}

  console.warn(`[pdf] Could not render page ${pageNumber} to image - install poppler-utils (pdftoppm) for best results`);
  return null;
}

/**
 * OCR an image using the vision LLM.
 */
async function ocrImageWithVision(imageBuffer: Buffer, context: string): Promise<string> {
  const base64 = imageBuffer.toString("base64");
  const dataUrl = `data:image/jpeg;base64,${base64}`;

  const result = await chatCompletion([
    {
      role: "system",
      content: "You are an OCR assistant. Extract ALL text from the provided document image exactly as it appears. Preserve the structure (headings, paragraphs, lists, tables). Do not summarize or interpret - output the raw text content.",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Extract all text from this document page (${context}). Output the text exactly as written, preserving structure.`,
        },
        {
          type: "image_url",
          image_url: { url: dataUrl },
        },
      ],
    },
  ]);

  return result?.choices?.[0]?.message?.content || "(no text extracted)";
}

/**
 * Fallback: OCR an entire PDF by rendering all pages to images.
 */
async function ocrEntirePdf(filePath: string, fileName: string): Promise<string> {
  // Try to determine page count via ffprobe or just try rendering pages
  const pages: string[] = [];
  for (let i = 1; i <= 50; i++) { // cap at 50 pages
    const imageData = await renderPdfPageToImage(filePath, i);
    if (!imageData) break;
    try {
      const text = await ocrImageWithVision(imageData, `Page ${i} of "${fileName}"`);
      pages.push(`[Page ${i}]\n${text}`);
    } catch {
      pages.push(`[Page ${i}] (OCR failed)`);
    }
  }

  if (pages.length === 0) {
    return `[PDF document: "${fileName}" - could not extract text. Install poppler-utils for scanned PDF support, or share the content as text.]`;
  }

  return pages.join("\n\n");
}

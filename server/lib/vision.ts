import { readFileSync } from "fs";
import { chatCompletion } from "./llm";
import { db, schema } from "../db/client";

export async function getVisionConfig(): Promise<{ model: string; apiBaseUrl?: string; apiKey?: string }> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  return {
    model: map.visionModel || map.model || "llama3.2",
    apiBaseUrl: map.visionApiBaseUrl || undefined,
    apiKey: map.visionApiKey || undefined,
  };
}

/**
 * Send a frame image to the vision LLM and get a description + tags.
 */
export async function describeFrame(
  frameFilePath: string,
  context?: string,
): Promise<{ description: string; tags: string[] }> {
  // Read frame and base64 encode
  const imageBuffer = readFileSync(frameFilePath);
  const base64 = imageBuffer.toString("base64");
  const mimeType = frameFilePath.endsWith(".png") ? "image/png" : "image/jpeg";
  const dataUrl = `data:${mimeType};base64,${base64}`;

  const contextHint = context ? `\nContext: ${context}` : "";

  const visionConfig = await getVisionConfig();
  const result = await chatCompletion([
    {
      role: "system",
      content: "You are a video frame analyzer. Describe what you see concisely.",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Describe this video frame in 1-2 sentences. Include: setting/location, people (if any), main action or subject, notable objects, mood/lighting. Then list 3-5 keyword tags separated by commas on a new line starting with "Tags: ".${contextHint}`,
        },
        {
          type: "image_url",
          image_url: { url: dataUrl },
        },
      ],
    },
  ], undefined, visionConfig);

  const responseText: string = result?.choices?.[0]?.message?.content || "";

  // Parse description and tags
  const lines = responseText.split("\n").filter((l: string) => l.trim());
  let description = "";
  let tags: string[] = [];

  for (const line of lines) {
    if (line.toLowerCase().startsWith("tags:")) {
      tags = line.slice(5).split(",").map((t: string) => t.trim()).filter(Boolean);
    } else if (!description) {
      description = line.trim();
    } else {
      description += " " + line.trim();
    }
  }

  // Clean up description — remove any tags line that got mixed in
  description = description.replace(/tags:.*$/i, "").trim();

  if (tags.length === 0) {
    // Try to extract some keywords from the description
    tags = description.split(/\s+/).filter((w: string) => w.length > 4).slice(0, 5);
  }

  return { description: description || "No description available", tags };
}

export interface LocatedBBox {
  /** Center x as a percentage of frame width (0-100). */
  x: number;
  /** Center y as a percentage of frame height (0-100). */
  y: number;
  /** Bounding box width as a percentage of frame width (0-100). */
  width: number;
  /** Bounding box height as a percentage of frame height (0-100). */
  height: number;
  confidence: "high" | "medium" | "low";
  reasoning: string;
}

function clampPct(n: unknown, fallback: number): number {
  const v = typeof n === "number" && Number.isFinite(n) ? n : fallback;
  return Math.max(0, Math.min(100, v));
}

function parseLocateResponse(text: string): LocatedBBox {
  // Vision models often wrap JSON in markdown fences or prose — hunt for the
  // first {...} block and parse that. On any failure return a conservative
  // center guess so callers never throw.
  const match = text.match(/\{[\s\S]*?\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      const conf = obj.confidence === "high" || obj.confidence === "medium" || obj.confidence === "low"
        ? obj.confidence
        : "low";
      return {
        x: clampPct(obj.x, 50),
        y: clampPct(obj.y, 50),
        width: clampPct(obj.width, 20),
        height: clampPct(obj.height, 20),
        confidence: conf,
        reasoning: typeof obj.reasoning === "string" ? obj.reasoning : "",
      };
    } catch {
      // fall through
    }
  }
  return { x: 50, y: 50, width: 20, height: 20, confidence: "low", reasoning: "parse_error" };
}

/**
 * Locate a described target in a single frame. Returns center + bounding-box
 * percentages so the caller can place a circle/callout over the item. No
 * tracking — this is a one-shot per (frame, description).
 */
export async function locateInFrame(
  frameFilePath: string,
  target: string,
  frameSize?: { width: number; height: number },
): Promise<LocatedBBox> {
  const imageBuffer = readFileSync(frameFilePath);
  const base64 = imageBuffer.toString("base64");
  const mimeType = frameFilePath.endsWith(".png") ? "image/png" : "image/jpeg";
  const dataUrl = `data:${mimeType};base64,${base64}`;

  const sizeHint = frameSize
    ? `Image resolution: ${frameSize.width}x${frameSize.height}.`
    : "";

  const systemPrompt = [
    "You are a video-frame annotator.",
    "Return ONLY a JSON object on a single line, no prose, no markdown fences.",
    "Schema:",
    '{"x":<0-100>,"y":<0-100>,"width":<0-100>,"height":<0-100>,"confidence":"high|medium|low","reasoning":"..."}',
    "x,y = CENTER of the target as percent of frame width/height.",
    "width/height = tight bounding box of the target as percent of frame size.",
    'If the target is not visible, use confidence:"low" and guess the most likely region.',
  ].join("\n");

  const visionConfig = await getVisionConfig();
  const result = await chatCompletion(
    [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: [
          { type: "text", text: `${sizeHint} Target to annotate: "${target}". Respond with the JSON only.` },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      },
    ],
    undefined,
    visionConfig,
  );

  const responseText: string = result?.choices?.[0]?.message?.content || "";
  return parseLocateResponse(responseText);
}

/**
 * Describe an uploaded image for chat context.
 * Returns a text description the main LLM can use even without vision.
 */
export async function describeImage(
  filePath: string,
  fileName: string,
): Promise<string> {
  const visionConfig = await getVisionConfig();
  const imageBuffer = readFileSync(filePath);
  const base64 = imageBuffer.toString("base64");
  const ext = filePath.split(".").pop()?.toLowerCase() || "png";
  const mimeType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
  const dataUrl = `data:${mimeType};base64,${base64}`;

  const result = await chatCompletion([
    {
      role: "system",
      content: "Describe this image concisely in 2-3 sentences. Focus on: subject, setting, colors, composition, notable details. Be specific and factual.",
    },
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: dataUrl } },
        { type: "text", text: `Describe this image ("${fileName}").` },
      ],
    },
  ], undefined, visionConfig);

  return result?.choices?.[0]?.message?.content || "Could not describe image";
}

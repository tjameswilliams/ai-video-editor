import { readFileSync } from "fs";
import { chatCompletion, getLLMConfig } from "./llm";
import { db, schema } from "../db/client";

async function getVisionModel(): Promise<string> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;
  // Use visionModel setting if available, otherwise fall back to main model
  return map.visionModel || map.model || "llama3.2";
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
  ]);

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

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inArray } from "drizzle-orm";
import { debugExport } from "./debugLog";
import { db, schema } from "../db/client";
import { getUploadsDir } from "./config";
import { chatCompletion } from "./llm";

export interface CustomToolConfig {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  name: string;
  description: string;
}

const VALID_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

/**
 * Read the user-authored tool plugin config from settings. Returns null when
 * any required field (URL, key, model, name, description) is blank - the
 * tool is disabled in that case. Falls back to the main LLM provider only
 * for URL/key (mirroring vision/authoring), but still requires a model and
 * the user-defined name + description to be present, since those are what
 * make this a distinct tool.
 *
 * The name is sanitized to a function-name-safe identifier; if the user
 * supplies something the LLM API won't accept, we drop the tool rather
 * than risk a 400 from the provider.
 */
export async function getCustomToolConfig(): Promise<CustomToolConfig | null> {
  const rows = await db.select().from(schema.settings);
  const map: Record<string, string> = {};
  for (const row of rows) map[row.key] = row.value;

  const name = (map.customToolName || "").trim();
  const description = (map.customToolDescription || "").trim();
  const model = (map.customToolModel || "").trim();
  const apiBaseUrl = (map.customToolApiBaseUrl || map.apiBaseUrl || "").trim();
  const apiKey = (map.customToolApiKey || map.apiKey || "").trim();

  if (!name || !description || !model || !apiBaseUrl) return null;
  if (!VALID_NAME.test(name)) return null;

  return { apiBaseUrl, apiKey, model, name, description };
}

export interface CustomToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function buildCustomToolDefinition(config: CustomToolConfig): CustomToolDefinition {
  return {
    type: "function",
    function: {
      name: config.name,
      description: config.description,
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "The instruction or question to send to this tool. Include all context the tool needs to act - it does not see the main conversation.",
          },
          image_asset_ids: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional. Asset IDs of project images to send alongside the prompt. Only works if the configured endpoint/model supports vision.",
          },
        },
        required: ["prompt"],
      },
    },
  };
}

const IMAGE_EXT_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

interface AssetRow {
  id: string;
  type: string;
  filePath: string;
}

async function loadImageDataUrls(assetIds: string[]): Promise<string[]> {
  if (assetIds.length === 0) return [];
  const rows = (await db
    .select({ id: schema.assets.id, type: schema.assets.type, filePath: schema.assets.filePath })
    .from(schema.assets)
    .where(inArray(schema.assets.id, assetIds))) as AssetRow[];
  const byId = new Map<string, AssetRow>();
  for (const row of rows) byId.set(row.id, row);
  const uploadsDir = getUploadsDir();
  const urls: string[] = [];
  for (const id of assetIds) {
    const row = byId.get(id);
    if (!row || row.type !== "image") continue;
    const ext = row.filePath.split(".").pop()?.toLowerCase() || "png";
    const mime = IMAGE_EXT_MIME[ext] || "image/png";
    try {
      const buf = readFileSync(resolve(uploadsDir, row.filePath));
      urls.push(`data:${mime};base64,${buf.toString("base64")}`);
    } catch {
      // Skip unreadable assets rather than failing the whole call.
    }
  }
  return urls;
}

export type CustomToolUserContent =
  | string
  | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;

export interface CustomToolMessage {
  role: "system" | "user";
  content: CustomToolUserContent;
}

/**
 * Pure builder used by both executeCustomTool and its unit test, so the wire
 * shape that gets handed to chatCompletion is verifiable without spinning up
 * the LLM client. When images are present, the user message becomes a
 * multimodal content array (image_url parts followed by the prompt text);
 * otherwise it's a plain string.
 */
export function buildCustomToolMessages(
  systemPrompt: string,
  prompt: string,
  imageDataUrls: string[],
): CustomToolMessage[] {
  const userContent: CustomToolUserContent = imageDataUrls.length > 0
    ? [
        ...imageDataUrls.map((url) => ({ type: "image_url" as const, image_url: { url } })),
        { type: "text" as const, text: prompt },
      ]
    : prompt;
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userContent },
  ];
}

/**
 * Invoke the user-authored tool. The user's description doubles as the
 * sub-LLM's system prompt; the main agent supplies the user-facing prompt
 * via the `prompt` argument. Returns the raw text the sub-LLM produced so
 * the main agent can incorporate it into its reply.
 */
export async function executeCustomTool(
  args: Record<string, unknown>,
  config: CustomToolConfig,
): Promise<{ success: boolean; result: unknown }> {
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!prompt.trim()) {
    return { success: false, result: "custom tool requires a non-empty 'prompt' argument" };
  }

  const rawIds = Array.isArray(args.image_asset_ids) ? args.image_asset_ids : [];
  const imageAssetIds = rawIds.filter((v): v is string => typeof v === "string" && v.length > 0);
  const imageDataUrls = await loadImageDataUrls(imageAssetIds);

  const totalImageBytes = imageDataUrls.reduce((sum, url) => sum + url.length, 0);
  debugExport(
    `[custom-tool] name=${config.name} model=${config.model} endpoint=${config.apiBaseUrl} ` +
    `requested_images=${imageAssetIds.length} resolved_images=${imageDataUrls.length} ` +
    `image_payload_bytes=${totalImageBytes} prompt_chars=${prompt.length}`,
  );

  const messages = buildCustomToolMessages(config.description, prompt, imageDataUrls);

  try {
    const response = await chatCompletion(
      messages,
      undefined,
      {
        model: config.model,
        apiBaseUrl: config.apiBaseUrl,
        apiKey: config.apiKey,
      },
    );
    const text =
      (response as { choices?: Array<{ message?: { content?: string } }> })
        ?.choices?.[0]?.message?.content || "";
    return { success: true, result: text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { success: false, result: `custom tool failed: ${message}` };
  }
}

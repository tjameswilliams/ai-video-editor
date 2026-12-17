import { resolve } from "path";
import { readFileSync, existsSync } from "fs";
import { getUploadsDir } from "../lib/config";
import { describeImageCached, describeImageDataUrl } from "../lib/vision";
import { prepareImageForVision } from "../lib/imageForVision";
import { estimateTokens } from "../lib/llm";
import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";

/** Process message attachments into LLM-compatible content parts */
export async function processAttachments(
  message: { role: string; content: string; attachments?: Array<{ url: string; name: string; type: string }> }
): Promise<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }> {
  if (!message.attachments || message.attachments.length === 0) {
    return { role: message.role, content: message.content };
  }

  const contentParts: Array<{ type: string; text?: string; image_url?: { url: string } }> = [];

  // Add the text content first
  if (message.content && message.content !== "(attached files)") {
    contentParts.push({ type: "text", text: message.content });
  }

  for (const att of message.attachments) {
    const filename = att.url.replace("/api/uploads/", "");
    const filePath = resolve(getUploadsDir(), filename);

    if (att.type.startsWith("image/")) {
      // Include resized base64 image for vision-capable LLMs (OpenAI, etc.)
      if (existsSync(filePath)) {
        try {
          const prepared = await prepareImageForVision(filePath, att.type);
          if (prepared) {
            const base64 = prepared.data.toString("base64");
            console.log(`[chat] Attaching image "${att.name}" (${(prepared.data.length / 1024).toFixed(0)}KB, ${prepared.mediaType}) as vision content`);
            contentParts.push({
              type: "image_url",
              image_url: { url: `data:${prepared.mediaType};base64,${base64}` },
            });
          } else {
            console.warn(`[chat] Skipping "${att.name}" (${att.type}) - not a format the vision API accepts and it could not be converted`);
            contentParts.push({
              type: "text",
              text: `[Attached image "${att.name}" (${att.type}) could not be converted to a format the model can see. Supported formats: PNG, JPEG, GIF, WebP, SVG.]`,
            });
          }
        } catch (err) {
          console.error(`[chat] Failed to prepare image "${att.name}":`, (err as Error).message);
          contentParts.push({
            type: "text",
            text: `[Attached image "${att.name}" could not be read: ${(err as Error).message}]`,
          });
        }
      } else {
        console.warn(`[chat] Image file not found: ${filePath}`);
      }
      // Always include a text reference so the AI can use the path in tool
      // calls. It also states that the image is a project asset carrying a
      // stored vision description - without that, an agent whose model has no
      // vision (or that is planning several turns later) concludes it has
      // nothing to go on and asks the user to describe images they just sent.
      contentParts.push({
        type: "text",
        text: `[Attached image: "${att.name}" - available at ${att.url}. Use this path as start_frame for generate_video, input_image for generate_image, or an entry in reference_images. ` +
          `It is also a project asset: it was analyzed by the vision model on upload, so list_assets / get_asset_info will give you a description of what it shows, and view_image loads its actual pixels. Look those up rather than asking the user what the image contains.]`,
      });
    } else {
      // For documents: read text content and inject it
      if (existsSync(filePath)) {
        const ext = filename.split(".").pop()?.toLowerCase() || "";
        let textContent = "";

        if (["txt", "md", "csv", "json", "xml", "html", "css", "js", "ts", "py", "sh"].includes(ext)) {
          textContent = readFileSync(filePath, "utf-8");
        } else if (ext === "pdf") {
          try {
            const { extractPdfText } = await import("../lib/pdfExtractor");
            textContent = await extractPdfText(filePath, att.name);
          } catch (err) {
            console.error("[chat] PDF parse error:", (err as Error).message);
            textContent = `[PDF document: "${att.name}" - PDF parsing failed: ${(err as Error).message}. Ask the user to share key content as text.]`;
          }
        } else {
          textContent = `[Attached file: "${att.name}" (${att.type})]`;
        }

        if (textContent) {
          contentParts.push({
            type: "text",
            text: `--- Attached document: ${att.name} ---\n${textContent}\n--- End of document ---`,
          });
        }
      }
    }
  }

  if (contentParts.length === 0) {
    return { role: message.role, content: message.content };
  }

  // If only text parts, can simplify to string
  const hasImages = contentParts.some((p) => p.type === "image_url");
  if (!hasImages) {
    return { role: message.role, content: contentParts.map((p) => p.text || "").join("\n") };
  }

  return { role: message.role, content: contentParts };
}

export function estimateFullContextUsage(
  conversation: Array<{ role: string; content: string }>,
  toolsJson: string
): number {
  const convTokens = estimateTokens(conversation.map((m) => m.content).join("\n"));
  const toolTokens = estimateTokens(toolsJson);
  return convTokens + toolTokens;
}

export function compactToolResults(
  conversation: Array<{
    role: string;
    content: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }>,
  keepRecent: number = 4
): void {
  const toolIndices: number[] = [];
  for (let i = 0; i < conversation.length; i++) {
    if (conversation[i].role === "tool") toolIndices.push(i);
  }
  const toCompact = toolIndices.slice(0, Math.max(0, toolIndices.length - keepRecent));
  for (const idx of toCompact) {
    const msg = conversation[idx];
    try {
      const parsed = JSON.parse(msg.content);
      msg.content = parsed.success
        ? `{"success":true,"result":"(completed)"}`
        : `{"success":false,"result":"(failed)"}`;
    } catch {}
  }
}

/**
 * Check if a plan still has incomplete steps (pending or in_progress).
 * Returns true if the plan exists and has remaining work.
 */
export async function isPlanStillRunning(planId: string): Promise<boolean> {
  try {
    const [freshPlan] = await db.select().from(schema.plans)
      .where(eq(schema.plans.id, planId));
    if (freshPlan && (freshPlan.status === "executing" || freshPlan.status === "approved")) {
      const steps = JSON.parse(freshPlan.steps);
      return steps.some(
        (s: any) => s.status === "pending" || s.status === "in_progress"
      );
    }
  } catch {}
  return false;
}

/**
 * Strip image_url content parts from a conversation by describing them via
 * a vision model, then collapsing array content to plain text strings.
 * Mutates the conversation array in place and returns it.
 */
export async function stripImageContentWithVisionFallback(
  conversation: Array<{
    role: string;
    content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
    tool_call_id?: string;
  }>,
  uploadsDir: string
): Promise<typeof conversation> {
  for (const msg of conversation as any[]) {
    if (!Array.isArray(msg.content)) continue;
    const imageParts = msg.content.filter((p: any) => p.type === "image_url");
    if (imageParts.length === 0) continue;

    // Describe each image via the vision model
    for (const imgPart of imageParts) {
      const dataUrl: string = imgPart.image_url?.url || "";
      // Find the matching text reference to get the filename
      const textRef = msg.content.find((p: any) =>
        p.type === "text" && p.text?.includes("[Attached image:")
      );
      const nameMatch = textRef?.text?.match(/\[Attached image: "([^"]+)"/);
      const imgName = nameMatch?.[1] || "image";
      const urlMatch = textRef?.text?.match(/available at ([^\s.]+)/);
      const imgUrl = urlMatch?.[1] || "";
      const filename = imgUrl.replace("/api/uploads/", "");
      const imgPath = filename ? resolve(uploadsDir, filename) : "";

      let description = "";
      if (imgPath && existsSync(imgPath)) {
        try {
          description = await describeImageCached(imgPath, filename, imgName);
          console.log(`[chat] Vision described "${imgName}": ${description.slice(0, 80)}...`);
        } catch (vErr) {
          console.warn(`[chat] Vision describe failed for "${imgName}":`, (vErr as Error).message);
        }
      } else if (dataUrl.startsWith("data:")) {
        // No upload on disk to hand to the vision model - this image came from
        // a tool (view_image) as an inline data URL. Describe it directly so a
        // configured vision model still covers for the text-only chat model.
        try {
          description = await describeImageDataUrl(dataUrl, imgName);
          console.log(`[chat] Vision described inline image "${imgName}": ${description.slice(0, 80)}...`);
        } catch (vErr) {
          console.warn(`[chat] Vision describe failed for inline image "${imgName}":`, (vErr as Error).message);
        }
      }

      // Replace the image_url part with a text description. When the vision
      // model produced nothing (none configured, or it shares the same
      // non-vision model that just rejected the image), leave a visible note
      // rather than silently dropping the image - otherwise the assistant
      // answers as if no image was sent. The "[Attached image: …]" path
      // reference added alongside each image stays intact for tool calls.
      const idx = msg.content.indexOf(imgPart);
      if (idx !== -1) {
        msg.content[idx] = description
          ? { type: "text", text: `[Visual description of "${imgName}" (vision-model analysis of the actual image - treat this as seeing it): ${description}]` }
          : { type: "text", text: `[Image "${imgName}" could not be analyzed - the current model has no vision support and no separate vision model is configured. Configure a vision model in Settings to let the assistant see images.]` };
      }
    }

    // Collapse to string since no more image_url parts
    const textParts = msg.content.filter((p: any) => p.type === "text");
    msg.content = textParts.map((p: any) => p.text || "").join("\n");
  }

  return conversation;
}

/**
 * Detect if the LLM described a tool action in text without actually calling the tool.
 * Returns a nudge prompt if narration is detected, or null if the response looks fine.
 */
export function detectToolNarration(
  content: string,
  availableToolNames: string[],
): string | null {
  if (!content || content.length < 20) return null;

  // Patterns that indicate the LLM is narrating instead of acting
  const narrationPatterns = [
    /\b(?:I'll|I will|Let me|I'm going to|I can|I would)\b.*\b(?:use|call|run|execute|invoke)\b/i,
    /\b(?:I'll|I will|Let me|I'm going to)\b.*\b(?:add|create|delete|remove|split|trim|move|set|generate|extract|rename|mute|hide|export)\b/i,
    /\bhere'?s (?:what|how) I (?:would|will|can)\b/i,
    /\bI (?:would |will |can )(?:recommend|suggest) (?:using|calling)\b/i,
  ];

  const hasNarration = narrationPatterns.some((p) => p.test(content));
  if (!hasNarration) return null;

  // Check if the text mentions a specific tool name
  const mentionedTool = availableToolNames.find((name) => {
    const readable = name.replace(/_/g, "[_ ]?");
    return new RegExp(`\\b${readable}\\b`, "i").test(content);
  });

  // Check for action verbs that map to tools
  const actionVerbs = /\b(?:trim|split|add|delete|remove|move|rename|mute|unmute|hide|show|generate|export|create)\b/i;
  const hasActionVerb = actionVerbs.test(content);

  if (mentionedTool || hasActionVerb) {
    return "You described what you would do but didn't call the tool. Please execute the action now by calling the appropriate tool function.";
  }

  return null;
}

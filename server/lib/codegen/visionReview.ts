/**
 * Post-render vision review: the smoke render confirms a component doesn't
 * crash, but not that it looks like what the user asked for. After a
 * successful smoke render we optionally show the output frame to the vision
 * LLM along with the brief and ask, bluntly, whether it matches.
 *
 * The review is strict by prompt - approve if the render is a plausible
 * match, only flag for specific, fixable issues. We cap at one revision
 * triggered by vision to avoid subjective ping-pong.
 */

import { readFileSync } from "fs";
import { chatCompletion } from "../llm";
import { getVisionConfig } from "../vision";

export interface VisionReviewResult {
  looksGood: boolean;
  /** Concrete critique when looksGood is false - fed back into authoring. */
  critique?: string;
  /** Raw model output for debugging; never shown to the user. */
  raw?: string;
}

const SYSTEM = [
  "You are a design reviewer for motion-graphic components.",
  "You see ONE frame from the middle of an animation the LLM generated for a brief.",
  "Decide whether the render plausibly matches the brief. Be generous:",
  "approve unless something is clearly broken (missing text, unreadable layout,",
  "content that contradicts the brief). Subjective style choices are fine.",
  "",
  "Return ONE line of JSON. No prose, no markdown fences.",
  "Schema: {\"looksGood\":true|false,\"critique\":\"...\"}",
  "- If looksGood is true, critique must be empty string.",
  "- If looksGood is false, critique must be SPECIFIC and ACTIONABLE - tell",
  "  the author exactly what to change in the next attempt.",
].join("\n");

export async function reviewComponentRender(
  framePath: string,
  brief: string,
): Promise<VisionReviewResult> {
  let dataUrl: string;
  try {
    const buf = readFileSync(framePath);
    const mime = framePath.endsWith(".png") ? "image/png" : "image/jpeg";
    dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
  } catch (err) {
    // If the frame's gone we can't review - treat as pass so the loop
    // doesn't wedge on a missing-file error.
    return {
      looksGood: true,
      raw: `frame_read_error: ${(err as Error).message}`,
    };
  }

  const visionConfig = await getVisionConfig();
  let raw: string;
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: SYSTEM },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Brief: ${brief}\n\nReview the render below and respond with the JSON only.`,
            },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      undefined,
      visionConfig,
    );
    raw = resp?.choices?.[0]?.message?.content || "";
  } catch (err) {
    // Vision call failed (no API key, network, model doesn't support
    // images). Don't block the author - pass through.
    return {
      looksGood: true,
      raw: `vision_call_error: ${(err as Error).message}`,
    };
  }

  const parsed = parseReview(raw);
  return { ...parsed, raw };
}

/**
 * Exposed for unit tests. Not part of the public surface - call
 * reviewComponentRender instead.
 */
export function parseReview(text: string): Pick<VisionReviewResult, "looksGood" | "critique"> {
  const match = text.match(/\{[\s\S]*?\}/);
  if (!match) return { looksGood: true };
  try {
    const obj = JSON.parse(match[0]);
    // Default to pass when the field is absent - we don't know what the
    // model thinks, so don't burn a retry on an unparseable signal.
    const explicitFail = obj.looksGood === false || obj.looksGood === "false";
    const critique =
      typeof obj.critique === "string" && obj.critique.trim() ? obj.critique.trim() : undefined;
    // If the model says looksGood=false but gives no critique, treat as
    // pass - unactionable feedback helps no one.
    if (!explicitFail) return { looksGood: true };
    if (!critique) return { looksGood: true };
    return { looksGood: false, critique };
  } catch {
    return { looksGood: true };
  }
}

/**
 * Orchestration for authoring a custom Remotion component:
 *   generate (LLM) → validate → compile → smoke-render → (retry).
 *
 * Retries re-prompt the model with the prior source + explicit failure
 * reasons so it can patch instead of hallucinating a replacement.
 */

import { resolve } from "path";
import { tmpdir } from "os";
import { writeFile } from "fs/promises";
import { createHash } from "crypto";
import { chatCompletion, getAuthoringLLMConfig } from "../llm";
import { validateComponentSource } from "./validate";
import { compileCustomComponent, removeCustomComponent } from "./compile";
import { smokeRenderCustomComponent } from "./smokeRender";
import { reviewComponentRender } from "./visionReview";
import {
  COMPONENT_AUTHORING_SYSTEM,
  buildAuthoringUserMessage,
  extractCodeBlock,
  type ComponentAuthoringContext,
} from "./prompt";

export interface AuthorRequest {
  brief: string;
  durationSeconds: number;
  styleHints?: string;
  maxAttempts?: number;
  /**
   * After smoke render, show the output frame to the vision LLM and let it
   * request one revision if the render doesn't match the brief. Off by
   * default because it roughly doubles token cost on every successful run.
   */
  useVisionReview?: boolean;
}

export interface AuthorAttempt {
  attempt: number;
  stage: "generate" | "validate" | "compile" | "smoke" | "vision" | "success";
  ok: boolean;
  source?: string;
  errors?: string[];
  componentId?: string;
  /** Populated on the vision stage — the critique that triggered revision. */
  critique?: string;
}

export interface AuthorResult {
  ok: boolean;
  componentId?: string;
  attempts: AuthorAttempt[];
  /** Present when all attempts failed — the reasons from the last try. */
  lastErrors?: string[];
}

/**
 * Run the full authoring loop. Returns a componentId when a validated,
 * compiled, smoke-rendered component is ready for use in an overlay.
 */
export async function authorCustomComponent(
  req: AuthorRequest,
): Promise<AuthorResult> {
  const maxAttempts = Math.max(1, Math.min(5, req.maxAttempts ?? 3));
  const attempts: AuthorAttempt[] = [];

  let previousFailure: ComponentAuthoringContext["previousFailure"] | undefined;
  // Vision review is expensive and subjective — budget one revision
  // triggered by it, ever. After that we accept whatever renders cleanly.
  let visionRevisionsUsed = 0;

  // Resolve the authoring LLM once per request — same model/provider for
  // every retry so the feedback loop is consistent. Falls through to the
  // main LLM config when no override is set.
  const authoringCfg = await getAuthoringLLMConfig();
  console.log(
    `[codegen] using model=${authoringCfg.model}` +
      (authoringCfg.apiBaseUrl ? ` baseUrl=${authoringCfg.apiBaseUrl}` : " (main baseUrl)"),
  );

  for (let i = 1; i <= maxAttempts; i++) {
    const ctx: ComponentAuthoringContext = {
      brief: req.brief,
      durationSeconds: req.durationSeconds,
      styleHints: req.styleHints,
      previousFailure,
    };

    console.log(
      `[codegen] attempt ${i}/${maxAttempts} generate brief="${req.brief.slice(0, 60)}" retry=${previousFailure ? "yes" : "no"}`,
    );

    // --- generate --------------------------------------------------
    // Instead of asking the model for a fenced ```tsx block and stripping
    // it, force the response into a single function call whose `source`
    // argument is the component. Two wins:
    //   1. Kimi-k2.6 skips the reasoning_content block in forced-tool mode
    //      — its chain-of-thought was previously burning minutes before
    //      any code came out.
    //   2. The output shape is schema-enforced: no preamble, no markdown
    //      fences, no trailing explanation.
    let raw: string;
    const genT0 = Date.now();
    try {
      const resp = await chatCompletion(
        [
          { role: "system", content: COMPONENT_AUTHORING_SYSTEM },
          { role: "user", content: buildAuthoringUserMessage(ctx) },
        ],
        [SUBMIT_COMPONENT_TOOL],
        {
          model: authoringCfg.model,
          apiBaseUrl: authoringCfg.apiBaseUrl,
          apiKey: authoringCfg.apiKey,
          disableThinking: true,
          // "auto" is the only tool_choice Moonshot's thinking models
          // accept — both `{type:"function",...}` and `"required"` 400 with
          // "incompatible with thinking enabled". With auto + a strong
          // system-prompt directive ("Respond by calling submit_component
          // — never as plain text"), the model usually still calls the
          // tool. extractSourceFromToolCall ?? extractCodeBlock(content)
          // below handles either outcome.
          toolChoice: "auto",
        },
      );
      raw = extractSourceFromToolCall(resp) ?? resp?.choices?.[0]?.message?.content ?? "";
      const elapsed = Date.now() - genT0;
      const usedToolCall = extractSourceFromToolCall(resp) !== null;
      console.log(
        `[codegen] attempt ${i} generate ok in ${elapsed}ms content=${raw.length}ch via=${usedToolCall ? "tool_call" : "content"}`,
      );
    } catch (err) {
      const ms = Date.now() - genT0;
      console.warn(
        `[codegen] attempt ${i} generate FAILED after ${ms}ms: ${(err as Error).message}`,
      );
      attempts.push({
        attempt: i,
        stage: "generate",
        ok: false,
        errors: [(err as Error).message],
      });
      return { ok: false, attempts, lastErrors: [(err as Error).message] };
    }

    const source = extractCodeBlock(raw);
    if (!source) {
      const errors = ["model returned no code"];
      attempts.push({ attempt: i, stage: "generate", ok: false, errors });
      previousFailure = { source: raw, errors };
      continue;
    }

    // --- validate --------------------------------------------------
    console.log(`[codegen] attempt ${i} validate starting source=${source.length}ch...`);
    const valT0 = Date.now();
    const v = await validateComponentSource(source);
    console.log(
      `[codegen] attempt ${i} validate ${v.ok ? "ok" : "FAIL"} in ${Date.now() - valT0}ms${v.ok ? "" : ` errors=${v.errors.length}`}`,
    );
    if (!v.ok) {
      // Print every validation error and dump the source to disk so the
      // failure mode is inspectable without rerunning. Path includes the
      // attempt index + content hash so retries don't overwrite each other.
      const dumpPath = await dumpFailedSource(source, "validate", i);
      for (const e of v.errors) {
        console.warn(`[codegen]   validate error: ${e}`);
      }
      console.warn(`[codegen] failed source written to ${dumpPath}`);
      attempts.push({
        attempt: i,
        stage: "validate",
        ok: false,
        source,
        errors: v.errors,
      });
      previousFailure = { source, errors: v.errors };
      continue;
    }

    // --- compile ---------------------------------------------------
    console.log(`[codegen] attempt ${i} compile starting...`);
    let componentId: string;
    const compT0 = Date.now();
    try {
      const compiled = await compileCustomComponent(source, {
        brief: req.brief,
        createdAt: new Date().toISOString(),
      });
      componentId = compiled.componentId;
      console.log(
        `[codegen] attempt ${i} compile ok in ${Date.now() - compT0}ms componentId=${componentId}`,
      );
    } catch (err) {
      console.warn(
        `[codegen] attempt ${i} compile FAILED after ${Date.now() - compT0}ms: ${(err as Error).message}`,
      );
      const errors = [`compile failed: ${(err as Error).message}`];
      attempts.push({ attempt: i, stage: "compile", ok: false, source, errors });
      previousFailure = { source, errors };
      continue;
    }

    // --- smoke render ---------------------------------------------
    console.log(`[codegen] attempt ${i} smoke render starting...`);
    const smokeT0 = Date.now();
    const smoke = await smokeRenderCustomComponent(componentId);
    console.log(
      `[codegen] attempt ${i} smoke ${smoke.ok ? "ok" : "FAIL"} in ${Date.now() - smokeT0}ms`,
    );
    if (!smoke.ok) {
      const dumpPath = await dumpFailedSource(source, "smoke", i);
      console.warn(`[codegen]   smoke error: ${smoke.error ?? "unknown"}`);
      console.warn(`[codegen] failed source written to ${dumpPath}`);
    }
    if (!smoke.ok) {
      const errors = [
        `runtime render failed: ${smoke.error ?? "unknown error"}`,
      ];
      // Compile already wrote the file + registered it, but the runtime
      // is broken. Leaving it on disk means the next `vite build` fails
      // on an import to a file that crashes at render time, so pull it
      // back out before we retry.
      const hash = componentId.replace(/^custom\./, "");
      try {
        await removeCustomComponent(hash);
      } catch (err) {
        console.warn(
          `[codegen] cleanup failed for ${componentId}: ${(err as Error).message}`,
        );
      }
      attempts.push({
        attempt: i,
        stage: "smoke",
        ok: false,
        source,
        componentId,
        errors,
      });
      previousFailure = { source, errors };
      continue;
    }

    // --- vision review (optional, one-shot) -----------------------
    // Only runs after a clean smoke render. If the model says the render
    // doesn't match the brief we redirect to the author loop with the
    // critique — but only once per authoring request to prevent subjective
    // back-and-forth from burning the retry budget.
    if (
      req.useVisionReview &&
      visionRevisionsUsed < 1 &&
      smoke.outputPath &&
      i < maxAttempts
    ) {
      const review = await reviewComponentRender(smoke.outputPath, req.brief);
      if (!review.looksGood && review.critique) {
        visionRevisionsUsed++;
        const errors = [
          `vision review: the render did not match the brief. Revise per this feedback: ${review.critique}`,
        ];
        attempts.push({
          attempt: i,
          stage: "vision",
          ok: false,
          source,
          componentId,
          errors,
          critique: review.critique,
        });
        previousFailure = { source, errors };
        continue;
      }
    }

    attempts.push({
      attempt: i,
      stage: "success",
      ok: true,
      source,
      componentId,
    });
    return { ok: true, componentId, attempts };
  }

  const last = attempts[attempts.length - 1];
  return {
    ok: false,
    attempts,
    lastErrors: last?.errors ?? ["unknown failure"],
  };
}

/**
 * Persist a failed authoring attempt's source to a tmp file so the human
 * debugging the run can inspect what the LLM actually produced. Filename
 * encodes stage + attempt + content hash so repeated failures don't clobber
 * each other and you can grep the path back to the source after the fact.
 */
async function dumpFailedSource(
  source: string,
  stage: "validate" | "smoke",
  attempt: number,
): Promise<string> {
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const path = resolve(
    tmpdir(),
    `codegen-${stage}-fail-attempt${attempt}-${hash}.tsx`,
  );
  try {
    await writeFile(path, source, "utf8");
  } catch (err) {
    console.warn(
      `[codegen] could not write failed source to ${path}: ${(err as Error).message}`,
    );
  }
  return path;
}

/**
 * Single-purpose tool we ask the model to call instead of emitting a
 * fenced code block. Forced via tool_choice in the generate step above.
 *
 * The description intentionally forbids prose — Kimi will sometimes still
 * try to chat around the call if the instruction is soft.
 */
const SUBMIT_COMPONENT_TOOL = {
  type: "function" as const,
  function: {
    name: "submit_component",
    description:
      "Submit the complete TSX source of the Remotion component. " +
      "The `source` argument must contain the entire file, ready to write to disk. " +
      "Do not include markdown fences, explanations, or any other prose in or around this call.",
    parameters: {
      type: "object",
      properties: {
        source: {
          type: "string",
          description:
            "The full TSX file contents. Must start with import statements and end with the default-exported component. No code fences.",
        },
      },
      required: ["source"],
    },
  },
};

/**
 * Pull the `source` argument out of a forced `submit_component` tool call.
 * Returns null when the model emitted plain content instead (which can
 * happen on providers that don't strictly honor `tool_choice`), so callers
 * can fall through to the old extract-code-block path.
 */
function extractSourceFromToolCall(
  resp: { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }> } | undefined,
): string | null {
  const call = resp?.choices?.[0]?.message?.tool_calls?.[0];
  if (!call || call.function?.name !== "submit_component") return null;
  const raw = call.function?.arguments ?? "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.source === "string") return parsed.source;
  } catch {
    // Malformed JSON — let the caller fall back to content extraction.
  }
  return null;
}

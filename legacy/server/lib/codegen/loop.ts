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
  /** Populated on the vision stage - the critique that triggered revision. */
  critique?: string;
}

export interface AuthorResult {
  ok: boolean;
  componentId?: string;
  attempts: AuthorAttempt[];
  /** Present when all attempts failed - the reasons from the last try. */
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
  // Vision review is expensive and subjective - budget one revision
  // triggered by it, ever. After that we accept whatever renders cleanly.
  let visionRevisionsUsed = 0;

  // Resolve the authoring LLM once per request - same model/provider for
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
    //      - its chain-of-thought was previously burning minutes before
    //      any code came out.
    //   2. The output shape is schema-enforced: no preamble, no markdown
    //      fences, no trailing explanation.
    // On retries we also expose patch_component so the model can apply a
    // surgical search/replace to the prior source instead of re-emitting
    // the full file. Massively cheaper for typo-class fixes (e.g. wrong
    // asset URL) and keeps the rest of the working code stable.
    const tools = previousFailure
      ? [SUBMIT_COMPONENT_TOOL, PATCH_COMPONENT_TOOL]
      : [SUBMIT_COMPONENT_TOOL];

    let resp: Awaited<ReturnType<typeof chatCompletion>>;
    const genT0 = Date.now();
    try {
      resp = await chatCompletion(
        [
          { role: "system", content: COMPONENT_AUTHORING_SYSTEM },
          { role: "user", content: buildAuthoringUserMessage(ctx) },
        ],
        tools,
        {
          model: authoringCfg.model,
          apiBaseUrl: authoringCfg.apiBaseUrl,
          apiKey: authoringCfg.apiKey,
          disableThinking: true,
          // "auto" is the only tool_choice Moonshot's thinking models
          // accept - both `{type:"function",...}` and `"required"` 400 with
          // "incompatible with thinking enabled". With auto + a strong
          // system-prompt directive ("Respond by calling submit_component
          // - never as plain text"), the model usually still calls the
          // tool. extractSourceFromToolCall ?? extractCodeBlock(content)
          // below handles either outcome.
          toolChoice: "auto",
          // Local LMStudio + a thinking-heavy model (e.g. qwen3.6-27b) can
          // go quiet for minutes between chunks when it's mid-reasoning or
          // transitioning between thinking and tool-call emission. The
          // default 90s idle window is too tight for that workload and
          // frequently kills still-alive streams; 4 minutes gives the
          // local model room to breathe without letting truly-dead
          // connections hang the codegen loop for too long.
          idleTimeoutMs: 240_000,
        },
      );
      const elapsed = Date.now() - genT0;
      const usedToolCall = resp?.choices?.[0]?.message?.tool_calls?.[0]?.function?.name ?? null;
      const rawLen = resp?.choices?.[0]?.message?.content?.length ?? 0;
      console.log(
        `[codegen] attempt ${i} generate ok in ${elapsed}ms content=${rawLen}ch via=${usedToolCall ?? "content"}`,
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

    // Decide whether the model called submit_component, patch_component, or
    // fell back to a fenced code block in plain content.
    const action = extractAuthoringAction(resp);
    let source: string | null = null;

    if (action?.kind === "submit") {
      source = action.source;
    } else if (action?.kind === "patch") {
      if (!previousFailure) {
        const errors = ["patch_component called on first attempt with no prior source"];
        attempts.push({ attempt: i, stage: "generate", ok: false, errors });
        previousFailure = { source: "", errors };
        continue;
      }
      const prev = previousFailure.source;
      if (!prev.includes(action.search)) {
        const errors = [
          `patch_component: search string not found in previous source (be exact - copy from the snippet above)`,
        ];
        console.warn(`[codegen] attempt ${i} patch FAIL - search not found`);
        attempts.push({ attempt: i, stage: "generate", ok: false, source: prev, errors });
        previousFailure = { source: prev, errors };
        continue;
      }
      const occurrences = prev.split(action.search).length - 1;
      if (occurrences > 1) {
        const errors = [
          `patch_component: search matches ${occurrences} times; widen it with surrounding context until unique`,
        ];
        console.warn(`[codegen] attempt ${i} patch FAIL - search ambiguous (${occurrences}×)`);
        attempts.push({ attempt: i, stage: "generate", ok: false, source: prev, errors });
        previousFailure = { source: prev, errors };
        continue;
      }
      source = prev.replace(action.search, action.replace);
      console.log(
        `[codegen] attempt ${i} patch applied: -${action.search.length}ch +${action.replace.length}ch (Δ=${source.length - prev.length})`,
      );
    } else {
      // Fall back: model emitted plain content (some providers don't honor
      // tool_choice strictly). Try to peel a fenced ```tsx block.
      const raw = resp?.choices?.[0]?.message?.content ?? "";
      source = extractCodeBlock(raw);
      if (!source) {
        const errors = ["model returned no code (no submit_component, no patch_component, no fenced block)"];
        attempts.push({ attempt: i, stage: "generate", ok: false, errors });
        previousFailure = { source: raw, errors };
        continue;
      }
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
    // critique - but only once per authoring request to prevent subjective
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
 * The description intentionally forbids prose - Kimi will sometimes still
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
 * Retry-only tool: apply a single search/replace to the previous attempt's
 * source instead of re-emitting the whole file. The orchestrator gives this
 * to the model only when there is a `previousFailure` to patch against.
 *
 * Cheaper, lower-risk, and forces the model to actually look at what broke
 * - it can't just regenerate from the brief and hope a different
 * hallucination lands.
 */
const PATCH_COMPONENT_TOOL = {
  type: "function" as const,
  function: {
    name: "patch_component",
    description:
      "Apply a single search-and-replace to the previous attempt's TSX source. " +
      "Use this on retries when the previous source was almost right and only a small portion needs to change " +
      "(e.g. a wrong asset URL, a typo, a swapped color). " +
      "The `search` string must appear EXACTLY ONCE in the previous source - copy it verbatim including whitespace. " +
      "Prefer this over submit_component when the fix is local; it preserves everything else and uses far fewer tokens.",
    parameters: {
      type: "object",
      properties: {
        search: {
          type: "string",
          description:
            "Exact substring from the previous source. Must match exactly once - widen with surrounding context if your candidate would match multiple times.",
        },
        replace: {
          type: "string",
          description: "Replacement text. May be empty to delete.",
        },
      },
      required: ["search", "replace"],
    },
  },
};

type AuthoringAction =
  | { kind: "submit"; source: string }
  | { kind: "patch"; search: string; replace: string };

/**
 * Resolve the model's response into one of: submit_component (full source),
 * patch_component (search/replace), or null (fall through to plain content).
 */
function extractAuthoringAction(
  resp: { choices?: Array<{ message?: { tool_calls?: Array<{ function?: { name?: string; arguments?: string } }> } }> } | undefined,
): AuthoringAction | null {
  const call = resp?.choices?.[0]?.message?.tool_calls?.[0];
  if (!call?.function) return null;
  const name = call.function.name;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments ?? "{}");
  } catch {
    return null;
  }
  if (name === "submit_component" && typeof args.source === "string") {
    return { kind: "submit", source: args.source };
  }
  if (
    name === "patch_component" &&
    typeof args.search === "string" &&
    typeof args.replace === "string"
  ) {
    return { kind: "patch", search: args.search, replace: args.replace };
  }
  return null;
}

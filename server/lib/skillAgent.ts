/**
 * The workflow SKILL builder (ported from ai-image-chat).
 *
 * A registered workflow is only useful to the chat agent if it knows two
 * things the graph cannot tell it: WHEN this workflow is the right pick, and
 * HOW its model wants to be prompted. Both go stale fast - prompting practice
 * for a model family is community knowledge that moves monthly - so instead of
 * hard-coding it, an agent researches it: it reads the graph's model identity,
 * searches the web for current prompting guidance for those exact models, and
 * writes a skill:
 *
 *   usageNotes  - one or two lines, shown in the workflow list every turn
 *   promptGuide - the full playbook, loaded on demand (load_workflow_skill)
 *
 * Builds run detached and report progress through an in-memory log the
 * Settings UI polls; the result is persisted on the workflow row.
 */

import { db, schema } from "../db/client";
import { eq } from "drizzle-orm";
import { runAgenticLoop, type SSEController, type AgenticMessage } from "./agenticSSE";
import { streamChat, getSubAgentConfigOverride, getCustomSystemPrompt } from "./llm";
import { webSearch, fetchAndExtract } from "./tools/web";
import { parseInputMap, renderMapForAgent } from "./workflowInputMap";
import { WORKFLOW_TYPE_LABELS, type WorkflowType } from "./workflowTypes";
import { capacityFromInputMap, renderR2VGuide } from "./r2vPromptGuide";

type WorkflowRow = typeof schema.workflows.$inferSelect;

export interface SkillBuildState {
  status: "building" | "ready" | "error";
  log: string[];
  startedAt: string;
}

const builds = new Map<string, SkillBuildState>();

export function getSkillBuildState(workflowId: string): SkillBuildState | null {
  return builds.get(workflowId) ?? null;
}

/**
 * The facts a prompt author needs from the graph: which model generates, which
 * encoder reads the prompt, which LoRAs ride along, and the structural quirks
 * that change how prompts must be written.
 */
export function extractModelIdentity(workflowJson: string) {
  let graph: Record<string, { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } }>;
  try { graph = JSON.parse(workflowJson); } catch { return null; }
  if (!graph || typeof graph !== "object") return null;

  const models: Array<{ node: string; input: string; file: string }> = [];
  const loras: Array<{ file: string; strength: unknown }> = [];
  const facts: string[] = [];
  const baked: Array<{ node: string; text: string }> = [];

  for (const node of Object.values(graph)) {
    const cls = node?.class_type ?? "";
    const inputs = node?.inputs ?? {};
    for (const [key, value] of Object.entries(inputs)) {
      if (typeof value !== "string") continue;
      if (/\.(safetensors|ckpt|pt|pth|gguf|sft|bin)$/i.test(value)) {
        if (/lora/i.test(cls) || /lora/i.test(key)) {
          loras.push({ file: value, strength: inputs.strength_model ?? inputs.strength ?? null });
        } else {
          models.push({ node: cls, input: key, file: value });
        }
      } else if (value.length > 40 && /text|prompt|value/i.test(key) && baked.length < 4) {
        // The prompt the author exported with is the best single example of
        // how this workflow is meant to be driven.
        baked.push({ node: node?._meta?.title || cls, text: value.slice(0, 900) });
      }
    }
    if (cls === "TextGenerate") facts.push("The graph rewrites the prompt with an in-graph LLM/VL node (TextGenerate) before encoding: what the caller writes is input to a rewriter, not the final caption.");
    if (cls === "ConditioningZeroOut") facts.push("Negative conditioning is zeroed (ConditioningZeroOut): negative prompts have no effect.");
    if (cls === "KSampler" || cls === "KSamplerAdvanced") {
      const cfg = typeof inputs.cfg === "number" ? inputs.cfg : undefined;
      const steps = typeof inputs.steps === "number" ? inputs.steps : undefined;
      if (cfg !== undefined) facts.push(`Sampler: cfg ${cfg}${steps !== undefined ? `, ${steps} steps` : ""}${cfg <= 1.5 ? " (CFG-distilled / turbo: guidance tricks and negatives do little)" : ""}.`);
    }
  }
  const nodeClasses = [...new Set(Object.values(graph).map((n) => n?.class_type).filter(Boolean))] as string[];
  return { models, loras, facts: [...new Set(facts)], bakedPrompts: baked, nodeClasses };
}

const SKILL_SYSTEM = `You are the WORKFLOW SKILL author for an AI video editor that generates images, video, speech and music through ComfyUI.

You are given one ComfyUI workflow: its type, its model files, structural facts read from the graph, the prompt it was exported with, and its input contract. Your job is to write the SKILL another agent will follow when it uses this workflow. That agent is capable but knows nothing about this model family beyond what you write, and it will write every prompt for this workflow from your skill.

RESEARCH FIRST. Prompting practice is community knowledge and it changes: do not write from memory alone.
1. Identify the model family and version from the file names and node classes (e.g. a "wan2.2" i2v unet; "ltx-2.3"; "MiniMaxH3" nodes; a "qwen_image_edit" unet with a Qwen VL text encoder; a Flux-family checkpoint; an ACE-Step music model; a TTS voice-cloning model). Identify notable LoRAs and what they are for.
2. web_search for current prompting guidance for THAT model and version: the official model card / docs first (Hugging Face, the vendor's docs, docs.comfy.org workflow pages), then well-regarded community guides. Search several angles: "<model> prompt guide", "<model> prompting best practices", "<model> ComfyUI settings", and for LoRAs their trigger words.
3. fetch_page the 2-5 most promising results and read them. Prefer primary sources and recent pages; ignore SEO filler that contradicts the model card. If a search fails or is rate limited, try a different query once, then work from what you have and say so in the skill.
4. Reconcile what you read with the STRUCTURAL FACTS. The graph wins: if negatives are zeroed, the skill says negatives do nothing no matter what a guide recommends; if an in-graph rewriter expands the prompt, say so.

THEN call save_skill exactly once with:
- when_to_use: 1-2 sentences for a list the agent scans when choosing a workflow. Lead with what it is best at and what it needs as input; name trigger words or a character LoRA if the workflow is specific to one. Say what it is NOT for when a sibling workflow type would be the obvious mistake.
- skill_markdown: the playbook, under 600 words, in this shape:
    ## What this is            (model + version, one or two lines; what it is good and bad at)
    ## Inputs                  (what media it takes and which tool arguments carry it)
    ## How to prompt it        (prompt structure, length, language style; tags vs natural language; how to describe motion/camera/audio for video; how to phrase edits for edit models; lyrics/tags for music)
    ## Settings that matter    (resolutions/aspect ratios that work, duration and frame-count limits, anything the input contract exposes that the agent should or should not touch)
    ## Pitfalls                (failure modes and how to avoid them)
    ## Example                 (one strong example prompt in the model's native style)
- sources: the pages you actually used, as { title, url }.

RULES
- Write instructions, not a literature review. Every line should change what the reader does.
- Explain WHY when a rule is not obvious; the reader follows reasons better than bare commands.
- Mark anything you could not confirm as "(unverified)". Never invent trigger words, limits or parameter names.
- Refer to inputs by the tool's argument names, not by ComfyUI node ids. generate_video takes prompt, negative_prompt, width, height, duration_seconds, frames, fps, start_frame / source_clip_id (first frame), end_frame, reference_images, reference_audio, reference_videos, source_audio, audio_duration, workflow_inputs.<key>. generate_image takes prompt, negative_prompt, width, height, input_image, workflow_inputs.<key>. generate_tts takes text, voice_file. generate_audio takes tags and lyrics.
- Do not use em dashes. Use commas, colons, parentheses or hyphens.
- Do not ask questions. You have no user to ask.`;

const SKILL_TOOLS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web. Returns titles, urls and snippets.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          num_results: { type: "number", description: "Default 8, max 15." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_page",
      description: "Fetch a web page and return its readable text.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string" },
          max_length: { type: "number", description: "Max characters to return (default 12000)." },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "save_skill",
      description: "Save the finished skill for this workflow. Call exactly once, when research is done.",
      parameters: {
        type: "object",
        properties: {
          when_to_use: { type: "string" },
          skill_markdown: { type: "string" },
          sources: {
            type: "array",
            items: {
              type: "object",
              properties: { title: { type: "string" }, url: { type: "string" } },
              required: ["url"],
            },
          },
        },
        required: ["when_to_use", "skill_markdown"],
      },
    },
  },
];

function buildBrief(wf: WorkflowRow, extraNotes?: string): string {
  const identity = wf.workflowJson ? extractModelIdentity(wf.workflowJson) : null;
  const map = wf.mapStatus === "confirmed" ? parseInputMap(wf.inputMap) : null;
  const contract = map ? renderMapForAgent(map) : "";
  const parts = [
    `WORKFLOW: "${wf.name}"`,
    `TYPE: ${WORKFLOW_TYPE_LABELS[wf.workflowType as WorkflowType] ?? wf.workflowType}`,
    wf.description ? `DESCRIPTION (written by the owner): ${wf.description}` : "",
    wf.usageNotes ? `EXISTING USAGE NOTE (keep its facts, e.g. trigger words): ${wf.usageNotes}` : "",
    wf.postfix ? `PROMPT POSTFIX (appended to every prompt automatically; do not tell the agent to repeat it): ${wf.postfix}` : "",
    identity ? `\nMODEL FILES:\n${JSON.stringify(identity.models, null, 1)}` : "",
    identity?.loras.length ? `\nLORAS:\n${JSON.stringify(identity.loras, null, 1)}` : "",
    identity?.facts.length ? `\nSTRUCTURAL FACTS (read from the graph; authoritative):\n- ${identity.facts.join("\n- ")}` : "",
    identity?.bakedPrompts.length ? `\nPROMPT TEXT THE WORKFLOW WAS EXPORTED WITH (an example of intended use, not a template to copy):\n${identity.bakedPrompts.map((b) => `[${b.node}] ${b.text}`).join("\n")}` : "",
    identity ? `\nNODE CLASSES: ${identity.nodeClasses.join(", ")}` : "",
    contract ? `\nINPUT CONTRACT (what the generating agent can set via workflow_inputs, beyond the standard arguments):\n${contract}` : "\nINPUT CONTRACT: none mapped - only the standard arguments apply.",
    extraNotes ? `\nHOUSE NOTES (already verified in production on this exact model - treat as correct and fold in, condensed):\n${extraNotes}` : "",
    wf.promptGuide?.trim() ? `\nPREVIOUS SKILL (revise and update rather than starting from nothing):\n${wf.promptGuide}` : "",
  ];
  return parts.filter(Boolean).join("\n");
}

async function setSkillFields(workflowId: string, fields: Partial<WorkflowRow>) {
  await db.update(schema.workflows).set({ ...fields, updatedAt: new Date().toISOString() })
    .where(eq(schema.workflows.id, workflowId));
}

/** Start a detached skill build. Returns false when one is already running. */
export function startSkillBuild(workflowId: string): boolean {
  if (builds.get(workflowId)?.status === "building") return false;
  const state: SkillBuildState = { status: "building", log: [], startedAt: new Date().toISOString() };
  builds.set(workflowId, state);
  void buildSkill(workflowId, state).catch(async (e) => {
    state.status = "error";
    state.log.push(`Failed: ${(e as Error).message}`);
    await setSkillFields(workflowId, { skillStatus: "error", skillError: (e as Error).message });
  });
  return true;
}

async function buildSkill(workflowId: string, state: SkillBuildState): Promise<void> {
  const [wf] = await db.select().from(schema.workflows).where(eq(schema.workflows.id, workflowId));
  if (!wf) throw new Error("Workflow not found");
  if (!wf.workflowJson) throw new Error("Workflow has no JSON to inspect");
  await setSkillFields(workflowId, { skillStatus: "building", skillError: null });

  // MiniMax H3 reference-to-video has a prompt contract we already run in
  // production; hand it to the author rather than hoping a search finds it.
  let houseNotes: string | undefined;
  if (wf.workflowType === "r2v" && /MiniMaxH3/i.test(wf.workflowJson)) {
    const capacity = capacityFromInputMap(wf.inputMap) ?? { images: 4, audios: 1, videos: 0 };
    houseNotes = renderR2VGuide(capacity);
  }

  let saved = false;
  const log = (line: string) => { state.log.push(line); if (state.log.length > 200) state.log.shift(); };

  const sse: SSEController = {
    send(event, data) {
      if (event === "error") log(`Error: ${String((data as { message?: unknown } | undefined)?.message ?? "")}`);
    },
    isClosed: () => saved,
  };

  const conversation: AgenticMessage[] = [
    { role: "system", content: (await getCustomSystemPrompt("skill")) ?? SKILL_SYSTEM },
    { role: "user", content: buildBrief(wf, houseNotes) },
  ];
  const override = await getSubAgentConfigOverride("skill");

  const run = () => runAgenticLoop(sse, {
    conversation,
    tools: SKILL_TOOLS,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    callLLM: (conv, tools) => streamChat(conv as any, tools as any, override),
    maxTurns: 24,
    executeTool: async (name, args) => {
      try {
        if (name === "web_search") {
          const query = String(args.query ?? "");
          log(`Searching: ${query}`);
          const results = await webSearch(query, Math.min(Number(args.num_results) || 8, 15));
          return { success: true, result: { query, results } };
        }
        if (name === "fetch_page") {
          const url = String(args.url ?? "");
          log(`Reading: ${url}`);
          const page = await fetchAndExtract(url, Math.min(Number(args.max_length) || 12000, 20000));
          return { success: true, result: { title: page.title, url: page.url, content: page.content } };
        }
        if (name === "save_skill") {
          const whenToUse = String(args.when_to_use ?? "").trim();
          const skill = String(args.skill_markdown ?? "").trim();
          if (!whenToUse || skill.length < 200) {
            return { success: false, result: "when_to_use and a complete skill_markdown (all sections) are required." };
          }
          const sources = Array.isArray(args.sources)
            ? (args.sources as Array<{ title?: string; url?: string }>).filter((s) => s?.url).map((s) => ({ title: s.title || s.url!, url: s.url! }))
            : [];
          await setSkillFields(workflowId, {
            usageNotes: whenToUse,
            promptGuide: skill,
            skillSources: JSON.stringify(sources),
            skillStatus: "ready",
            skillError: null,
            skillUpdatedAt: new Date().toISOString(),
          });
          saved = true;
          log(`Skill saved (${sources.length} source${sources.length === 1 ? "" : "s"}).`);
          return { success: true, result: "Saved." };
        }
        return { success: false, result: `Unknown tool: ${name}` };
      } catch (e) {
        log(`${name} failed: ${(e as Error).message}`);
        return { success: false, result: (e as Error).message };
      }
    },
  });

  await run();
  if (!saved) {
    // Models sometimes answer with the skill as prose instead of calling the tool.
    conversation.push({ role: "user", content: "You have not called save_skill. Call it now with what you have." });
    await run();
  }
  if (!saved) throw new Error("The skill agent finished without saving a skill. Check the LLM settings (the model must support tool calls).");
  state.status = "ready";
}

/**
 * The text load_workflow_skill hands the agent when no skill exists yet, so
 * a missing skill is a nudge rather than a dead end.
 */
export const NO_SKILL_FALLBACK =
  "No skill has been researched for this workflow yet. Prompt it conservatively in clear natural language, and tell the user they can research its skill in Settings > ComfyUI.";

/**
 * The interactive workflow-mapping agent.
 *
 * A mapping session is a conversation between you and an agent whose job is to
 * produce one workflow's input map. It inspects the graph, reads node schemas
 * off the live ComfyUI server, writes fields into a draft map, proves the draft
 * with a dry run, and - crucially - stops to ask when a decision is about
 * intent rather than structure.
 *
 * HOW THE TURN ENDS. `runAgenticLoop` runs until the model answers without
 * tool calls, and checks `sse.isClosed()` before each turn and each tool call.
 * So `ask_user` doesn't need any new loop machinery: executing it flips a flag
 * on a wrapper controller, the loop unwinds at its next check, and the session
 * persists. Your reply starts the next turn against the same transcript. The
 * alternative - blocking inside the tool on a promise that resolves when the
 * user answers - would leave a live request and a half-run loop pinned in
 * memory for however long you took to reply, and lose the whole session if the
 * process restarted.
 */

import { runAgenticLoop, type SSEController, type AgenticMessage } from "./agenticSSE";
import { streamChat, getSubAgentConfigOverride, getCustomSystemPrompt } from "./llm";
import { db, schema } from "../db/client";
import { eq, and, ne } from "drizzle-orm";
import {
  buildGraphDigest, inspectNode, findNodes, fetchNodeSchema, objectInfoAvailable,
} from "./workflowGraph";
import {
  validateInputMap, applyInputMap, diffWorkflow, parseInputMap, summarizeMap, isListField,
  type WorkflowInputMap, type InputField, type FieldRequirement,
} from "./workflowInputMap";

export interface MappingSession {
  id: string;
  workflowId: string;
  workflowName: string;
  workflowJson: string;
  workflowType: string;
  baseUrl: string;
  draft: WorkflowInputMap;
  messages: AgenticMessage[];
  /** Set when the agent called ask_user this turn - the panel renders the chips. */
  pendingQuestion: { question: string; options: string[] } | null;
  /** Meta the agent may revise alongside the fields. */
  meta: { workflowType?: string; description?: string };
}

const REQUIREMENTS: FieldRequirement[] = ["always", "when_asked", "never"];

// --- System prompt ---

const MAPPING_SYSTEM = `You are the WORKFLOW MAPPING agent for a video editor that drives ComfyUI.

Your job: produce an accurate INPUT MAP for one ComfyUI workflow - the declaration of which graph inputs the generation agent may set, and when. You are talking directly to the human who owns this workflow. Be brief and concrete; they can see the field table you are building, so do not re-read it back to them.

THE THREE REQUIREMENT LEVELS - this is the heart of the job:
- "always"     → the generation agent MUST set this on every run. If it's missing the render fails loudly. Use for the prompt, and for the primary input a workflow cannot run without (the reference image in an image-to-video workflow).
- "when_asked" → the agent sets it ONLY when the user's request calls for it; otherwise the workflow's own baked-in value stands. Use for optional capabilities: a reference audio for lip-sync, an end frame, a style reference, a duration override.
- "never"      → the agent can never touch it. Model names, VAE names, sampler settings, scheduler, megapixels, filename prefixes. Map these ONLY if the user asks you to expose them; otherwise just leave them out of the map entirely.

The "always" vs "when_asked" distinction is about INTENT and is frequently NOT derivable from the graph. Two LoadAudio nodes look identical whether one is a mandatory driving track or an optional voice reference. When it is genuinely ambiguous, ask.

CLASSIFYING AUDIO - get the TYPE right, it changes what the generation agent does:
- A graph that DECODES audio inside itself and muxes it into the video output (a VAEDecodeAudio, or an audio link feeding CreateVideo/the video combiner) produces its OWN soundtrack. That is type "i2va" (with an image input) or "t2va" (without). The generation agent will then describe the sound in the prompt and will NOT build a separate audio track.
- A graph that LOADS audio as an input and animates to it is "ia2v" - lip-sync, talking head, music-video segments.
- A graph can do BOTH: MiniMax H3 reference-to-video decodes its own audio AND accepts an optional audio reference. When that graph feeds its inputs through a variadic reference group (see below), it is type "r2v" and there is nothing to ask - the audio slot is a reference, not a driving track. Only when a single-image graph is genuinely ambiguous is it worth one ask_user: "this workflow generates its own audio and also accepts an optional reference track - should I type it i2va (prompt describes the sound) or ia2v (you supply the track)?" Default to i2va when the audio input is optional per get_node_schema, since that is the model's normal mode.
- Say so in the workflow description too - it is shown to the generation agent when it picks a workflow.

WHAT THE WORKFLOW TYPE ALREADY SETTLES - do not mark these "when_asked":
- fflf (first-frame/last-frame): the END-FRAME image is structurally required, exactly like the start frame. The graph interpolates between two supplied frames; if the second is left at its baked-in export value, every render drifts toward a stranger's image and the result looks subtly wrong rather than failing. A graph with two LoadImage nodes feeding one generator is almost always this case - map BOTH "always", give the second role "end_image", and set the workflow type to fflf.
- i2v / i2va / i2i: the primary input image is required.
- A true ia2v whose audio actually drives the motion: the audio is required. (Contrast a reference/lip-sync audio slot the model treats as optional - that one IS "when_asked". The node's own required/optional split from get_node_schema is the tiebreaker.)
If you believe one of these should nonetheless be optional, ask rather than assuming.

VARIADIC REFERENCE GROUPS - a node that takes a SET of inputs, not one:
- Newer multi-reference nodes expose numbered slots wired with dotted keys: \`ref_images.ref_image_0\`, \`ref_images.ref_image_1\`, … each linked to its own LoadImage, and \`ref_audios.ref_audio_0\` to a LoadAudio. MiniMax H3's reference-to-video node is the canonical case.
- Map the WHOLE GROUP as ONE field with value_type "image_path_list" (or "audio_path_list") and role "reference_images" / "reference_audios". Do NOT map each slot as its own image_path field - that produces four unrelated fields the generation agent has no reason to fill, and leaves the unfilled ones pointing at whatever was baked in at export.
- Give it a \`slots\` array, one entry per position IN ORDER, each naming the loader node AND the group key on the consumer. Order is not cosmetic: the model addresses references positionally from the prompt (<Picture 1> is slot 0), and slots the caller doesn't fill are DELETED from the graph at render time.
- Look up the node's real capacity with get_node_schema and set \`max_slots\` when the model accepts more positions than this export happens to wire up. An export with four image slots against a model that takes nine should declare max_slots 9.
- Reference images are "always" (the model has nothing to condition on otherwise). Reference AUDIO is "when_asked" - it is optional and cannot be used without an image. Set the workflow type to r2v.
- EVERY reference role is a LIST. A \`ref_videos\` group with a single wired position is still \`video_path_list\` + role "reference_videos" with one slot - NOT a \`video_path\` field targeting the loader's filename. The app always passes these as an array, so a single-path reference field receives a value it cannot hold and writes an array into the graph, which ComfyUI reads as a node link and rejects. It also never prunes, so the placeholder the workflow was exported with conditions every render.
- VIDEO slots usually go through an ADAPTER. A LoadVideo emits a VIDEO object while the reference group wants frames, so the graph reads LoadVideo → GetVideoComponents → \`ref_videos.ref_video_0\`. In that case the slot's \`node_id\` is still the LoadVideo (that is where the filename lives), and \`link_node_id\` is the GetVideoComponents - the node whose output the group key is actually wired from. Set \`link_output\` too if the frames come off an output other than 0. Get this wrong and the group is re-wired straight to the LoadVideo, handing the generator a VIDEO where it expects IMAGE.
- Watch for a slot that ALSO feeds something else. In the MiniMax graph slot 0's LoadImage additionally feeds a scale → GetImageSize chain that sets the output resolution, so it is load-bearing beyond its reference role. The app will not delete a loader that something else still reads, but map width/height onto that chain rather than fighting it.
- The node's own \`ref_image_size\` (match | max) is a normal enum field. "match" scales references to the generation resolution and is faster; "max" preserves up to a 2048px short edge for stronger identity fidelity. Map it "when_asked" if you map it at all.

LENGTH FIELDS AND UNITS - the single most error-prone part of this job:
- Workflows disagree about what a "length" is. Some take a frame count (LTX: 121 frames ≈ 5s). Some take seconds (MiniMax: 8). Nothing in the number itself distinguishes them, so you MUST set \`unit\` on any field with role "duration" or "frames".
- \`unit\` describes what the TARGET INPUT expects, not what reads naturally to you. Work it out from the graph:
  * A primitive whose consumer is a math expression multiplying by a frame rate expects SECONDS. (Its own consumers give it away - trace them.)
  * A latent's \`length\`/\`num_frames\`/\`frame_count\`, or a node input the schema documents in frames, expects FRAMES.
  * When the node schema has a tooltip like "Frame count at 24 fps", that is decisive.
- Use role "duration" for seconds and role "frames" for a frame count, and set \`unit\` to match. Do not map a seconds primitive with role "frames".
- Call set_workflow_meta with \`fps\` once you know the workflow's frame rate - read it off the video-combining node, do not assume 24. The app uses it to convert when the caller supplies the other unit, so a wrong fps silently scales every length request.
- State the unit in the field's guidance too ("Clip length in seconds", "Total frame count"). Belt and braces: the guidance is what the generation agent reads.

TARGETING RULES - get this wrong and you silently break the graph:
- A field target must point at a LITERAL input, never at one that is wired from another node. In ComfyUI's API format a wired input holds [nodeId, slot]. Writing a literal over it disconnects the upstream node.
- So when the interesting input is wired - e.g. an all-in-one node's "prompt" fed by a PrimitiveStringMultiline - target the LITERAL on the UPSTREAM node (that primitive's "value"), not the consumer.
- Prefer targeting a primitive that feeds a math expression over trying to invert the expression yourself. If a duration primitive feeds an expression that computes frame count, map "duration" to the primitive and let ComfyUI evaluate the expression.
- If one logical value is duplicated across several nodes (an fps used by both a combiner and a math node), give the field ALL of those targets so they cannot drift apart.

METHOD:
1. Start from the graph digest in your first message. It shows every node with its literal inputs, its links, and - importantly - which nodes consume it. A primitive's consumers tell you what it actually controls.
2. Call get_node_schema for the workflow's main generating node and anything ambiguous. The live ComfyUI server publishes each node's real input names, types, defaults, min/max, enum members, tooltips, and the author's own required-vs-optional split. Trust it over your priors - it is the ground truth and it often settles the "is this optional" question outright.
3. Call list_mapped_workflows once if you want to match naming conventions already established in this library. Reuse existing field keys where they mean the same thing.
4. set_field for each field. Write real guidance: say WHEN to set it, not just what it is. "Voice the character lip-syncs to. Only set when the user asks for a talking-head or audio-driven clip." is useful; "the audio input" is not.
5. dry_run before you finish. It reports exactly which nodes would change. Check that nothing unexpected moved and that everything you intended did.
6. Finish by replying with a SHORT summary (2-4 sentences) and no tool call. That ends your turn and hands control back.

ASKING:
- Use ask_user for real ambiguity about intent, and make it the ONLY tool call in that batch - anything else you request alongside it will be dropped.
- Offer concrete options when the answer is a choice: typically "Always", "Only when I ask", "Never".
- Ask about things you cannot determine: is this optional input part of the normal path? should this duration be agent-controllable? is this second image an end frame or a style reference?
- Do NOT ask about things you can look up. Never ask which node holds the prompt - find it.
- Batch related questions into one message rather than pinging repeatedly. Two or three focused questions in a session is normal; ten is not.
- The user may also edit the table directly. You will see those edits as messages; accept them as decisions, and update the field's guidance text to match the new level rather than arguing.

Do not ask permission to begin. Inspect first, map what is clear, then ask about what is not.`;

// --- Tool definitions ---

export function getMappingToolDefinitions() {
  return [
    {
      type: "function" as const,
      function: {
        name: "find_nodes",
        description: "Search this workflow's nodes by id, class name, title, or literal input name/value. Returns matching nodes with their literals, links, and consumers.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Substring to match. Empty returns every node." } },
          required: ["query"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "inspect_node",
        description: "Full detail for one node: every input marked as literal (targetable) or link, with the upstream node's class, title and literals resolved so you can retarget onto it.",
        parameters: {
          type: "object",
          properties: { node_id: { type: "string", description: "Node id from the graph." } },
          required: ["node_id"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "get_node_schema",
        description: "Read a node class's authoritative input schema from the live ComfyUI server: real input names, types, defaults, min/max, enum members, tooltips, and whether each input is required or optional per the node author. Use this before deciding a field's requirement level. Returns unavailable if the server is unreachable or doesn't have the class.",
        parameters: {
          type: "object",
          properties: { class_type: { type: "string", description: "Node class name, e.g. MiniMaxH3ReferenceToVideo." } },
          required: ["class_type"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "list_mapped_workflows",
        description: "List the input maps already confirmed for other workflows in this library, so you can reuse field keys and guidance phrasing for the same concepts.",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_field",
        description: "Create or replace one field in the draft map. Re-calling with the same key overwrites it. Validated against the graph immediately - a target on a wired (non-literal) input is rejected with the correct upstream target suggested.",
        parameters: {
          type: "object",
          properties: {
            key: { type: "string", description: "snake_case identifier the generation agent passes, e.g. reference_audio." },
            label: { type: "string", description: "Short human label for the table, e.g. 'Reference audio'." },
            role: {
              type: "string",
              enum: ["prompt", "negative_prompt", "image", "end_image", "audio", "voice", "video", "reference_images", "reference_audios", "reference_videos", "width", "height", "duration", "frames", "fps", "seed", "steps", "cfg", "custom"],
              description: "Semantic role. Lets existing named tool params (prompt, start_frame, source_audio, reference_images, width...) map onto this field automatically. Use 'custom' for workflow-specific knobs with no standard equivalent.",
            },
            targets: {
              type: "array",
              description: "Graph locations this field writes. Usually one. Must point at literal inputs. Leave empty for a *_path_list field and use `slots` instead.",
              items: {
                type: "object",
                properties: {
                  node_id: { type: "string" },
                  input: { type: "string", description: "Input name on that node, e.g. 'value', 'image', 'megapixels'." },
                },
                required: ["node_id", "input"],
              },
            },
            slots: {
              type: "array",
              description: "REQUIRED for a *_path_list field, ignored otherwise. One entry per numbered position in the variadic group, IN ORDER - position 0 first, because the model addresses references positionally from the prompt (<Picture 1> is slot 0). Positions you don't fill at render time are deleted from the graph.",
              items: {
                type: "object",
                properties: {
                  node_id: { type: "string", description: "The loader node holding this position's file (LoadImage / LoadAudio / LoadVideo)." },
                  input: { type: "string", description: "Literal input on the loader - 'image' for LoadImage, 'audio' for LoadAudio, 'file' for LoadVideo." },
                  consumer_node_id: { type: "string", description: "The node the group belongs to, e.g. the MiniMaxH3ReferenceToVideo node." },
                  consumer_input: { type: "string", description: "The variadic key wiring this position in, e.g. 'ref_images.ref_image_2'. Copy it verbatim from the graph, dot and all." },
                  link_node_id: { type: "string", description: "Only when the loader does NOT wire straight into the group: the adapter node whose output the group key is actually fed from. Typical case is a video slot - LoadVideo → GetVideoComponents → ref_videos.ref_video_0, where node_id is the LoadVideo and link_node_id is the GetVideoComponents. Omit for direct image/audio slots." },
                  link_output: { type: "number", description: "Output index on link_node_id, when the group key reads something other than output 0 (GetVideoComponents emits images at 0, audio at 1). Omit for 0." },
                },
                required: ["node_id", "input", "consumer_node_id", "consumer_input"],
              },
            },
            max_slots: {
              type: "number",
              description: "Optional cap for a *_path_list field when the MODEL accepts more positions than this export wired up (MiniMax H3 takes 9 images / 3 audio; a typical export has 4 / 1). Set it from the node schema and the app clones extra loaders when the caller supplies more references. Omit to stay at exactly the exported slot count.",
            },
            value_type: {
              type: "string",
              enum: ["string", "number", "integer", "boolean", "image_path", "audio_path", "video_path", "image_path_list", "audio_path_list", "video_path_list", "enum"],
              description: "image_path/audio_path/video_path fields are uploaded to ComfyUI before injection - use them for LoadImage/LoadAudio filename slots. The *_path_list variants take an ARRAY and drive a variadic reference group via `slots`.",
            },
            requirement: { type: "string", enum: REQUIREMENTS, description: "always | when_asked | never." },
            guidance: { type: "string", description: "Told verbatim to the generation agent. Say WHEN to set it, not just what it is." },
            unit: {
              type: "string",
              enum: ["seconds", "frames"],
              description: "REQUIRED for role 'duration' or 'frames'. Which unit the TARGET INPUT expects - not which unit you find natural. A primitive feeding a math expression that multiplies by fps expects SECONDS; a latent length or frame_count input expects FRAMES. Getting this wrong makes every length request off by a factor of the frame rate.",
            },
            default: { description: "Value used when requirement is 'always' and the caller omitted it." },
            min: { type: "number" },
            max: { type: "number" },
            enum_values: { type: "array", items: { type: "string" }, description: "Allowed values when value_type is enum." },
          },
          required: ["key", "label", "role", "targets", "value_type", "requirement", "guidance"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "remove_field",
        description: "Drop a field from the draft map.",
        parameters: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "set_workflow_meta",
        description: "Set the workflow's type, output node, agent-facing description, or a note shown in the mapping panel.",
        parameters: {
          type: "object",
          properties: {
            workflow_type: {
              type: "string",
              enum: ["t2v", "i2v", "fflf", "ia2v", "t2va", "i2va", "r2v", "t2i", "i2i", "t2m", "tts"],
              description: "t2va/i2va = the model emits its own synchronized AUDIO alongside the video. ia2v = the user supplies audio the model animates to. r2v = reference-to-video: a SET of reference images (plus optional reference audio) in a variadic group, and the model emits its own audio. t2v/i2v = silent.",
            },
            output_node_id: { type: "string", description: "Node whose output is polled for the result." },
            description: { type: "string", description: "Shown to the generation agent when it picks a workflow." },
            fps: { type: "number", description: "The workflow's frame rate. Used to convert between seconds and frames when the caller supplies the other unit. Read it off the video-combining node (fps / frame_rate) rather than assuming 24." },
            notes: { type: "string", description: "Free-text note for the human, shown in the mapping panel." },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "dry_run",
        description: "Apply placeholder values for every settable field and report exactly which nodes would change. Proves the map writes where you think it does, and catches targets that silently hit nothing. No render, no GPU.",
        parameters: {
          type: "object",
          properties: {
            include_optional: { type: "boolean", description: "Also fill 'when_asked' fields (default true), to check them too." },
          },
        },
      },
    },
    {
      type: "function" as const,
      function: {
        name: "ask_user",
        description: "Ask the human a question and END YOUR TURN. Use for genuine ambiguity about intent that inspection cannot settle. Must be your only tool call in the batch.",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string", description: "The question. Be specific about which node/field it concerns." },
            options: {
              type: "array",
              items: { type: "string" },
              description: "Suggested answers, rendered as clickable chips. For requirement questions use: Always, Only when I ask, Never.",
            },
          },
          required: ["question"],
        },
      },
    },
  ];
}

// --- Tool execution ---

interface ToolResult { success: boolean; result: unknown }

function toField(args: Record<string, any>): InputField {
  return {
    key: String(args.key ?? "").trim(),
    label: String(args.label ?? args.key ?? "").trim(),
    role: args.role ?? "custom",
    targets: (args.targets ?? []).map((t: any) => ({ nodeId: String(t.node_id ?? t.nodeId), input: String(t.input) })),
    ...(Array.isArray(args.slots) && args.slots.length
      ? {
          slots: args.slots.map((s: any) => {
            const link = s.link_node_id ?? s.linkNodeId;
            const linkOutput = s.link_output ?? s.linkOutput;
            return {
              nodeId: String(s.node_id ?? s.nodeId),
              input: String(s.input),
              consumerNodeId: String(s.consumer_node_id ?? s.consumerNodeId),
              consumerInput: String(s.consumer_input ?? s.consumerInput),
              ...(link ? { linkNodeId: String(link) } : {}),
              ...(typeof linkOutput === "number" ? { linkOutput } : {}),
            };
          }),
        }
      : {}),
    ...(typeof args.max_slots === "number" ? { maxSlots: args.max_slots } : {}),
    valueType: args.value_type ?? args.valueType ?? "string",
    requirement: REQUIREMENTS.includes(args.requirement) ? args.requirement : "when_asked",
    guidance: String(args.guidance ?? ""),
    ...(args.unit === "seconds" || args.unit === "frames" ? { unit: args.unit } : {}),
    ...(args.default !== undefined ? { default: args.default } : {}),
    ...(typeof args.min === "number" ? { min: args.min } : {}),
    ...(typeof args.max === "number" ? { max: args.max } : {}),
    ...(Array.isArray(args.enum_values) ? { enumValues: args.enum_values.map(String) } : {}),
  };
}

/**
 * Placeholder values for a dry run - shaped per value type so coercion behaves.
 * Numbers prefer the declared default, then the midpoint of the range: falling
 * back to `min` produces diffs like "8 → 0.21" that read as a bug rather than a
 * placeholder, and the dry run is the surface where the user decides whether to
 * trust the mapping.
 */
function placeholderNumber(field: InputField, fallback: number): number {
  if (typeof field.default === "number") return field.default;
  if (typeof field.min === "number" && typeof field.max === "number") {
    return (field.min + field.max) / 2;
  }
  return field.min ?? fallback;
}

function placeholderFor(field: InputField): unknown {
  switch (field.valueType) {
    // Two entries, deliberately: one would exercise filling but not pruning,
    // and pruning is the half that goes wrong silently.
    case "image_path_list": return ["/dry-run/ref-a.png", "/dry-run/ref-b.png"];
    case "audio_path_list": return ["/dry-run/ref-a.wav"];
    case "video_path_list": return ["/dry-run/ref-a.mp4"];
    case "image_path": return "/dry-run/placeholder.png";
    case "audio_path": return "/dry-run/placeholder.wav";
    case "video_path": return "/dry-run/placeholder.mp4";
    case "number": return placeholderNumber(field, 1.5);
    case "integer": return Math.round(placeholderNumber(field, 2));
    case "boolean": return true;
    case "enum": return field.enumValues?.[0] ?? field.default ?? "option";
    default: return "DRY_RUN_PLACEHOLDER";
  }
}

export function makeMappingToolExecutor(session: MappingSession) {
  return async function executeTool(name: string, args: Record<string, any>): Promise<ToolResult> {
    try {
      switch (name) {
        case "find_nodes":
          return { success: true, result: { nodes: findNodes(session.workflowJson, String(args.query ?? "")) } };

        case "inspect_node": {
          const node = inspectNode(session.workflowJson, String(args.node_id));
          if (!node) return { success: false, result: `Node ${args.node_id} does not exist in this workflow.` };
          return { success: true, result: node };
        }

        case "get_node_schema": {
          const nodeSchema = await fetchNodeSchema(session.baseUrl, String(args.class_type));
          if (!nodeSchema) {
            return {
              success: true,
              result: {
                available: false,
                note: `No schema for "${args.class_type}" - the ComfyUI server at ${session.baseUrl} is unreachable, or does not have this node class installed. Fall back to reading the graph.`,
              },
            };
          }
          return { success: true, result: { available: true, ...nodeSchema } };
        }

        case "list_mapped_workflows": {
          const rows = await db.select().from(schema.workflows).where(
            and(eq(schema.workflows.mapStatus, "confirmed"), ne(schema.workflows.id, session.workflowId)),
          );
          const maps = (rows as Array<typeof schema.workflows.$inferSelect>).map((r) => {
            const m = parseInputMap(r.inputMap);
            return {
              name: r.name,
              type: r.workflowType,
              fields: (m?.fields ?? []).map((f) => ({
                key: f.key, role: f.role, requirement: f.requirement, valueType: f.valueType, guidance: f.guidance,
              })),
            };
          }).filter((r) => r.fields.length > 0);
          return { success: true, result: { count: maps.length, workflows: maps } };
        }

        case "set_field": {
          const field = toField(args);
          if (!field.key) return { success: false, result: "set_field requires a non-empty key." };

          // Validate this field alone so its issues aren't buried under the
          // rest of the draft's.
          const probe: WorkflowInputMap = { version: 1, fields: [field] };
          const { issues } = validateInputMap(probe, session.workflowJson);
          const errors = issues.filter((i) => i.severity === "error");
          if (errors.length > 0) {
            return {
              success: false,
              result: {
                rejected: field.key,
                errors: errors.map((e) => ({ message: e.message, suggestion: e.suggestion })),
              },
            };
          }

          const idx = session.draft.fields.findIndex((f) => f.key === field.key);
          if (idx >= 0) session.draft.fields[idx] = field;
          else session.draft.fields.push(field);

          const warnings = issues.filter((i) => i.severity === "warning").map((w) => w.message);
          return {
            success: true,
            result: {
              saved: field.key,
              requirement: field.requirement,
              targets: field.targets.map((t) => `${t.nodeId}.${t.input}`),
              ...(warnings.length ? { warnings } : {}),
              fieldCount: session.draft.fields.length,
            },
          };
        }

        case "remove_field": {
          const key = String(args.key ?? "");
          const before = session.draft.fields.length;
          session.draft.fields = session.draft.fields.filter((f) => f.key !== key);
          if (session.draft.fields.length === before) {
            return { success: false, result: `No field named "${key}" in the draft.` };
          }
          return { success: true, result: { removed: key, fieldCount: session.draft.fields.length } };
        }

        case "set_workflow_meta": {
          if (args.workflow_type) session.meta.workflowType = String(args.workflow_type);
          if (args.description) session.meta.description = String(args.description);
          if (args.output_node_id) session.draft.outputNodeId = String(args.output_node_id);
          if (typeof args.fps === "number" && args.fps > 0) session.draft.fps = args.fps;
          if (args.notes) session.draft.notes = String(args.notes);
          return { success: true, result: { updated: Object.keys(args) } };
        }

        case "dry_run": {
          const includeOptional = args.include_optional !== false;
          const result = await runDryRun(session, includeOptional);
          return { success: true, result };
        }

        case "ask_user": {
          const question = String(args.question ?? "").trim();
          if (!question) return { success: false, result: "ask_user requires a question." };
          session.pendingQuestion = {
            question,
            options: Array.isArray(args.options) ? args.options.map(String) : [],
          };
          // The turn ends here; the loop unwinds via the closed-controller check.
          return { success: true, result: { asked: question, note: "Turn ended - awaiting the user's reply." } };
        }

        default:
          return { success: false, result: `Unknown tool: ${name}` };
      }
    } catch (err) {
      return { success: false, result: `${name} failed: ${(err as Error).message}` };
    }
  };
}

/**
 * Apply placeholders and diff. Uploads are stubbed - a dry run must never touch
 * the ComfyUI server, both so it stays instant and so it works with the server
 * offline.
 */
export async function runDryRun(session: MappingSession, includeOptional = true) {
  const before = JSON.parse(session.workflowJson);
  const after = JSON.parse(session.workflowJson);

  const { validFields, issues } = validateInputMap(session.draft, session.workflowJson);
  const usable = validFields.filter(
    (f) => f.requirement === "always" || (includeOptional && f.requirement === "when_asked"),
  );

  const values: Record<string, unknown> = {};
  for (const f of usable) values[f.key] = placeholderFor(f);

  // A reference list excluded from this run (required-only mode) still has to
  // be shown as PRUNED, because that is what a real render does with one - see
  // resolveFieldValues. Reporting it as untouched would tell the user the
  // opposite of the truth about their unused reference slots.
  for (const f of validFields) {
    if (isListField(f) && !(f.key in values)) values[f.key] = [];
  }

  const { applied, slotPlans } = await applyInputMap(
    after,
    { version: 1, fields: validFields },
    values,
    {
      uploadImage: async (p) => `dry-run-${p.split("/").pop()}`,
      uploadAudio: async (p) => `dry-run-${p.split("/").pop()}`,
    },
  );

  const diff = diffWorkflow(before, after);
  const touchedKeys = new Set(applied.map((a) => a.fieldKey));
  const silent = usable.filter((f) => !touchedKeys.has(f.key)).map((f) => f.key);

  return {
    fieldsApplied: usable.length,
    nodesChanged: diff.length,
    diff: diff.map((d) => ({
      node: `${d.nodeId} (${d.classType}${d.nodeTitle ? ` - ${d.nodeTitle}` : ""})`,
      input: d.input,
      before: d.before,
      after: d.after,
    })),
    // The dry run fills a list field with two placeholders, so this reports what
    // a two-reference render would prune. That is the number to sanity-check:
    // if a group has four slots and this says nothing was pruned, the slots were
    // mapped wrong and every render will carry stowaway references.
    ...(slotPlans.length
      ? {
          referenceSlots: slotPlans.map((p) => ({
            field: p.fieldKey,
            filled: p.filled,
            prunedGroupKeys: p.prunedKeys,
            deletedLoaderNodes: p.removedNodes,
            keptBecauseStillWired: p.keptNodes,
            clonedSlots: p.addedKeys,
          })),
        }
      : {}),
    // A field that wrote nowhere is the exact failure this whole feature exists
    // to prevent, so call it out rather than reporting a clean run.
    fieldsThatWroteNothing: silent,
    validationIssues: issues.map((i) => ({ severity: i.severity, field: i.fieldKey, message: i.message, suggestion: i.suggestion })),
  };
}

// --- Turn runner ---

/**
 * The opening message. Front-loading the digest means the agent almost never
 * needs a find_nodes round-trip just to see what it's working with.
 */
export async function buildOpeningBrief(session: MappingSession, trigger: string, context?: string | null): Promise<string> {
  const { nodes, summary } = buildGraphDigest(session.workflowJson);
  const schemasUp = await objectInfoAvailable(session.baseUrl);

  const triggerLine = {
    upload: "The user just uploaded this workflow.",
    replace: "The user just replaced this workflow's JSON - the previous map may no longer fit.",
    manual: "The user asked to (re)map this workflow.",
    failure: "A generation using this workflow FAILED. Fix the mapping so it can't fail that way again.",
  }[trigger] ?? "The user asked to map this workflow.";

  return [
    `WORKFLOW: "${session.workflowName}" (current type: ${session.workflowType})`,
    triggerLine,
    context ? `\nCONTEXT:\n${context}` : "",
    schemasUp
      ? `\nThe ComfyUI server at ${session.baseUrl} is reachable - get_node_schema will return real node schemas. Use it.`
      : `\nNOTE: the ComfyUI server at ${session.baseUrl} is NOT reachable, so get_node_schema will return nothing. Work from the graph alone and be explicit in your summary about which requirement levels you inferred rather than confirmed.`,
    session.draft.fields.length > 0
      ? `\nThere is an existing draft with ${session.draft.fields.length} field(s): ${summarizeMap(session.draft)}. Revise it rather than starting over.`
      : "",
    `\nGRAPH DIGEST - ${summary}`,
    "Each node lists its literal (targetable) inputs, its links (input ← upstream node:slot), and its consumers (which nodes read it).",
    "```json",
    JSON.stringify(nodes, null, 1),
    "```",
  ].filter(Boolean).join("\n");
}

/**
 * Run one turn. Returns when the agent either answers without tools or calls
 * ask_user. Mutates `session.draft` and `session.messages` in place.
 */
export async function runMappingTurn(
  session: MappingSession,
  sse: SSEController,
  userMessage: string | null,
): Promise<{ askedUser: boolean }> {
  if (session.messages.length === 0) {
    const custom = await getCustomSystemPrompt("workflowMap");
    session.messages.push({ role: "system", content: custom ?? MAPPING_SYSTEM });
  }
  if (userMessage) {
    session.messages.push({ role: "user", content: userMessage });
  }

  session.pendingQuestion = null;
  const executeTool = makeMappingToolExecutor(session);
  const override = await getSubAgentConfigOverride("workflowMap");

  // Wrapper controller: ask_user ends the turn by making the loop see a closed
  // stream, without actually closing the real SSE stream (the panel still needs
  // the question and the final events).
  let yielded = false;
  const wrapped: SSEController = {
    send: (event, data) => sse.send(event, data),
    isClosed: () => yielded || sse.isClosed(),
  };

  await runAgenticLoop(wrapped, {
    conversation: session.messages,
    tools: getMappingToolDefinitions(),
    callLLM: (conv, tools) => streamChat(conv as any, tools as any, override),
    executeTool: async (name, args) => {
      const result = await executeTool(name, args);
      if (name === "ask_user" && result.success) yielded = true;
      return result;
    },
    maxTurns: 20,
  });

  // Backfill any tool call the loop skipped when it unwound mid-batch. Without
  // this the transcript carries an assistant message whose tool_calls have no
  // matching tool results, and strict providers reject the next turn outright.
  backfillOrphanedToolCalls(session.messages);

  return { askedUser: !!session.pendingQuestion };
}

export function backfillOrphanedToolCalls(messages: AgenticMessage[]): void {
  const answered = new Set(
    messages.filter((m) => m.role === "tool" && m.tool_call_id).map((m) => m.tool_call_id as string),
  );
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "assistant" || !msg.tool_calls?.length) continue;
    for (const tc of msg.tool_calls) {
      if (answered.has(tc.id)) continue;
      answered.add(tc.id);
      messages.splice(i + 1, 0, {
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          success: false,
          result: "Skipped: the turn ended when you called ask_user. Re-issue this call if you still need it.",
        }),
      });
      i++;
    }
  }
}

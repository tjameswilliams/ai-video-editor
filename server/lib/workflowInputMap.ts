/**
 * The workflow input map: a declarative, per-workflow description of which
 * graph inputs the agent may set, and when.
 *
 * WHY THIS EXISTS. `analyzeWorkflow` guesses roles from node class names and
 * titles against fixed lookup tables. That works for the workflows those tables
 * were written against and silently fails for everything else - the failure
 * mode is a null node id, which `prepareWorkflow` skips with a console warning
 * while rendering the prompt that happened to be baked into the JSON at export
 * time. Worse, the distinction this file exists to capture - "always set the
 * reference image, but only set the reference audio when the user asks for
 * lip-sync" - is a fact about *intent*, not about graph structure. No table of
 * class names can recover it, because both slots are a `LoadAudio`/`LoadImage`
 * feeding an optional input group.
 *
 * So the map is authored per workflow (by the mapping agent, confirmed by the
 * user) and stored on the row. Each field names a value the agent can pass,
 * points at concrete `(nodeId, input)` targets, and carries a requirement level
 * that decides whether omitting it is fine, an error, or irrelevant.
 */

export type FieldRequirement = "always" | "when_asked" | "never";

export type FieldValueType =
  | "string" | "number" | "integer" | "boolean"
  | "image_path" | "audio_path" | "video_path"
  | "image_path_list" | "audio_path_list" | "video_path_list"
  | "enum";

/**
 * Semantic role. Its job is to let the *existing* named tool parameters
 * (`prompt`, `start_frame`, `source_audio`, `width`, …) keep working against a
 * mapped workflow: params are matched onto fields by role, so a mapped i2v
 * workflow still responds to `generate_video({ start_frame })` with no caller
 * changes. "custom" fields have no named param and are reachable only through
 * the `workflow_inputs` passthrough.
 */
export type FieldRole =
  | "prompt" | "negative_prompt"
  | "image" | "end_image" | "audio" | "voice" | "video"
  | "reference_images" | "reference_audios" | "reference_videos"
  | "width" | "height" | "duration" | "frames" | "fps"
  | "seed" | "steps" | "cfg"
  | "custom";

export interface InputTarget {
  nodeId: string;
  /** Input name on that node, e.g. "value", "image", "megapixels". */
  input: string;
}

/**
 * One position in a variadic reference group.
 *
 * ComfyUI's newer multi-input nodes expose a *group* of numbered slots, wired
 * with dotted keys - MiniMax H3's reference-to-video node carries
 * `ref_images.ref_image_0` … `ref_image_3`, each linked to its own LoadImage.
 * A slot is therefore two places at once: the loader that holds the file, and
 * the link on the consumer that admits it to the group.
 *
 * Both halves matter, and the second is the one a plain `InputTarget` can't
 * express. Filling only slots 0-1 of four and stopping leaves slots 2-3 still
 * wired to whatever images were baked in at export time - the model dutifully
 * conditions on two strangers' pictures. Pruning means deleting the consumer's
 * link key, which is why a slot has to know where it plugs in, not just where
 * its file lives.
 */
export interface InputSlot {
  /** Loader node holding the file (LoadImage / LoadAudio / LoadVideo). */
  nodeId: string;
  /** Literal input on the loader - "image" for LoadImage, "audio" for LoadAudio. */
  input: string;
  /** Node consuming this slot - the generator the group belongs to. */
  consumerNodeId: string;
  /** Variadic key on the consumer, e.g. "ref_images.ref_image_2". */
  consumerInput: string;
  /**
   * The node whose OUTPUT actually feeds the consumer, when the loader doesn't
   * wire straight in. Defaults to `nodeId`.
   *
   * Image and audio slots are direct: LoadImage → the group key. Video is not.
   * A LoadVideo emits a VIDEO object, and the reference group wants frames, so
   * the graph runs LoadVideo → GetVideoComponents → `ref_videos.ref_video_0`.
   * Without this the slot engine would re-assert the group key as a link to the
   * LoadVideo itself, handing the generator a VIDEO where it expects IMAGE, and
   * would leave the orphaned GetVideoComponents behind when pruning.
   */
  linkNodeId?: string;
  /** Output index on `linkNodeId`. Defaults to 0. */
  linkOutput?: number;
}

/**
 * Unit for length-valued fields. Workflows disagree: LTX wants a frame count
 * (121), MiniMax wants seconds (8), and nothing in the graph distinguishes
 * "121" from "121 seconds". Declaring the unit lets us convert whichever the
 * caller supplied into whichever the workflow wants, instead of silently
 * ignoring a mismatch - which is what happened before, in both directions.
 */
export type FieldUnit = "seconds" | "frames";

export interface InputField {
  /** snake_case identifier the agent passes in `workflow_inputs`. Unique per map. */
  key: string;
  /** Human label for the mapping table. */
  label: string;
  role: FieldRole;
  /**
   * Usually one target. Multiple exist for values a workflow duplicates across
   * nodes (e.g. an fps primitive read by both the video combiner and a math
   * node) - all targets are written together so they can't drift apart.
   */
  targets: InputTarget[];
  /**
   * Ordered positions for a `*_path_list` field. Required for those and unused
   * by every other value type. Order is meaningful: the model addresses
   * references positionally from the prompt (`<Picture 1>` is slot 0), and in
   * the MiniMax graph slot 0 additionally drives the output resolution through
   * the scale → GetImageSize chain.
   */
  slots?: InputSlot[];
  /**
   * Cap when growing the group past its exported slots. A workflow exported
   * with four image slots can still accept the model's full nine; setting this
   * lets the app clone extra loaders. Defaults to `slots.length` - i.e. no
   * growth unless the mapping agent deliberately opts in.
   */
  maxSlots?: number;
  valueType: FieldValueType;
  requirement: FieldRequirement;
  /** Told verbatim to the generation agent - say *when* to set it, not just what it is. */
  guidance: string;
  /**
   * Unit for `duration` / `frames` fields. Omitted for everything else. When
   * absent it is inferred from the role (duration→seconds, frames→frames),
   * but declaring it explicitly is what makes conversion trustworthy.
   */
  unit?: FieldUnit;
  /** Value to use when the field is `always` but the caller omitted it. */
  default?: unknown;
  min?: number;
  max?: number;
  enumValues?: string[];
}

export interface WorkflowInputMap {
  version: 1;
  fields: InputField[];
  /**
   * The workflow's frame rate, used to convert between seconds and frames.
   * Set by the mapping agent; falls back to detectFps() over the graph, then 24.
   */
  fps?: number;
  /** Output node to poll for results. Falls back to the row's outputNodeId. */
  outputNodeId?: string | null;
  /** Free-text note from the mapping agent, shown in the panel. */
  notes?: string;
}

export const EMPTY_MAP: WorkflowInputMap = { version: 1, fields: [] };

export function parseInputMap(raw: string | null | undefined): WorkflowInputMap | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.fields)) return null;
    return {
      version: 1,
      fields: parsed.fields,
      fps: typeof parsed.fps === "number" ? parsed.fps : undefined,
      outputNodeId: parsed.outputNodeId ?? null,
      notes: parsed.notes,
    };
  } catch {
    return null;
  }
}

/** True when the map has at least one field - an empty map is not worth using. */
export function isUsableMap(map: WorkflowInputMap | null): map is WorkflowInputMap {
  return !!map && Array.isArray(map.fields) && map.fields.length > 0;
}

// --- Validation ---

export type IssueSeverity = "error" | "warning";

export interface MapIssue {
  severity: IssueSeverity;
  fieldKey: string | null;
  message: string;
  /** A concrete correction the agent can apply, when we can compute one. */
  suggestion?: string;
}

export interface ValidationResult {
  issues: MapIssue[];
  /** Fields with no `error` issue - the subset safe to use for injection. */
  validFields: InputField[];
}

type GraphNode = { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
type Graph = Record<string, GraphNode>;

function isLink(v: unknown): v is [string, number] {
  return Array.isArray(v) && typeof v[0] === "string";
}

// --- List (variadic reference group) fields ---

const LIST_TYPES: FieldValueType[] = ["image_path_list", "audio_path_list", "video_path_list"];

export function isListField(field: InputField): boolean {
  return LIST_TYPES.includes(field.valueType);
}

/** What the model calls this field's references in the prompt. */
export function promptTagFor(field: InputField): string {
  switch (field.valueType) {
    case "audio_path_list": return "Audio";
    case "video_path_list": return "Video";
    default: return "Picture";
  }
}

/** The single-value media type a list field's entries are, for upload routing. */
export function listEntryType(field: InputField): FieldValueType {
  switch (field.valueType) {
    case "image_path_list": return "image_path";
    case "audio_path_list": return "audio_path";
    default: return "video_path";
  }
}

/** How many slots this field may occupy, including ones we'd have to clone. */
export function slotCapacity(field: InputField): number {
  const declared = field.slots?.length ?? 0;
  return Math.max(declared, field.maxSlots ?? declared);
}

/**
 * Coerce whatever the caller passed into an ordered list of paths.
 *
 * Agents pass a single path as often as an array when a workflow wants one
 * reference, and a JSON string when their tool-call serializer flattens it.
 * Accepting all three costs a few lines and removes an entire class of
 * "reference silently ignored" reports.
 */
export function normalizeList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  const str = String(value).trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean);
    } catch { /* not JSON - treat as a lone path below */ }
  }
  return [str];
}

/**
 * Validate a map against the graph it claims to describe.
 *
 * The check that earns its keep is the link check. In ComfyUI's API format an
 * input is either a literal or a `[nodeId, slot]` link. An LLM reading this
 * graph sees `"prompt"` on the MiniMax node and naturally targets it - but that
 * input is a *link* to the string primitive that actually holds the text.
 * Writing a literal there orphans the upstream node and quietly changes the
 * graph's topology. So we reject it as an error and point at the upstream node,
 * which is nearly always the correct target.
 */
export function validateInputMap(map: WorkflowInputMap, workflowJson: string): ValidationResult {
  const issues: MapIssue[] = [];
  let graph: Graph;
  try {
    graph = JSON.parse(workflowJson);
  } catch {
    return { issues: [{ severity: "error", fieldKey: null, message: "Workflow JSON is not parseable." }], validFields: [] };
  }

  const seenKeys = new Set<string>();
  const validFields: InputField[] = [];

  for (const field of map.fields) {
    const fieldIssues: MapIssue[] = [];

    if (!field.key || !/^[a-z][a-z0-9_]*$/.test(field.key)) {
      fieldIssues.push({ severity: "error", fieldKey: field.key ?? null, message: `Field key "${field.key}" must be snake_case.` });
    }
    if (seenKeys.has(field.key)) {
      fieldIssues.push({ severity: "error", fieldKey: field.key, message: `Duplicate field key "${field.key}".` });
    }
    seenKeys.add(field.key);

    if (isListField(field)) {
      fieldIssues.push(...validateSlots(field, graph));
    } else if (!Array.isArray(field.targets) || field.targets.length === 0) {
      fieldIssues.push({ severity: "error", fieldKey: field.key, message: `Field "${field.key}" has no targets.` });
    }

    // A length field with no declared unit still works - unitOf() infers from
    // the role - but the inference is a guess, and a wrong one scales every
    // length request by the frame rate. Warn so it gets pinned down.
    if (isLengthField(field) && !field.unit) {
      fieldIssues.push({
        severity: "warning",
        fieldKey: field.key,
        message: `"${field.key}" is a length field with no declared unit; assuming ${unitOf(field)} from its "${field.role}" role.`,
        suggestion: `Set unit explicitly to "seconds" or "frames" - whichever the target input expects.`,
      });
    }

    for (const target of field.targets ?? []) {
      const node = graph[target.nodeId];
      if (!node) {
        fieldIssues.push({
          severity: "error",
          fieldKey: field.key,
          message: `Field "${field.key}" targets node ${target.nodeId}, which does not exist in this workflow.`,
        });
        continue;
      }
      const current = node.inputs?.[target.input];
      if (current === undefined) {
        // Optional inputs are frequently absent from an exported graph, so this
        // is survivable - ComfyUI accepts the key when we add it. Still worth
        // flagging: it's equally often a hallucinated input name.
        fieldIssues.push({
          severity: "warning",
          fieldKey: field.key,
          message: `Node ${target.nodeId} (${node.class_type}) has no input "${target.input}" in the exported graph. It will be added at render time - confirm the name against the node's schema.`,
        });
        continue;
      }
      if (isLink(current)) {
        const upstreamId = current[0];
        const upstream = graph[upstreamId];
        const upstreamLiteral = upstream?.inputs
          ? Object.entries(upstream.inputs).find(([, v]) => !isLink(v))
          : undefined;
        fieldIssues.push({
          severity: "error",
          fieldKey: field.key,
          message: `Node ${target.nodeId}.${target.input} is wired from node ${upstreamId} (${upstream?.class_type ?? "unknown"}), not a literal. Writing here would disconnect the graph.`,
          suggestion: upstreamLiteral
            ? `Target node ${upstreamId}.${upstreamLiteral[0]} instead - that is the literal feeding this input.`
            : `Target the literal input on node ${upstreamId} instead.`,
        });
      }
    }

    issues.push(...fieldIssues);
    if (!fieldIssues.some((i) => i.severity === "error")) validFields.push(field);
  }

  if (map.outputNodeId && !graph[map.outputNodeId]) {
    issues.push({ severity: "error", fieldKey: null, message: `outputNodeId ${map.outputNodeId} does not exist in this workflow.` });
  }

  return { issues, validFields };
}

/**
 * Validate a list field's slots.
 *
 * The consumer check is deliberately the inverse of the ordinary target check:
 * a normal field must point at a LITERAL, but a slot's consumer key must be a
 * LINK - that's what wires the loader into the group. A literal there means the
 * mapping agent pointed at the wrong half of the slot, and pruning it would
 * change the graph's shape rather than just dropping a reference.
 */
/**
 * Check that the slot ARRAY order matches the group's own numbering.
 *
 * The graph is zero-indexed (`ref_images.ref_image_0`) while the model addresses
 * references one-indexed from the prompt (`<Picture 1>`). That offset is not a
 * bug on its own - the model numbers by CONNECTION ORDER, so slot 0 is
 * <Picture 1> - but it only holds while the two orderings agree.
 *
 * Nothing else enforces that. `slots` is authored by the mapping agent from a
 * graph whose keys are unordered object properties, and a plausible mistake
 * (listing them as inspected, or sorting `_10` before `_2` as strings) puts
 * reference_images[0] into `ref_image_2`. The model still calls the first
 * connected image <Picture 1>, so every prompt written against the intended
 * numbering now describes the wrong picture - silently, with a perfectly
 * valid-looking graph. Hence an error rather than a warning.
 */
function checkSlotOrder(field: InputField, slots: InputSlot[]): MapIssue[] {
  const issues: MapIssue[] = [];
  const indices = slots.map((s) => {
    const m = /_(\d+)$/.exec(s.consumerInput);
    return m ? Number(m[1]) : null;
  });

  if (indices.some((i) => i === null)) return issues; // unnumbered group; nothing to order

  const nums = indices as number[];
  const ascending = nums.every((n, i) => i === 0 || n > nums[i - 1]);
  if (!ascending) {
    const sorted = [...slots].sort((a, b) =>
      Number(/_(\d+)$/.exec(a.consumerInput)![1]) - Number(/_(\d+)$/.exec(b.consumerInput)![1]),
    );
    issues.push({
      severity: "error",
      fieldKey: field.key,
      message:
        `"${field.key}" lists its slots out of order (${nums.join(", ")}). The first entry receives the first reference and the model calls that <Picture 1>, ` +
        `so an out-of-order list silently points every prompt reference at the wrong image.`,
      suggestion: `Order the slots by their group index: ${sorted.map((s) => s.consumerInput).join(", ")}.`,
    });
  }

  if (nums.length > 0 && nums[0] !== 0) {
    issues.push({
      severity: "warning",
      fieldKey: field.key,
      message: `"${field.key}" starts at group index ${nums[0]} rather than 0. That is usually a missed slot - confirm the group has no earlier position wired in the graph.`,
    });
  }

  const gaps = nums.filter((n, i) => i > 0 && n !== nums[i - 1] + 1);
  if (ascending && gaps.length > 0) {
    issues.push({
      severity: "warning",
      fieldKey: field.key,
      message: `"${field.key}" has gaps in its group numbering (${nums.join(", ")}). Filling it leaves unused indices between used ones; the model still counts references by connection order, so <Picture N> follows POSITION IN YOUR LIST, not the group index.`,
    });
  }

  return issues;
}

function validateSlots(field: InputField, graph: Graph): MapIssue[] {
  const issues: MapIssue[] = [];
  const slots = field.slots ?? [];

  if (slots.length === 0) {
    issues.push({
      severity: "error",
      fieldKey: field.key,
      message: `Field "${field.key}" is a ${field.valueType} but declares no slots.`,
      suggestion: `List fields need a "slots" array - one entry per numbered position in the group, each naming the loader node and the consumer's variadic key (e.g. 136 / "ref_images.ref_image_0").`,
    });
    return issues;
  }

  if (field.maxSlots !== undefined && field.maxSlots < slots.length) {
    issues.push({
      severity: "warning",
      fieldKey: field.key,
      message: `"${field.key}" declares maxSlots ${field.maxSlots} but ${slots.length} slots exist in the graph; the extra slots can still be filled.`,
    });
  }

  issues.push(...checkSlotOrder(field, slots));

  const seen = new Set<string>();
  slots.forEach((slot, index) => {
    const where = `"${field.key}" slot ${index}`;

    const loader = graph[slot.nodeId];
    if (!loader) {
      issues.push({ severity: "error", fieldKey: field.key, message: `${where} loads from node ${slot.nodeId}, which does not exist in this workflow.` });
      return;
    }
    const loaderValue = loader.inputs?.[slot.input];
    if (isLink(loaderValue)) {
      issues.push({
        severity: "error",
        fieldKey: field.key,
        message: `${where} targets ${slot.nodeId}.${slot.input}, which is wired from node ${(loaderValue as [string, number])[0]} rather than holding a filename.`,
        suggestion: `Point the slot at the loader node that actually holds the file (its "image"/"audio" literal).`,
      });
    } else if (loaderValue === undefined) {
      issues.push({
        severity: "warning",
        fieldKey: field.key,
        message: `${where}: node ${slot.nodeId} (${loader.class_type}) has no input "${slot.input}" in the exported graph. It will be added at render time - confirm the name.`,
      });
    }

    const consumer = graph[slot.consumerNodeId];
    if (!consumer) {
      issues.push({ severity: "error", fieldKey: field.key, message: `${where} plugs into node ${slot.consumerNodeId}, which does not exist in this workflow.` });
      return;
    }
    // What the group key is actually wired from: the loader for a direct slot,
    // the adapter node for a slot that goes through one (LoadVideo →
    // GetVideoComponents → ref_videos.ref_video_0).
    const linkNodeId = slot.linkNodeId ?? slot.nodeId;
    if (slot.linkNodeId && !graph[slot.linkNodeId]) {
      issues.push({ severity: "error", fieldKey: field.key, message: `${where} links through node ${slot.linkNodeId}, which does not exist in this workflow.` });
    } else if (slot.linkNodeId && slot.linkNodeId !== slot.nodeId) {
      const adapter = graph[slot.linkNodeId]!;
      const readsLoader = Object.values(adapter.inputs ?? {}).some((v) => isLink(v) && v[0] === slot.nodeId);
      if (!readsLoader) {
        issues.push({
          severity: "error",
          fieldKey: field.key,
          message: `${where} links through node ${slot.linkNodeId} (${adapter.class_type}), but that node does not read the slot's loader ${slot.nodeId}.`,
          suggestion: `linkNodeId must be the node that sits BETWEEN the loader and the group key - the one whose output feeds ${slot.consumerNodeId}.${slot.consumerInput}.`,
        });
      }
    }

    const consumerValue = consumer.inputs?.[slot.consumerInput];
    if (consumerValue === undefined) {
      issues.push({
        severity: "warning",
        fieldKey: field.key,
        message: `${where}: node ${slot.consumerNodeId} has no input "${slot.consumerInput}". Nothing will be pruned for this slot - check the key against the graph.`,
      });
    } else if (!isLink(consumerValue)) {
      issues.push({
        severity: "error",
        fieldKey: field.key,
        message: `${where}: ${slot.consumerNodeId}.${slot.consumerInput} holds a literal, not a link to the loader. A group slot must be wired.`,
      });
    } else if ((consumerValue as [string, number])[0] !== linkNodeId) {
      const actual = (consumerValue as [string, number])[0];
      issues.push({
        severity: "error",
        fieldKey: field.key,
        message: `${where}: ${slot.consumerNodeId}.${slot.consumerInput} is wired from node ${actual} (${graph[actual]?.class_type ?? "unknown"}), not from ${linkNodeId}.`,
        suggestion: graph[actual] && Object.values(graph[actual]!.inputs ?? {}).some((v) => isLink(v) && v[0] === slot.nodeId)
          ? `Node ${actual} sits between the loader and the group. Set this slot's linkNodeId to ${actual}.`
          : `Either point this slot's loader at node ${actual}, or pick the consumer key actually fed by ${slot.nodeId}.`,
      });
    }

    const key = `${slot.consumerNodeId}.${slot.consumerInput}`;
    if (seen.has(key)) {
      issues.push({ severity: "error", fieldKey: field.key, message: `${where} reuses group key ${key}, already claimed by an earlier slot.` });
    }
    seen.add(key);
  });

  return issues;
}

/**
 * Cross-check a map against what its workflow TYPE already implies.
 *
 * Structural requirements the type settles are not a matter of taste: an fflf
 * graph interpolates between two supplied frames, so an optional end frame
 * means every render silently keeps whatever last frame was baked in at export
 * time. That produces a plausible-looking but wrong video rather than an error,
 * which is the worst failure shape available. Warnings, not errors - the user
 * may have a reason, and the panel shows these next to the field.
 */
export function checkTypeExpectations(map: WorkflowInputMap, workflowType: string): MapIssue[] {
  const issues: MapIssue[] = [];
  const byRole = (role: FieldRole) => map.fields.find((f) => f.role === role);

  const expectAlways = (role: FieldRole, type: string, why: string) => {
    const field = byRole(role);
    if (!field) {
      issues.push({
        severity: "warning",
        fieldKey: null,
        message: `This workflow is type ${type} but no field has the "${role}" role. ${why}`,
        suggestion: `Add a field with role "${role}" targeting the relevant loader node.`,
      });
      return;
    }
    if (field.requirement !== "always") {
      issues.push({
        severity: "warning",
        fieldKey: field.key,
        message: `"${field.key}" is the ${role} for a ${type} workflow but is marked ${field.requirement}. ${why}`,
        suggestion: `Set "${field.key}" to Always.`,
      });
    }
  };

  if (workflowType === "fflf") {
    expectAlways("image", "fflf", "Without it the first frame keeps whatever was baked into the workflow.");
    expectAlways("end_image", "fflf", "Without it the last frame keeps whatever was baked into the workflow, so the video drifts toward an unrelated image instead of failing.");
  }
  if (workflowType === "i2v" || workflowType === "i2va" || workflowType === "i2i") {
    expectAlways("image", workflowType, "Without it the source image keeps whatever was baked into the workflow.");
  }
  if (workflowType === "r2v") {
    expectAlways("reference_images", "r2v", "A reference-to-video model conditions on the images it is given; with none supplied every render reuses the references baked in at export time.");
    // Every reference role is fed by a LIST parameter (referenceImagePaths,
    // referenceAudioPaths, referenceVideoPaths), so declaring one as a single
    // path is not merely a capacity limit - the field receives an array it
    // cannot hold, and an unset one is never pruned, leaving the export's own
    // reference wired into every render. An error, because there is no reading
    // of a scalar reference field under which the workflow behaves correctly.
    const REFERENCE_LIST_TYPES: Record<string, FieldValueType> = {
      reference_images: "image_path_list",
      reference_audios: "audio_path_list",
      reference_videos: "video_path_list",
    };
    for (const [role, listType] of Object.entries(REFERENCE_LIST_TYPES)) {
      const field = byRole(role as FieldRole);
      if (!field || isListField(field)) continue;
      issues.push({
        severity: "error",
        fieldKey: field.key,
        message:
          `"${field.key}" has the ${role} role but its type is ${field.valueType}, not ${listType}. ` +
          `The generation agent always passes this as an ARRAY, and its unused positions are never pruned - ` +
          `so leaving it unset keeps whatever the workflow was exported with wired into every render.`,
        suggestion:
          `Set its value type to ${listType} and give it a "slots" array - one entry per numbered position in the group, ` +
          `each naming the loader node and the consumer's group key.`,
      });
    }
    const audio = byRole("reference_audios");
    if (audio && audio.requirement === "always") {
      issues.push({
        severity: "warning",
        fieldKey: audio.key,
        message: `"${audio.key}" is marked Always, but reference audio cannot be used on its own and is optional for this model.`,
        suggestion: `Set "${audio.key}" to Only when I ask.`,
      });
    }
  }

  return issues;
}

// --- Value resolution ---

/**
 * Named generation params, by role. Lets a mapped workflow keep answering the
 * existing tool parameters instead of forcing every caller onto
 * `workflow_inputs`.
 */
const PARAM_ROLE_SOURCES: Array<{ role: FieldRole; param: string }> = [
  { role: "prompt", param: "prompt" },
  { role: "negative_prompt", param: "negativePrompt" },
  { role: "image", param: "sourceImagePath" },
  { role: "end_image", param: "endImagePath" },
  { role: "audio", param: "sourceAudioPath" },
  { role: "voice", param: "voiceFilePath" },
  { role: "reference_images", param: "referenceImagePaths" },
  { role: "reference_audios", param: "referenceAudioPaths" },
  { role: "reference_videos", param: "referenceVideoPaths" },
  { role: "width", param: "width" },
  { role: "height", param: "height" },
  { role: "frames", param: "frames" },
  { role: "duration", param: "duration" },
  { role: "seed", param: "seed" },
  { role: "steps", param: "steps" },
  { role: "cfg", param: "cfg" },
  { role: "fps", param: "fps" },
];

/** Length-valued roles - the ones that need unit handling. */
const LENGTH_ROLES: FieldRole[] = ["duration", "frames"];

export function isLengthField(field: InputField): boolean {
  return LENGTH_ROLES.includes(field.role);
}

/** The unit a field's targets actually expect, inferring from role if undeclared. */
export function unitOf(field: InputField): FieldUnit {
  if (field.unit) return field.unit;
  return field.role === "frames" ? "frames" : "seconds";
}

export const DEFAULT_FPS = 24;

/**
 * Read the workflow's frame rate off the graph. Used when the map doesn't
 * declare one, so seconds↔frames conversion still works on maps written before
 * units existed. Follows one link level, since fps is commonly a primitive
 * feeding the video combiner.
 */
export function detectFps(workflowJson: string): number | null {
  let graph: Graph;
  try { graph = JSON.parse(workflowJson); } catch { return null; }

  const FPS_KEYS = ["fps", "frame_rate", "framerate"];
  for (const node of Object.values(graph)) {
    for (const key of FPS_KEYS) {
      const value = node?.inputs?.[key];
      if (typeof value === "number" && value > 0) return value;
      if (isLink(value)) {
        const upstream = graph[value[0]];
        const primitive = upstream?.inputs?.value;
        if (typeof primitive === "number" && primitive > 0) return primitive;
      }
    }
  }
  return null;
}

/**
 * The frame rate to use for seconds↔frames conversion, best source first.
 *
 * The fps-role field beats a blind graph scan: the mapping agent identified
 * that node deliberately, whereas the scan takes the first plausible-looking
 * `fps`/`frame_rate` key it finds - which can belong to an unrelated preview or
 * encoder node, or be named something the scan doesn't know.
 */
export function resolveFps(map: WorkflowInputMap, workflowJson?: string | null): number {
  if (map.fps) return map.fps;

  const fpsField = map.fields.find((f) => f.role === "fps");
  if (fpsField) {
    if (typeof fpsField.default === "number" && fpsField.default > 0) return fpsField.default;
    if (workflowJson) {
      try {
        const graph = JSON.parse(workflowJson) as Graph;
        for (const target of fpsField.targets) {
          const current = graph[target.nodeId]?.inputs?.[target.input];
          if (typeof current === "number" && current > 0) return current;
        }
      } catch { /* fall through */ }
    }
  }

  return (workflowJson ? detectFps(workflowJson) : null) ?? DEFAULT_FPS;
}

/**
 * Convert a length value between seconds and frames.
 *
 * This is what stops the agent's most common stumble from being silent. Before
 * units, passing `frames: 121` to a workflow whose map declares a seconds
 * `duration` matched no field AND suppressed the legacy frame override, so the
 * value vanished and the clip rendered at its default length. Now it converts.
 */
export function convertLength(value: number, from: FieldUnit, to: FieldUnit, fps: number): number {
  if (from === to) return value;
  return from === "seconds" ? value * fps : value / fps;
}

/**
 * Build the value-per-field record for one render.
 *
 * Precedence: explicit `workflow_inputs` beats a role-matched named param beats
 * the field's default. `never` fields are dropped outright - that is the whole
 * point of the level, so a caller (or a confused agent) passing one must not be
 * able to reach into the graph anyway.
 */
export function resolveFieldValues(
  map: WorkflowInputMap,
  namedParams: Record<string, unknown>,
  workflowInputs: Record<string, unknown> | undefined,
  /** Frame rate for seconds↔frames conversion. Falls back to the map's, then 24. */
  fpsHint?: number | null,
): {
  values: Record<string, unknown>;
  missingRequired: InputField[];
  ignored: string[];
  conversions: string[];
} {
  const values: Record<string, unknown> = {};
  const missingRequired: InputField[] = [];
  const ignored: string[] = [];
  const conversions: string[] = [];

  const fps = map.fps ?? fpsHint ?? DEFAULT_FPS;

  const byKey = new Map(map.fields.map((f) => [f.key, f]));
  for (const key of Object.keys(workflowInputs ?? {})) {
    if (!byKey.has(key)) ignored.push(key);
  }

  for (const field of map.fields) {
    if (field.requirement === "never") {
      if (workflowInputs && workflowInputs[field.key] !== undefined) ignored.push(field.key);
      continue;
    }

    // `workflow_inputs` is keyed by field key, and the contract states that
    // field's unit - so an explicit value is already in the target unit.
    let value: unknown = workflowInputs?.[field.key];

    if (value === undefined) {
      const source = PARAM_ROLE_SOURCES.find((s) => s.role === field.role);
      if (source) value = namedParams[source.param];

      // Named params carry their own unit regardless of what this field wants:
      // `frames` is always a frame count, `duration`/`durationSeconds` always
      // seconds. When the caller used the other one, convert rather than drop.
      if (value === undefined && isLengthField(field)) {
        const target = unitOf(field);
        const fallbacks: Array<{ param: string; unit: FieldUnit }> = [
          { param: "durationSeconds", unit: "seconds" },
          { param: "duration", unit: "seconds" },
          { param: "frames", unit: "frames" },
        ];
        for (const fb of fallbacks) {
          const raw = namedParams[fb.param];
          if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
          const converted = convertLength(raw, fb.unit, target, fps);
          value = converted;
          if (fb.unit !== target) {
            conversions.push(`${field.key}: ${raw} ${fb.unit} → ${round4(converted)} ${target} @ ${fps}fps`);
          }
          break;
        }
      }
    }

    // Reference lists invert the usual rule for an unset optional field.
    //
    // For a scalar, "not supplied" means "leave the workflow's own value" - a
    // megapixel budget or a sampler name is a setting, and the export's value is
    // a sensible one. A reference is not a setting. Leaving an unset reference
    // group alone means the model still receives whatever images and voice the
    // person who exported the workflow happened to have loaded, conditioning a
    // generation nobody asked it to condition. So an unset list resolves to the
    // EMPTY list and the slot engine strips the group, rather than being skipped.
    if (isListField(field)) {
      let list = normalizeList(value);
      if (list.length === 0 && field.default !== undefined && field.requirement === "always") {
        list = normalizeList(field.default);
      }
      if (list.length === 0) {
        if (field.requirement === "always") missingRequired.push(field);
        else values[field.key] = [];
        continue;
      }
      const capacity = slotCapacity(field);
      if (list.length > capacity) {
        conversions.push(`${field.key}: ${list.length} supplied, ${capacity} slots available - dropped the last ${list.length - capacity}`);
        list = list.slice(0, capacity);
      }
      values[field.key] = list;
      continue;
    }

    // A scalar field can never hold an array. ComfyUI reads `["a.mp4"]` in an
    // input as a `[nodeId, slot]` LINK, so an array written to a LoadVideo's
    // filename doesn't fail at the upload - it silently rewires the graph and
    // the prompt is rejected as referencing a node that isn't there.
    //
    // The way in is a map that declares a REFERENCE role with a single-path
    // type: `referenceVideoPaths` is a list by construction, so role-matching
    // hands a list to a field built for one value. Take the first entry (and
    // say what was dropped) rather than writing a link.
    if (Array.isArray(value) || (MEDIA_TYPES.includes(field.valueType) && typeof value === "string" && value.trim().startsWith("["))) {
      const list = normalizeList(value);
      if (list.length > 1) {
        conversions.push(`${field.key}: ${list.length} values supplied but the field holds one - used the first, dropped ${list.length - 1}`);
      }
      value = list[0];
    }

    if (value === undefined || value === null || value === "") {
      if (field.default !== undefined && field.requirement === "always") value = field.default;
    }

    if (value === undefined || value === null || value === "") {
      if (field.requirement === "always") missingRequired.push(field);
      continue;
    }

    values[field.key] = coerceValue(field, value);
  }

  return { values, missingRequired, ignored, conversions };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function coerceValue(field: InputField, value: unknown): unknown {
  switch (field.valueType) {
    case "integer": {
      const n = Math.round(Number(value));
      return clampNumber(field, Number.isFinite(n) ? n : value);
    }
    case "number": {
      const n = Number(value);
      return clampNumber(field, Number.isFinite(n) ? n : value);
    }
    case "boolean":
      return typeof value === "boolean" ? value : value === "true" || value === 1;
    default:
      return value;
  }
}

function clampNumber(field: InputField, value: unknown): unknown {
  if (typeof value !== "number") return value;
  let out = value;
  if (typeof field.min === "number") out = Math.max(field.min, out);
  if (typeof field.max === "number") out = Math.min(field.max, out);
  return out;
}

// --- Injection ---

export interface MediaUploader {
  uploadImage: (path: string) => Promise<string>;
  uploadAudio: (path: string) => Promise<string>;
  uploadVideo: (path: string) => Promise<string>;
}

/** Route a media path to the uploader matching its declared value type. */
function uploadFor(uploader: MediaUploader, valueType: FieldValueType, path: string): Promise<string> {
  switch (valueType) {
    case "image_path": return uploader.uploadImage(path);
    case "video_path": return uploader.uploadVideo(path);
    default: return uploader.uploadAudio(path);
  }
}

const MEDIA_TYPES: FieldValueType[] = ["image_path", "audio_path", "video_path"];

export interface AppliedEntry {
  fieldKey: string;
  nodeId: string;
  input: string;
  value: unknown;
}

/** What the slot engine did to a variadic group, for logging and the dry run. */
export interface SlotPlanLog {
  fieldKey: string;
  filled: number;
  /** Group keys removed from the consumer because no value was supplied. */
  prunedKeys: string[];
  /** Loader nodes deleted outright once nothing referenced them. */
  removedNodes: string[];
  /** Loader nodes kept despite pruning because something else still reads them. */
  keptNodes: string[];
  /** Slots cloned to fit more references than the export had room for. */
  addedKeys: string[];
  /**
   * What the model will call each filled reference, against the group key and
   * file it actually landed in - "<Picture 1> = ref_images.ref_image_0 ←
   * face.png". The graph is 0-indexed and the prompt is 1-indexed, so this is
   * the line that makes an off-by-one visible instead of inferred.
   */
  promptMapping: string[];
}

/**
 * Write resolved values into the graph. Mutates `wf` in place and returns a log
 * of what was written, which the dry run renders and `prepareWorkflow` logs -
 * "which nodes did this actually change" is the question that was previously
 * unanswerable without diffing the executed workflow after the fact.
 */
export async function applyInputMap(
  wf: Record<string, any>,
  map: WorkflowInputMap,
  values: Record<string, unknown>,
  uploader: MediaUploader,
): Promise<{ applied: AppliedEntry[]; slotPlans: SlotPlanLog[] }> {
  const applied: AppliedEntry[] = [];
  const slotPlans: SlotPlanLog[] = [];

  for (const field of map.fields) {
    if (!(field.key in values)) continue;
    let value = values[field.key];

    if (isListField(field)) {
      const plan = await applyListField(wf, field, normalizeList(value), uploader);
      applied.push(...plan.applied);
      slotPlans.push(plan.log);
      continue;
    }

    // Media fields hold a local path; ComfyUI needs a filename in its own input
    // dir, so upload once per field rather than once per target.
    if (MEDIA_TYPES.includes(field.valueType) && typeof value === "string") {
      value = await uploadFor(uploader, field.valueType, value);
    }

    for (const target of field.targets) {
      const node = wf[target.nodeId];
      if (!node) continue;
      if (!node.inputs) node.inputs = {};
      node.inputs[target.input] = value;
      applied.push({ fieldKey: field.key, nodeId: target.nodeId, input: target.input, value });
    }
  }

  return { applied, slotPlans };
}

/**
 * Fill a variadic reference group with `paths`, then take the unused slots out
 * of the graph entirely.
 *
 * Pruning is the whole point. A reference group is not like a scalar input,
 * where leaving it alone means "keep the workflow's default" - leaving a
 * reference slot alone means the model receives an extra conditioning image
 * that has nothing to do with this generation. In the MiniMax H3 export two of
 * the four slots even point at the *same* file, so an unpruned render weights
 * that stray image twice.
 *
 * Deleting the loader node as well as the link matters for a second reason:
 * ComfyUI validates LoadImage filenames against its own input directory, so a
 * slot left pointing at a file that only existed on the machine that exported
 * the workflow can fail the whole prompt.
 */
async function applyListField(
  wf: Record<string, any>,
  field: InputField,
  paths: string[],
  uploader: MediaUploader,
): Promise<{ applied: AppliedEntry[]; log: SlotPlanLog }> {
  const applied: AppliedEntry[] = [];
  const log: SlotPlanLog = {
    fieldKey: field.key, filled: 0, prunedKeys: [], removedNodes: [], keptNodes: [], addedKeys: [], promptMapping: [],
  };

  const entryType = listEntryType(field);
  const upload = (p: string) => uploadFor(uploader, entryType, p);

  const declared = field.slots ?? [];
  const wanted = Math.min(paths.length, slotCapacity(field));

  // Grow first so the fill loop sees a uniform slot list. Cloning can fail
  // (nothing to clone from, unrecognised key shape) - in that case we simply
  // fill what exists rather than aborting a generation over a bonus slot.
  const slots = [...declared];
  for (let i = declared.length; i < wanted; i++) {
    const grown = growSlot(wf, slots, field.key);
    if (!grown) break;
    slots.push(grown);
    log.addedKeys.push(`${grown.consumerNodeId}.${grown.consumerInput}`);
  }

  const fillCount = Math.min(paths.length, slots.length);
  for (let i = 0; i < fillCount; i++) {
    const slot = slots[i];
    const filename = await upload(paths[i]);
    const loader = wf[slot.nodeId];
    if (!loader) continue;
    if (!loader.inputs) loader.inputs = {};
    loader.inputs[slot.input] = filename;
    // A cloned slot's link is written by growSlot; for declared slots the link
    // already exists. Re-assert it so a graph edited since mapping still wires.
    // Video slots reach the group through an adapter node rather than straight
    // from the loader, so link from whatever the slot says feeds the consumer.
    const consumer = wf[slot.consumerNodeId];
    if (consumer) {
      if (!consumer.inputs) consumer.inputs = {};
      consumer.inputs[slot.consumerInput] = [slot.linkNodeId ?? slot.nodeId, slot.linkOutput ?? 0];
    }
    applied.push({ fieldKey: field.key, nodeId: slot.nodeId, input: slot.input, value: filename });
    // i is 0-based (the graph's numbering); the model counts from 1.
    log.promptMapping.push(`<${promptTagFor(field)} ${i + 1}> = ${slot.consumerInput} ← ${filename}`);
    log.filled++;
  }

  for (let i = fillCount; i < slots.length; i++) {
    const slot = slots[i];
    const consumer = wf[slot.consumerNodeId];
    if (consumer?.inputs && slot.consumerInput in consumer.inputs) {
      delete consumer.inputs[slot.consumerInput];
      log.prunedKeys.push(`${slot.consumerNodeId}.${slot.consumerInput}`);
    }
    // Only remove a node once nothing else reads it. In the MiniMax graph slot
    // 0's LoadImage also feeds the scale → GetImageSize chain that sets the
    // output resolution, so a blanket delete would strand width/height.
    //
    // Walk the chain consumer-end first: an adapter like GetVideoComponents is
    // only unreferenced AFTER the group key that read it is gone, and the
    // loader is only unreferenced after the adapter goes.
    for (const nodeId of chainNodes(slot)) {
      if (!wf[nodeId]) continue;
      if (hasConsumers(wf, nodeId)) {
        log.keptNodes.push(nodeId);
        continue;
      }
      delete wf[nodeId];
      log.removedNodes.push(nodeId);
    }
  }

  return { applied, log };
}

/**
 * The slot's nodes from the consumer end back to the loader, which is the order
 * they become unreferenced in when the slot is pruned.
 */
function chainNodes(slot: InputSlot): string[] {
  if (slot.linkNodeId && slot.linkNodeId !== slot.nodeId) return [slot.linkNodeId, slot.nodeId];
  return [slot.nodeId];
}

/** True when any node in the graph links to `nodeId`. */
function hasConsumers(wf: Record<string, any>, nodeId: string): boolean {
  for (const [otherId, node] of Object.entries(wf)) {
    if (otherId === nodeId) continue;
    for (const value of Object.values((node as any)?.inputs ?? {})) {
      if (isLink(value) && value[0] === nodeId) return true;
    }
  }
  return false;
}

/**
 * Add one slot past the exported end of a group by cloning the last loader and
 * wiring it under the next index.
 *
 * A workflow exported with four image slots is not a workflow limited to four -
 * MiniMax H3 takes nine. The group key is a numbered suffix
 * (`ref_images.ref_image_3`), so the next one is derivable. Returns null when
 * the shape isn't recognisable or the loader has wired inputs of its own, since
 * a half-cloned subgraph is worse than one fewer reference.
 */
function growSlot(wf: Record<string, any>, slots: InputSlot[], fieldKey: string): InputSlot | null {
  const last = slots[slots.length - 1];
  if (!last) return null;

  const match = /^(.*_)(\d+)$/.exec(last.consumerInput);
  if (!match) return null;
  const nextKey = `${match[1]}${Number(match[2]) + 1}`;

  const consumer = wf[last.consumerNodeId];
  const template = wf[last.nodeId];
  if (!consumer || !template) return null;
  if (consumer.inputs?.[nextKey] !== undefined) return null; // already occupied
  // Cloning a loader that is itself fed by other nodes would need the whole
  // upstream subgraph copied too. Out of scope - fill fewer slots instead.
  if (Object.values(template.inputs ?? {}).some(isLink)) return null;

  const nextNodeId = () => {
    const ids = Object.keys(wf).map(Number).filter((n) => Number.isFinite(n));
    return String((ids.length ? Math.max(...ids) : 0) + 1);
  };
  const clone = (source: Record<string, any>, id: string, inputs: Record<string, unknown>) => {
    wf[id] = {
      class_type: source.class_type,
      inputs,
      ...(source._meta ? { _meta: { title: `${source._meta.title ?? source.class_type} (${fieldKey} +)` } } : {}),
    };
  };

  const newLoaderId = nextNodeId();
  clone(template, newLoaderId, { ...(template.inputs ?? {}) });

  // A video slot reaches the group through an adapter (LoadVideo →
  // GetVideoComponents), so the clone has to include the adapter and point it at
  // the new loader. Anything more tangled than a single-link adapter is out of
  // scope - fill fewer slots rather than half-copy a subgraph.
  let newLinkId = newLoaderId;
  if (last.linkNodeId && last.linkNodeId !== last.nodeId) {
    const adapter = wf[last.linkNodeId];
    if (!adapter) { delete wf[newLoaderId]; return null; }
    const linkKeys = Object.entries(adapter.inputs ?? {}).filter(([, v]) => isLink(v));
    if (linkKeys.length !== 1 || (linkKeys[0][1] as [string, number])[0] !== last.nodeId) {
      delete wf[newLoaderId];
      return null;
    }
    newLinkId = nextNodeId();
    clone(adapter, newLinkId, { ...(adapter.inputs ?? {}), [linkKeys[0][0]]: [newLoaderId, 0] });
  }

  if (!consumer.inputs) consumer.inputs = {};
  consumer.inputs[nextKey] = [newLinkId, last.linkOutput ?? 0];

  return {
    nodeId: newLoaderId,
    input: last.input,
    consumerNodeId: last.consumerNodeId,
    consumerInput: nextKey,
    ...(newLinkId !== newLoaderId ? { linkNodeId: newLinkId, linkOutput: last.linkOutput ?? 0 } : {}),
  };
}

// --- Dry run ---

export interface WorkflowDiffEntry {
  nodeId: string;
  nodeTitle: string;
  classType: string;
  input: string;
  before: unknown;
  after: unknown;
}

/**
 * Node-by-node diff of literal inputs, plus removals.
 *
 * Removals are not a nicety here: pruning a reference group's unused slots is
 * the single most consequential thing the map does to an r2v workflow, and a
 * diff that only walked the "after" graph showed it as nothing at all.
 */
export function diffWorkflow(before: Record<string, any>, after: Record<string, any>): WorkflowDiffEntry[] {
  const out: WorkflowDiffEntry[] = [];
  for (const [nodeId, afterNode] of Object.entries(after)) {
    const beforeNode = before[nodeId];
    for (const [input, afterVal] of Object.entries(afterNode?.inputs ?? {})) {
      const beforeVal = beforeNode?.inputs?.[input];
      if (JSON.stringify(beforeVal) === JSON.stringify(afterVal)) continue;
      out.push({
        nodeId,
        nodeTitle: afterNode?._meta?.title ?? "",
        classType: afterNode?.class_type ?? "",
        input,
        before: beforeVal,
        after: afterVal,
      });
    }
  }

  for (const [nodeId, beforeNode] of Object.entries(before)) {
    const afterNode = after[nodeId];
    if (!afterNode) {
      out.push({
        nodeId,
        nodeTitle: beforeNode?._meta?.title ?? "",
        classType: beforeNode?.class_type ?? "",
        input: "(whole node)",
        before: "present",
        after: "REMOVED",
      });
      continue;
    }
    for (const input of Object.keys(beforeNode?.inputs ?? {})) {
      if (afterNode.inputs && input in afterNode.inputs) continue;
      out.push({
        nodeId,
        nodeTitle: afterNode?._meta?.title ?? "",
        classType: afterNode?.class_type ?? "",
        input,
        before: beforeNode.inputs[input],
        after: "REMOVED",
      });
    }
  }

  return out;
}

// --- Agent-facing rendering ---

const REQUIREMENT_LABEL: Record<FieldRequirement, string> = {
  always: "REQUIRED",
  when_asked: "OPTIONAL",
  never: "",
};

/**
 * Render the map as the contract shown to the generation agent in its system
 * prompt. `never` fields are omitted entirely: the agent cannot set them, so
 * naming them only invites attempts.
 */
export function renderMapForAgent(map: WorkflowInputMap): string {
  const settable = map.fields.filter((f) => f.requirement !== "never");
  if (settable.length === 0) return "";

  const lines: string[] = [];
  let hasLengthField = false;
  let hasListField = false;

  for (const level of ["always", "when_asked"] as FieldRequirement[]) {
    const group = settable.filter((f) => f.requirement === level);
    if (group.length === 0) continue;
    for (const f of group) {
      const bits: string[] = [];
      if (isListField(f)) bits.push(`up to ${slotCapacity(f)}, order matters`);
      if (f.default !== undefined) bits.push(`default ${JSON.stringify(f.default)}`);
      if (typeof f.min === "number" || typeof f.max === "number") {
        bits.push(`range ${f.min ?? "-"}..${f.max ?? "-"}`);
      }
      if (f.enumValues?.length) bits.push(`one of ${f.enumValues.join(" | ")}`);
      const meta = bits.length ? ` (${bits.join(", ")})` : "";

      // Units go in the TYPE slot, not buried in prose. This is the field the
      // agent most often gets wrong, and "number" told it nothing about whether
      // 8 meant eight seconds or eight frames.
      const type = isLengthField(f)
        ? `${f.valueType} in ${unitOf(f).toUpperCase()}`
        : f.valueType;
      if (isLengthField(f)) hasLengthField = true;
      if (isListField(f)) hasListField = true;

      lines.push(`    ${REQUIREMENT_LABEL[level]} ${f.key}: ${type}${meta} - ${f.guidance}`);
    }
  }

  if (hasListField) {
    // Two facts the agent cannot infer from the field list, and both change the
    // output: references are addressed positionally from the prompt, and slots
    // you don't fill are deleted rather than left at a default.
    lines.push(
      `    NOTE: list fields take an ARRAY of paths. The model addresses them positionally from your prompt - the 1st entry is <Picture 1>, the 2nd <Picture 2>, and so on (video references are <Video 1>…, audio references <Audio 1>…). ` +
      `Say in the prompt what each reference is for ("keep the face from <Picture 1>", "match the camera move in <Picture 2>") rather than leaving the model to guess. ` +
      `Pass ONLY the references relevant to this shot: unfilled slots are removed from the workflow, so extra entries are the only way to contaminate the result. ` +
      `Unlike other OPTIONAL fields, leaving a reference list out does NOT keep the workflow's own value - the whole group is stripped, which is what you want.`,
    );
  }

  if (hasLengthField) {
    const units = [...new Set(settable.filter(isLengthField).map(unitOf))].join("/");
    // Only advertise a rate we actually know. Quoting the 24 fps fallback as if
    // it were this workflow's rate would be worse than staying quiet - and it
    // reads as nonsense on an audio workflow, which has no frame rate at all.
    lines.push(
      map.fps
        ? `    NOTE: this workflow's length field is in ${units}. Pass the value in that unit, or use duration_seconds / frames and it will be converted at ${map.fps} fps.`
        : `    NOTE: this workflow's length field is in ${units} - pass the value in that unit.`,
    );
  }
  return lines.join("\n");
}

/** One-line summary for the workflow list in Settings. */
export function summarizeMap(map: WorkflowInputMap): string {
  const always = map.fields.filter((f) => f.requirement === "always").length;
  const optional = map.fields.filter((f) => f.requirement === "when_asked").length;
  const never = map.fields.filter((f) => f.requirement === "never").length;
  return `${always} required, ${optional} optional, ${never} fixed`;
}

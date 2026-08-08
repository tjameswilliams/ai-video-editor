import { describe, test, expect } from "bun:test";
import {
  validateInputMap,
  resolveFieldValues,
  applyInputMap,
  diffWorkflow,
  renderMapForAgent,
  checkTypeExpectations,
  detectFps,
  parseInputMap,
  type WorkflowInputMap,
} from "../workflowInputMap";
import { prepareWorkflow } from "../comfyuiClient";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * A cut-down MiniMax H3 reference-to-video graph — the shape that broke the
 * heuristics: the prompt lives on a string primitive WIRED INTO the generating
 * node, duration feeds a math expression no regex can invert, and one LoadAudio
 * serves as an OPTIONAL reference the heuristics claim as both the audio input
 * and the voice input.
 */
const MINIMAX = JSON.stringify({
  "92": { class_type: "SaveVideo", inputs: { filename_prefix: "video/H3", video: ["130", 0] } },
  "129": { class_type: "RandomNoise", inputs: { noise_seed: 276872187212195 } },
  "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0], audio: ["121", 0] } },
  "131": {
    class_type: "ComfyMathExpression",
    inputs: { expression: "max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17", "values.a": ["132", 0] },
    _meta: { title: "Math Expression" },
  },
  "132": { class_type: "PrimitiveFloat", inputs: { value: 8 }, _meta: { title: "Float (Duration)" } },
  "136": {
    class_type: "MiniMaxH3ReferenceToVideo",
    inputs: {
      prompt: ["138", 0],
      length: ["131", 1],
      ref_image_size: "match",
      "ref_images.ref_image_0": ["137", 0],
      "ref_audios.ref_audio_0": ["142", 0],
    },
    _meta: { title: "MiniMax H3 Reference to Video" },
  },
  "137": { class_type: "LoadImage", inputs: { image: "baked_in.png" }, _meta: { title: "Load Image" } },
  "138": {
    class_type: "PrimitiveStringMultiline",
    inputs: { value: "BAKED IN PROMPT FROM EXPORT" },
    _meta: { title: "Input Text (Prompt)" },
  },
  "142": { class_type: "LoadAudio", inputs: { audio: "baked_in.wav" }, _meta: { title: "Load Audio" } },
});

const MINIMAX_MAP: WorkflowInputMap = {
  version: 1,
  fields: [
    {
      key: "prompt", label: "Prompt", role: "prompt",
      targets: [{ nodeId: "138", input: "value" }],
      valueType: "string", requirement: "always", guidance: "The full video prompt.",
    },
    {
      key: "reference_image", label: "Reference image", role: "image",
      targets: [{ nodeId: "137", input: "image" }],
      valueType: "image_path", requirement: "always", guidance: "Always set.",
    },
    {
      key: "source_audio", label: "Reference audio", role: "audio",
      targets: [{ nodeId: "142", input: "audio" }],
      valueType: "audio_path", requirement: "when_asked",
      guidance: "Only when the user asks for lip-sync.",
    },
    {
      key: "duration", label: "Duration", role: "duration",
      targets: [{ nodeId: "132", input: "value" }],
      valueType: "number", requirement: "when_asked", default: 8, min: 1, max: 20,
      guidance: "Clip length in seconds.",
    },
  ],
  outputNodeId: "92",
};

const ROW = {
  mapStatus: "confirmed",
  inputMap: JSON.stringify(MINIMAX_MAP),
  // The heuristics claim node 142 for BOTH of these on this graph.
  audioInputNodeId: "142",
  voiceInputNodeId: "142",
  imageInputNodeId: "137",
  outputNodeId: "92",
  defaultVoiceFile: "/voices/default_voice.wav",
};

describe("validateInputMap", () => {
  test("rejects a target on a wired input and points at the upstream literal", () => {
    // 136.prompt is a link to 138 — the mistake an LLM reading the graph makes.
    const bad: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "prompt", label: "Prompt", role: "prompt",
        targets: [{ nodeId: "136", input: "prompt" }],
        valueType: "string", requirement: "always", guidance: "x",
      }],
    };
    const { issues, validFields } = validateInputMap(bad, MINIMAX);
    const error = issues.find((i) => i.severity === "error");
    expect(error).toBeDefined();
    expect(error!.message).toContain("wired from node 138");
    expect(error!.suggestion).toContain("138.value");
    expect(validFields).toHaveLength(0);
  });

  test("accepts literal targets and flags a nonexistent node as an error", () => {
    expect(validateInputMap(MINIMAX_MAP, MINIMAX).issues.filter((i) => i.severity === "error")).toHaveLength(0);

    const ghost: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "x", label: "X", role: "custom",
        targets: [{ nodeId: "999", input: "value" }],
        valueType: "string", requirement: "always", guidance: "x",
      }],
    };
    expect(validateInputMap(ghost, MINIMAX).issues[0].message).toContain("does not exist");
  });

  test("warns but does not reject an input absent from the export", () => {
    const optional: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "x", label: "X", role: "custom",
        targets: [{ nodeId: "137", input: "not_in_export" }],
        valueType: "string", requirement: "when_asked", guidance: "x",
      }],
    };
    const { issues, validFields } = validateInputMap(optional, MINIMAX);
    expect(issues[0].severity).toBe("warning");
    expect(validFields).toHaveLength(1);
  });
});

describe("resolveFieldValues", () => {
  test("reports a missing 'always' field instead of falling through silently", () => {
    const { missingRequired } = resolveFieldValues(MINIMAX_MAP, { prompt: "a cat" }, undefined);
    expect(missingRequired.map((f) => f.key)).toEqual(["reference_image"]);
  });

  test("omits an unset 'when_asked' field entirely", () => {
    const { values } = resolveFieldValues(
      MINIMAX_MAP, { prompt: "a cat", sourceImagePath: "/img.png" }, undefined,
    );
    expect(values.prompt).toBe("a cat");
    expect(values.reference_image).toBe("/img.png");
    expect("source_audio" in values).toBe(false);
    expect("duration" in values).toBe(false);
  });

  test("workflow_inputs beats the role-matched named param", () => {
    const { values } = resolveFieldValues(
      MINIMAX_MAP,
      { prompt: "a cat", sourceImagePath: "/named.png" },
      { reference_image: "/explicit.png", duration: 5 },
    );
    expect(values.reference_image).toBe("/explicit.png");
    expect(values.duration).toBe(5);
  });

  test("clamps numbers to the field's declared range", () => {
    const { values } = resolveFieldValues(
      MINIMAX_MAP, { prompt: "a", sourceImagePath: "/i.png" }, { duration: 999 },
    );
    expect(values.duration).toBe(20);
  });

  test("drops a 'never' field even when a caller passes it", () => {
    const locked: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "megapixels", label: "MP", role: "custom",
        targets: [{ nodeId: "137", input: "image" }],
        valueType: "number", requirement: "never", guidance: "fixed",
      }],
    };
    const { values, ignored } = resolveFieldValues(locked, {}, { megapixels: 1.5 });
    expect("megapixels" in values).toBe(false);
    expect(ignored).toContain("megapixels");
  });

  test("reports unknown workflow_inputs keys rather than swallowing them", () => {
    const { ignored } = resolveFieldValues(
      MINIMAX_MAP, { prompt: "a", sourceImagePath: "/i.png" }, { typo_key: 1 },
    );
    expect(ignored).toContain("typo_key");
  });
});

describe("applyInputMap", () => {
  const uploader = {
    uploadImage: async (p: string) => `uploaded-${p.split("/").pop()}`,
    uploadAudio: async (p: string) => `uploaded-${p.split("/").pop()}`,
    uploadVideo: async (p: string) => `uploaded-${p.split("/").pop()}`,
  };

  test("writes literals and uploads media fields once per field", async () => {
    const wf = JSON.parse(MINIMAX);
    const { applied } = await applyInputMap(
      wf, MINIMAX_MAP,
      { prompt: "new prompt", reference_image: "/tmp/frame.png", duration: 6 },
      uploader,
    );
    expect(wf["138"].inputs.value).toBe("new prompt");
    expect(wf["137"].inputs.image).toBe("uploaded-frame.png");
    expect(wf["132"].inputs.value).toBe(6);
    expect(applied).toHaveLength(3);
  });

  test("diff reports only what changed", async () => {
    const before = JSON.parse(MINIMAX);
    const after = JSON.parse(MINIMAX);
    await applyInputMap(after, MINIMAX_MAP, { prompt: "x" }, uploader);
    const diff = diffWorkflow(before, after);
    expect(diff).toHaveLength(1);
    expect(diff[0].nodeId).toBe("138");
    expect(diff[0].input).toBe("value");
  });
});

describe("prepareWorkflow with a confirmed map", () => {
  test("injects the prompt the heuristics could not find", async () => {
    const wf = await prepareWorkflow(
      MINIMAX, { prompt: "a lighthouse in a storm", workflowInputs: { reference_image: undefined } } as never,
      { ...ROW, inputMap: JSON.stringify({ ...MINIMAX_MAP, fields: MINIMAX_MAP.fields.filter((f) => f.role !== "image") }) },
      "http://unused",
    );
    expect(wf["138"].inputs.value).toBe("a lighthouse in a storm");
  });

  test("leaves an unset optional audio field at the workflow's baked-in value, and the default voice file does NOT leak into it", async () => {
    // The regression this guards: node 142 is claimed as voiceInputNodeId by the
    // heuristics, so without the map-ownership guard the legacy TTS branch would
    // upload defaultVoiceFile into the very node the map marks optional-and-unset.
    const wf = await prepareWorkflow(
      MINIMAX,
      { prompt: "a lighthouse" } as never,
      { ...ROW, inputMap: JSON.stringify({ ...MINIMAX_MAP, fields: MINIMAX_MAP.fields.filter((f) => f.role !== "image") }) },
      "http://unused",
    );
    expect(wf["142"].inputs.audio).toBe("baked_in.wav");
  });

  test("applies a duration override to the primitive, not through the unparseable expression", async () => {
    const wf = await prepareWorkflow(
      MINIMAX,
      { prompt: "a lighthouse", workflowInputs: { duration: 4 } } as never,
      { ...ROW, inputMap: JSON.stringify({ ...MINIMAX_MAP, fields: MINIMAX_MAP.fields.filter((f) => f.role !== "image") }) },
      "http://unused",
    );
    expect(wf["132"].inputs.value).toBe(4);
    // The expression itself must be untouched — it encodes the model's
    // frame-count-multiple-of-17 constraint.
    expect(wf["131"].inputs.expression).toContain("% 17");
  });

  test("still randomizes the seed for a mapped workflow", async () => {
    const wf = await prepareWorkflow(
      MINIMAX, { prompt: "x" } as never,
      { ...ROW, inputMap: JSON.stringify({ ...MINIMAX_MAP, fields: MINIMAX_MAP.fields.filter((f) => f.role !== "image") }) },
      "http://unused",
    );
    expect(wf["129"].inputs.noise_seed).not.toBe(276872187212195);
  });

  test("throws a named error when an 'always' field is missing", async () => {
    await expect(
      prepareWorkflow(MINIMAX, { prompt: "x" } as never, ROW, "http://unused"),
    ).rejects.toThrow(/reference_image/);
  });

  test("appends the row's postfix to the prompt field", async () => {
    const wf = await prepareWorkflow(
      MINIMAX, { prompt: "a lighthouse" } as never,
      {
        ...ROW, postfix: "cinematic, 35mm",
        inputMap: JSON.stringify({ ...MINIMAX_MAP, fields: MINIMAX_MAP.fields.filter((f) => f.role !== "image") }),
      },
      "http://unused",
    );
    expect(wf["138"].inputs.value).toBe("a lighthouse, cinematic, 35mm");
  });

  test("a draft map is ignored — only a confirmed map affects rendering", async () => {
    // defaultVoiceFile is cleared here on purpose: with no map to own node 142,
    // the legacy voice branch would try to upload it into the reference-audio
    // slot. That collision is exactly what the map prevents (covered above);
    // this test is only about the draft/confirmed gate.
    const wf = await prepareWorkflow(
      MINIMAX, { prompt: "should not land here" } as never,
      { ...ROW, mapStatus: "draft", defaultVoiceFile: null },
      "http://unused",
    );
    expect(wf["138"].inputs.value).toBe("BAKED IN PROMPT FROM EXPORT");
  });
});

/**
 * Regression: an fflf workflow rendered with only the FIRST image replaced.
 * Node 139 kept its export-time filename because nothing could supply an end
 * frame — generate_video's schema didn't declare `end_frame`, so the model had
 * no parameter to pass, and the map marked end_image "when_asked" so its
 * absence was treated as legitimate.
 */
describe("fflf end-frame handling", () => {
  const FFLF = JSON.stringify({
    "92": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
    "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0] } },
    "122": { class_type: "VAEDecode", inputs: { samples: ["125", 0] } },
    "125": { class_type: "SamplerCustomAdvanced", inputs: { latent_image: ["136", 1] } },
    "136": {
      class_type: "MiniMaxH3ReferenceToVideo",
      inputs: { prompt: ["138", 0], "ref_images.ref_image_0": ["137", 0], "ref_images.ref_image_1": ["139", 0] },
    },
    "137": { class_type: "LoadImage", inputs: { image: "first_baked_in.png" } },
    "138": { class_type: "PrimitiveStringMultiline", inputs: { value: "baked prompt" } },
    "139": { class_type: "LoadImage", inputs: { image: "012_Frame_12_baked_in.png" } },
  });

  const fieldsFor = (endRequirement: "always" | "when_asked") => [
    {
      key: "prompt", label: "Prompt", role: "prompt" as const,
      targets: [{ nodeId: "138", input: "value" }],
      valueType: "string" as const, requirement: "always" as const, guidance: "x",
    },
    {
      key: "ref_image", label: "Reference image", role: "image" as const,
      targets: [{ nodeId: "137", input: "image" }],
      valueType: "image_path" as const, requirement: "always" as const, guidance: "x",
    },
    {
      key: "end_image", label: "End image", role: "end_image" as const,
      targets: [{ nodeId: "139", input: "image" }],
      valueType: "image_path" as const, requirement: endRequirement, guidance: "x",
    },
  ];

  test("an end frame passed as a named param reaches the second LoadImage", async () => {
    // Real files + a stubbed upload: prepareWorkflow uploads media fields for
    // real, and the point of this test is the routing, not the HTTP call.
    const dir = mkdtempSync(join(tmpdir(), "fflf-"));
    const first = join(dir, "first.png");
    const last = join(dir, "last.png");
    writeFileSync(first, "png-bytes");
    writeFileSync(last, "png-bytes");

    const realFetch = globalThis.fetch;
    let uploads = 0;
    globalThis.fetch = (async (_url: string, init?: { body?: FormData }) => {
      uploads++;
      const name = (init?.body as FormData | undefined)?.get("image") as File | undefined;
      return new Response(JSON.stringify({ name: `uploaded-${name?.name ?? uploads}` }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      const wf = await prepareWorkflow(
        FFLF,
        { prompt: "a storm", sourceImagePath: first, endImagePath: last } as never,
        {
          mapStatus: "confirmed",
          inputMap: JSON.stringify({ version: 1, fields: fieldsFor("always") }),
        },
        "http://unused",
      );
      // Both loaders must move off their baked-in values — the original bug was
      // that 139 silently kept its export-time filename.
      expect(wf["137"].inputs.image).toBe("uploaded-first.png");
      expect(wf["139"].inputs.image).toBe("uploaded-last.png");
      expect(uploads).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an 'always' end_image fails loudly instead of rendering a drifted video", async () => {
    await expect(
      prepareWorkflow(
        FFLF,
        { prompt: "a storm", sourceImagePath: "/tmp/a.png" } as never,
        { mapStatus: "confirmed", inputMap: JSON.stringify({ version: 1, fields: fieldsFor("always") }) },
        "http://unused",
      ),
    ).rejects.toThrow(/end_image/);
  });

  test("checkTypeExpectations flags an optional end frame on an fflf workflow", () => {
    const optional = checkTypeExpectations({ version: 1, fields: fieldsFor("when_asked") }, "fflf");
    const issue = optional.find((i) => i.fieldKey === "end_image");
    expect(issue).toBeDefined();
    expect(issue!.message).toContain("marked when_asked");
    expect(issue!.suggestion).toContain("Always");

    // ...and stays quiet once it's required.
    expect(checkTypeExpectations({ version: 1, fields: fieldsFor("always") }, "fflf")).toHaveLength(0);
  });

  test("checkTypeExpectations flags an fflf workflow with no end_image role at all", () => {
    const missing = checkTypeExpectations(
      { version: 1, fields: fieldsFor("always").filter((f) => f.role !== "end_image") },
      "fflf",
    );
    expect(missing.some((i) => i.message.includes('no field has the "end_image" role'))).toBe(true);
  });
});

/**
 * Length units. Workflows disagree — LTX takes a frame count, MiniMax takes
 * seconds — and before units were declared, supplying the "wrong" one was a
 * silent no-op in both directions: the value matched no field, and declaring a
 * duration role also suppressed the legacy frame override.
 */
describe("length units", () => {
  const secondsMap: WorkflowInputMap = {
    version: 1,
    fps: 24,
    fields: [{
      key: "duration", label: "Duration", role: "duration",
      targets: [{ nodeId: "132", input: "value" }],
      valueType: "number", requirement: "when_asked", unit: "seconds", guidance: "seconds",
    }],
  };

  const framesMap: WorkflowInputMap = {
    version: 1,
    fps: 24,
    fields: [{
      key: "frames", label: "Frames", role: "frames",
      targets: [{ nodeId: "132", input: "value" }],
      valueType: "integer", requirement: "when_asked", unit: "frames", guidance: "frames",
    }],
  };

  test("frames supplied to a seconds workflow converts instead of vanishing", () => {
    const { values, conversions } = resolveFieldValues(secondsMap, { frames: 120 }, undefined);
    expect(values.duration).toBe(5);
    expect(conversions[0]).toContain("120 frames → 5 seconds");
  });

  test("seconds supplied to a frames workflow converts instead of vanishing", () => {
    const { values, conversions } = resolveFieldValues(framesMap, { durationSeconds: 5 }, undefined);
    expect(values.frames).toBe(120);
    expect(conversions[0]).toContain("5 seconds → 120 frames");
  });

  test("a matching unit passes through with no conversion noted", () => {
    const { values, conversions } = resolveFieldValues(secondsMap, { durationSeconds: 8 }, undefined);
    expect(values.duration).toBe(8);
    expect(conversions).toHaveLength(0);
  });

  test("an explicit workflow_inputs value is taken in the field's own unit", () => {
    const { values, conversions } = resolveFieldValues(framesMap, { durationSeconds: 5 }, { frames: 97 });
    expect(values.frames).toBe(97);
    expect(conversions).toHaveLength(0);
  });

  test("conversion uses the workflow's own fps, not a hardcoded 24", () => {
    const at30 = { ...framesMap, fps: 30 };
    expect(resolveFieldValues(at30, { durationSeconds: 5 }, undefined).values.frames).toBe(150);
  });

  test("falls back to the fps hint when the map declares none", () => {
    const noFps = { ...framesMap, fps: undefined };
    expect(resolveFieldValues(noFps, { durationSeconds: 2 }, undefined, 60).values.frames).toBe(120);
  });

  test("unit is inferred from role for maps written before units existed", () => {
    const legacy: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "duration", label: "D", role: "duration",
        targets: [{ nodeId: "132", input: "value" }],
        valueType: "number", requirement: "when_asked", guidance: "x",
      }],
    };
    // role "duration" ⇒ seconds, so a frame count still converts correctly.
    expect(resolveFieldValues(legacy, { frames: 48 }, undefined).values.duration).toBe(2);
  });

  test("an undeclared unit is flagged as a warning, not silently trusted", () => {
    const legacy: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "duration", label: "D", role: "duration",
        targets: [{ nodeId: "132", input: "value" }],
        valueType: "number", requirement: "when_asked", guidance: "x",
      }],
    };
    const issue = validateInputMap(legacy, MINIMAX).issues.find((i) => i.fieldKey === "duration");
    expect(issue?.severity).toBe("warning");
    expect(issue?.message).toContain("assuming seconds");
  });

  test("detectFps reads the rate off the graph, following one link level", () => {
    expect(detectFps(MINIMAX)).toBe(24);
    expect(detectFps(JSON.stringify({
      "1": { class_type: "PrimitiveInt", inputs: { value: 30 } },
      "2": { class_type: "CreateVideo", inputs: { fps: ["1", 0] } },
    }))).toBe(30);
    expect(detectFps('{"1":{"class_type":"X","inputs":{}}}')).toBeNull();
  });

  test("the agent-facing contract states the unit in the type slot", () => {
    const out = renderMapForAgent(secondsMap);
    expect(out).toContain("duration: number in SECONDS");
    expect(out).toContain("converted at 24 fps");
    expect(renderMapForAgent(framesMap)).toContain("frames: integer in FRAMES");
  });

  test("end to end: a frame count reaches a seconds-based primitive as seconds", async () => {
    const wf = await prepareWorkflow(
      MINIMAX,
      { prompt: "x", frames: 240 } as never,
      {
        mapStatus: "confirmed",
        inputMap: JSON.stringify({
          version: 1,
          fps: 24,
          fields: [
            MINIMAX_MAP.fields[0],
            { ...secondsMap.fields[0], min: undefined, max: undefined },
          ],
        }),
      },
      "http://unused",
    );
    // 240 frames @ 24fps = 10s, written to the duration primitive — not 240.
    expect(wf["132"].inputs.value).toBe(10);
  });
});

describe("renderMapForAgent", () => {
  test("states requirement, range and guidance, and omits 'never' fields", () => {
    const out = renderMapForAgent({
      version: 1,
      fields: [
        ...MINIMAX_MAP.fields,
        {
          key: "vae", label: "VAE", role: "custom",
          targets: [{ nodeId: "137", input: "image" }],
          valueType: "string", requirement: "never", guidance: "fixed",
        },
      ],
    });
    expect(out).toContain("REQUIRED prompt");
    expect(out).toContain("OPTIONAL source_audio");
    expect(out).toContain("Only when the user asks for lip-sync.");
    expect(out).toContain("range 1..20");
    expect(out).not.toContain("vae");
  });
});

describe("parseInputMap", () => {
  test("returns null for junk rather than throwing", () => {
    expect(parseInputMap(null)).toBeNull();
    expect(parseInputMap("not json")).toBeNull();
    expect(parseInputMap('{"version":1}')).toBeNull();
  });
});

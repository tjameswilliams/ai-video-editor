import { describe, test, expect } from "bun:test";
import { prepareWorkflow, analyzeWorkflow } from "../comfyuiClient";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  validateInputMap,
  resolveFieldValues,
  applyInputMap,
  diffWorkflow,
  renderMapForAgent,
  checkTypeExpectations,
  normalizeList,
  slotCapacity,
  type WorkflowInputMap,
  type InputField,
} from "../workflowInputMap";

/**
 * The MiniMax H3 reference-to-video graph, at the shape that motivated variadic
 * slot support.
 *
 * The details that matter, all taken from a real export:
 *  - node 136 takes its references through a DOTTED VARIADIC GROUP
 *    (`ref_images.ref_image_0` … `_3`), each wired to its own LoadImage;
 *  - two of those loaders (145, 146) point at the SAME baked-in file, so an
 *    unpruned render double-weights an image the prompt never mentions;
 *  - slot 0's loader (137) ALSO feeds 143 → 144 → 136.width/height, so it is
 *    load-bearing for the output resolution and must survive pruning.
 */
const H3_R2V = JSON.stringify({
  "92": { class_type: "SaveVideo", inputs: { filename_prefix: "video/MiniMax_H3", video: ["130", 0] } },
  "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0], audio: ["121", 0] } },
  "131": {
    class_type: "ComfyMathExpression",
    inputs: { expression: "max(5, round(a * 24))", "values.a": ["132", 0] },
  },
  "132": { class_type: "PrimitiveFloat", inputs: { value: 3 }, _meta: { title: "Float (Duration)" } },
  "136": {
    class_type: "MiniMaxH3ReferenceToVideo",
    inputs: {
      prompt: ["138", 0],
      width: ["144", 0],
      height: ["144", 1],
      length: ["131", 1],
      ref_image_size: "match",
      "ref_images.ref_image_0": ["137", 0],
      "ref_images.ref_image_1": ["139", 0],
      "ref_images.ref_image_2": ["145", 0],
      "ref_images.ref_image_3": ["146", 0],
      "ref_audios.ref_audio_0": ["147", 0],
    },
    _meta: { title: "MiniMax H3 Reference to Video" },
  },
  "137": { class_type: "LoadImage", inputs: { image: "011_spread_eagle.png" }, _meta: { title: "Load Image" } },
  "138": { class_type: "PrimitiveStringMultiline", inputs: { value: "BAKED IN PROMPT" } },
  "139": { class_type: "LoadImage", inputs: { image: "012_sprayer.png" }, _meta: { title: "Load Image" } },
  "143": { class_type: "ImageScaleToTotalPixels", inputs: { megapixels: 0.4, image: ["137", 0] } },
  "144": { class_type: "GetImageSize", inputs: { image: ["143", 0] } },
  "145": { class_type: "LoadImage", inputs: { image: "012_sprayer.png" }, _meta: { title: "Load Image" } },
  "146": { class_type: "LoadImage", inputs: { image: "012_sprayer.png" }, _meta: { title: "Load Image" } },
  "147": { class_type: "LoadAudio", inputs: { audio: "cari_trim.wav" }, _meta: { title: "Load Audio" } },
});

const refImages: InputField = {
  key: "reference_images",
  label: "Reference images",
  role: "reference_images",
  targets: [],
  slots: [
    { nodeId: "137", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_0" },
    { nodeId: "139", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_1" },
    { nodeId: "145", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_2" },
    { nodeId: "146", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_3" },
  ],
  valueType: "image_path_list",
  requirement: "always",
  guidance: "The images this shot conditions on, most important first.",
};

const refAudios: InputField = {
  key: "reference_audio",
  label: "Reference audio",
  role: "reference_audios",
  targets: [],
  slots: [
    { nodeId: "147", input: "audio", consumerNodeId: "136", consumerInput: "ref_audios.ref_audio_0" },
  ],
  valueType: "audio_path_list",
  requirement: "when_asked",
  guidance: "Only when the user asks for a specific voice to be carried over.",
};

const R2V_MAP: WorkflowInputMap = {
  version: 1,
  fps: 24,
  fields: [
    {
      key: "prompt", label: "Prompt", role: "prompt",
      targets: [{ nodeId: "138", input: "value" }],
      valueType: "string", requirement: "always", guidance: "Full prompt.",
    },
    refImages,
    refAudios,
  ],
};

const uploader = {
  uploadImage: async (p: string) => `up-${p.split("/").pop()}`,
  uploadAudio: async (p: string) => `up-${p.split("/").pop()}`,
  uploadVideo: async (p: string) => `up-${p.split("/").pop()}`,
};

describe("normalizeList", () => {
  test("accepts an array, a lone path, and a JSON-encoded array", () => {
    expect(normalizeList(["/a.png", "/b.png"])).toEqual(["/a.png", "/b.png"]);
    expect(normalizeList("/a.png")).toEqual(["/a.png"]);
    expect(normalizeList('["/a.png","/b.png"]')).toEqual(["/a.png", "/b.png"]);
  });

  test("drops blanks and treats absent/empty as no references", () => {
    expect(normalizeList(["/a.png", "", "  "])).toEqual(["/a.png"]);
    expect(normalizeList(undefined)).toEqual([]);
    expect(normalizeList("")).toEqual([]);
  });
});

describe("validateInputMap - reference slots", () => {
  test("accepts the H3 graph's group as mapped", () => {
    const { issues, validFields } = validateInputMap(R2V_MAP, H3_R2V);
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(validFields).toHaveLength(3);
  });

  test("rejects a list field with no slots", () => {
    const bad: WorkflowInputMap = { version: 1, fields: [{ ...refImages, slots: undefined }] };
    const { issues } = validateInputMap(bad, H3_R2V);
    expect(issues.some((i) => i.severity === "error" && /declares no slots/.test(i.message))).toBe(true);
  });

  test("rejects a slot whose consumer key is fed by a different node", () => {
    const bad: WorkflowInputMap = {
      version: 1,
      fields: [{
        ...refImages,
        slots: [{ nodeId: "139", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_0" }],
      }],
    };
    const { issues } = validateInputMap(bad, H3_R2V);
    expect(issues.some((i) => i.severity === "error" && /wired from node 137/.test(i.message))).toBe(true);
  });

  test("rejects slots listed out of their group's numeric order", () => {
    // The graph is 0-indexed and the prompt is 1-indexed, which is fine while
    // the two agree - the model numbers by connection order, so slot 0 is
    // <Picture 1>. But nothing else enforces that the ARRAY order matches the
    // group order, and a mis-ordered list points every prompt reference at the
    // wrong image while producing a perfectly valid graph.
    const s = refImages.slots!;
    const bad: WorkflowInputMap = {
      version: 1,
      fields: [{ ...refImages, slots: [s[2], s[0], s[1], s[3]] }],
    };
    const { issues } = validateInputMap(bad, H3_R2V);
    const err = issues.find((i) => i.severity === "error" && /out of order/.test(i.message));
    expect(err).toBeDefined();
    expect(err!.message).toContain("<Picture 1>");
    expect(err!.suggestion).toContain("ref_images.ref_image_0, ref_images.ref_image_1");
  });

  test("string-sorted slots (_10 before _2) are caught as out of order", () => {
    const many = Array.from({ length: 11 }, (_, i) => ({
      nodeId: "137", input: "image",
      consumerNodeId: "136", consumerInput: `ref_images.ref_image_${i}`,
    }));
    const stringSorted = [...many].sort((a, b) => a.consumerInput.localeCompare(b.consumerInput));
    const { issues } = validateInputMap(
      { version: 1, fields: [{ ...refImages, slots: stringSorted }] }, H3_R2V,
    );
    expect(issues.some((i) => i.severity === "error" && /out of order/.test(i.message))).toBe(true);
  });

  test("warns when a group does not start at index 0", () => {
    const s = refImages.slots!;
    const { issues } = validateInputMap(
      { version: 1, fields: [{ ...refImages, slots: [s[1], s[2], s[3]] }] }, H3_R2V,
    );
    expect(issues.some((i) => i.severity === "warning" && /starts at group index 1/.test(i.message))).toBe(true);
  });

  test("warns on gaps but does not call them an error", () => {
    const s = refImages.slots!;
    const { issues } = validateInputMap(
      { version: 1, fields: [{ ...refImages, slots: [s[0], s[2]] }] }, H3_R2V,
    );
    expect(issues.some((i) => i.severity === "warning" && /gaps in its group numbering/.test(i.message))).toBe(true);
    expect(issues.some((i) => i.severity === "error")).toBe(false);
  });

  test("rejects a slot pointed at the consumer instead of the loader", () => {
    const bad: WorkflowInputMap = {
      version: 1,
      fields: [{
        ...refImages,
        slots: [{
          nodeId: "136", input: "ref_images.ref_image_0",
          consumerNodeId: "136", consumerInput: "ref_images.ref_image_0",
        }],
      }],
    };
    const { issues } = validateInputMap(bad, H3_R2V);
    expect(issues.some((i) => i.severity === "error" && /wired from node 137/.test(i.message))).toBe(true);
  });
});

describe("resolveFieldValues - reference lists", () => {
  test("routes the named referenceImagePaths param onto the role", () => {
    const { values } = resolveFieldValues(
      R2V_MAP,
      { prompt: "p", referenceImagePaths: ["/a.png", "/b.png"] },
      undefined,
      24,
    );
    expect(values.reference_images).toEqual(["/a.png", "/b.png"]);
    // Resolved to [] rather than omitted - see the stripping test below.
    expect(values.reference_audio).toEqual([]);
  });

  test("an empty list is missing, not satisfied", () => {
    const { missingRequired } = resolveFieldValues(
      R2V_MAP, { prompt: "p", referenceImagePaths: [] }, undefined, 24,
    );
    expect(missingRequired.map((f) => f.key)).toEqual(["reference_images"]);
  });

  test("truncates past capacity and says so", () => {
    const six = ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png", "/6.png"];
    const { values, conversions } = resolveFieldValues(
      R2V_MAP, { prompt: "p", referenceImagePaths: six }, undefined, 24,
    );
    expect(values.reference_images).toHaveLength(4);
    expect(conversions.join(" ")).toContain("dropped the last 2");
  });

  test("maxSlots raises capacity above the exported slot count", () => {
    expect(slotCapacity(refImages)).toBe(4);
    expect(slotCapacity({ ...refImages, maxSlots: 9 })).toBe(9);
  });
});

describe("applyInputMap - filling and pruning a reference group", () => {
  test("fills the supplied references in order and prunes the rest", async () => {
    const wf = JSON.parse(H3_R2V);
    const { slotPlans } = await applyInputMap(
      wf, R2V_MAP,
      { prompt: "a shot", reference_images: ["/lib/face.png", "/lib/set.png"] },
      uploader,
    );

    // <Picture 1> and <Picture 2>, in the order the caller passed them.
    expect(wf["137"].inputs.image).toBe("up-face.png");
    expect(wf["139"].inputs.image).toBe("up-set.png");

    // The unused half of the group is gone - both the group keys and the
    // loaders that would otherwise still be validated against ComfyUI's
    // input dir.
    expect(wf["136"].inputs["ref_images.ref_image_2"]).toBeUndefined();
    expect(wf["136"].inputs["ref_images.ref_image_3"]).toBeUndefined();
    expect(wf["145"]).toBeUndefined();
    expect(wf["146"]).toBeUndefined();

    const plan = slotPlans.find((p) => p.fieldKey === "reference_images")!;
    expect(plan.filled).toBe(2);
    expect(plan.prunedKeys).toEqual(["136.ref_images.ref_image_2", "136.ref_images.ref_image_3"]);
    expect(plan.removedNodes).toEqual(["145", "146"]);
  });

  test("reports the 0-indexed slot against the 1-indexed prompt tag", async () => {
    // The offset is correct - slot 0 is <Picture 1> - but it is worth being
    // able to SEE that, rather than inferring it when a prompt describes the
    // wrong reference.
    const wf = JSON.parse(H3_R2V);
    const { slotPlans } = await applyInputMap(
      wf, R2V_MAP,
      { reference_images: ["/lib/face.png", "/lib/set.png"], reference_audio: ["/lib/voice.wav"] },
      uploader,
    );
    const images = slotPlans.find((p) => p.fieldKey === "reference_images")!;
    expect(images.promptMapping).toEqual([
      "<Picture 1> = ref_images.ref_image_0 ← up-face.png",
      "<Picture 2> = ref_images.ref_image_1 ← up-set.png",
    ]);
    const audio = slotPlans.find((p) => p.fieldKey === "reference_audio")!;
    expect(audio.promptMapping).toEqual([
      "<Audio 1> = ref_audios.ref_audio_0 ← up-voice.wav",
    ]);
  });

  test("keeps slot 0's loader when it also drives the resolution chain", async () => {
    const wf = JSON.parse(H3_R2V);
    // Nothing supplied for the group at all - the extreme case for pruning.
    const { slotPlans } = await applyInputMap(
      wf, { version: 1, fields: [refImages] }, { reference_images: [] }, uploader,
    );
    const plan = slotPlans[0];

    // 137 still feeds 143 → 144 → width/height, so deleting it would strand the
    // output resolution. The link is dropped; the node stays.
    expect(wf["136"].inputs["ref_images.ref_image_0"]).toBeUndefined();
    expect(wf["137"]).toBeDefined();
    expect(wf["143"].inputs.image).toEqual(["137", 0]);
    expect(plan.keptNodes).toContain("137");
    expect(plan.removedNodes).toEqual(["139", "145", "146"]);
  });

  test("an unset optional audio reference is stripped, not left baked in", async () => {
    // The rule that differs from every other optional field: resolveFieldValues
    // resolves an unset reference list to [], so the group is pruned rather than
    // left pointing at whatever voice the exporter had loaded.
    const { values } = resolveFieldValues(R2V_MAP, { referenceImagePaths: ["/lib/face.png"] }, undefined, 24);
    expect(values.reference_audio).toEqual([]);

    const wf = JSON.parse(H3_R2V);
    await applyInputMap(wf, R2V_MAP, values, uploader);
    expect(wf["136"].inputs["ref_audios.ref_audio_0"]).toBeUndefined();
    expect(wf["147"]).toBeUndefined();
  });

  test("supplied audio fills its slot", async () => {
    const wf = JSON.parse(H3_R2V);
    await applyInputMap(
      wf, R2V_MAP,
      { reference_images: ["/lib/face.png"], reference_audio: ["/lib/voice.wav"] },
      uploader,
    );
    expect(wf["147"].inputs.audio).toBe("up-voice.wav");
    expect(wf["136"].inputs["ref_audios.ref_audio_0"]).toEqual(["147", 0]);
  });

  test("grows the group past the exported slots when maxSlots allows", async () => {
    const wf = JSON.parse(H3_R2V);
    const grown: WorkflowInputMap = { version: 1, fields: [{ ...refImages, maxSlots: 9 }] };
    const { slotPlans } = await applyInputMap(
      wf, grown,
      { reference_images: ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png", "/6.png"] },
      uploader,
    );

    expect(slotPlans[0].filled).toBe(6);
    expect(slotPlans[0].addedKeys).toEqual([
      "136.ref_images.ref_image_4",
      "136.ref_images.ref_image_5",
    ]);
    const fifth = wf["136"].inputs["ref_images.ref_image_4"] as [string, number];
    expect(wf[fifth[0]].class_type).toBe("LoadImage");
    expect(wf[fifth[0]].inputs.image).toBe("up-5.png");
    expect(slotPlans[0].prunedKeys).toEqual([]);
  });

  test("does not grow past the exported slots by default", async () => {
    const wf = JSON.parse(H3_R2V);
    const { slotPlans } = await applyInputMap(
      wf, { version: 1, fields: [refImages] },
      { reference_images: ["/1.png", "/2.png", "/3.png", "/4.png", "/5.png"] },
      uploader,
    );
    expect(slotPlans[0].filled).toBe(4);
    expect(slotPlans[0].addedKeys).toEqual([]);
    expect(wf["136"].inputs["ref_images.ref_image_4"]).toBeUndefined();
  });
});

describe("diffWorkflow - removals", () => {
  test("reports pruned group keys and deleted loader nodes", async () => {
    const before = JSON.parse(H3_R2V);
    const after = JSON.parse(H3_R2V);
    await applyInputMap(after, R2V_MAP, { reference_images: ["/a.png"] }, uploader);
    const diff = diffWorkflow(before, after);

    const removedKeys = diff.filter((d) => d.after === "REMOVED" && d.input.startsWith("ref_images"));
    expect(removedKeys.map((d) => d.input)).toEqual([
      "ref_images.ref_image_1",
      "ref_images.ref_image_2",
      "ref_images.ref_image_3",
    ]);
    const removedNodes = diff.filter((d) => d.input === "(whole node)");
    expect(removedNodes.map((d) => d.nodeId).sort()).toEqual(["139", "145", "146"]);
  });
});

describe("analyzeWorkflow - typing an uploaded r2v graph", () => {
  test("detects the reference group and does not mistake it for fflf", () => {
    const analysis = analyzeWorkflow(H3_R2V);
    // Four LoadImage nodes feeding one generator used to satisfy the fflf rule
    // ("two image inputs ⇒ first-frame/last-frame"), so an uploaded H3 R2V
    // workflow arrived typed fflf and every render tried to interpolate between
    // two of its references.
    expect(analysis.suggestedType).toBe("r2v");
    expect(analysis.details.join(" ")).toContain('takes 4 "ref_images" slots');
  });

  test("a genuine two-LoadImage fflf graph is still fflf", () => {
    const fflf = JSON.stringify({
      "1": { class_type: "SaveVideo", inputs: { video: ["2", 0] } },
      "2": { class_type: "CreateVideo", inputs: { fps: 24, images: ["3", 0] } },
      "3": { class_type: "VAEDecode", inputs: { samples: ["4", 0] } },
      "4": { class_type: "KSampler", inputs: { positive: ["7", 0] } },
      "5": { class_type: "LoadImage", inputs: { image: "first.png" } },
      "6": { class_type: "LoadImage", inputs: { image: "last.png" } },
      "7": { class_type: "CLIPTextEncode", inputs: { text: "a shot", start_image: ["5", 0], end_image: ["6", 0] } },
    });
    expect(analyzeWorkflow(fflf).suggestedType).toBe("fflf");
  });

  test("a single numbered slot is not a reference group", () => {
    // One optional dotted input is just an optional input; it takes a numbered
    // group of two or more to mean "this node accepts a set".
    const single = JSON.stringify({
      "1": { class_type: "SaveVideo", inputs: { video: ["2", 0] } },
      "2": { class_type: "CreateVideo", inputs: { fps: 24, images: ["3", 0] } },
      "3": { class_type: "SomeGenerator", inputs: { "ref_images.ref_image_0": ["4", 0] } },
      "4": { class_type: "LoadImage", inputs: { image: "a.png" } },
    });
    expect(analyzeWorkflow(single).suggestedType).not.toBe("r2v");
  });
});

describe("prepareWorkflow end to end", () => {
  /** Real files on disk + a stubbed ComfyUI upload endpoint. */
  function withStubbedUploads<T>(run: (paths: string[]) => Promise<T>, names: string[]): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "r2v-"));
    const paths = names.map((n) => {
      const p = join(dir, n);
      writeFileSync(p, "bytes");
      return p;
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: { body?: FormData }) => {
      const body = init?.body as FormData | undefined;
      const file = (body?.get("image") ?? body?.get("audio")) as File | undefined;
      return new Response(JSON.stringify({ name: `uploaded-${file?.name ?? "x"}` }), {
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return run(paths).finally(() => {
      globalThis.fetch = realFetch;
      rmSync(dir, { recursive: true, force: true });
    });
  }

  const ROW = {
    mapStatus: "confirmed",
    inputMap: JSON.stringify(R2V_MAP),
    // The heuristics claim 137 as the image node and 147 as both the audio and
    // the voice node - exactly the nodes the reference group owns.
    imageInputNodeId: "137",
    audioInputNodeId: "147",
    voiceInputNodeId: "147",
    outputNodeId: "92",
    defaultVoiceFile: "/voices/default_voice.wav",
  };

  test("routes named reference params through the map and prunes the remainder", async () => {
    await withStubbedUploads(async ([face, set]) => {
      const wf = await prepareWorkflow(
        H3_R2V,
        { prompt: "she turns to face the corridor", referenceImagePaths: [face, set] } as never,
        ROW,
        "http://unused",
      );

      expect(wf["138"].inputs.value).toBe("she turns to face the corridor");
      expect(wf["137"].inputs.image).toBe("uploaded-face.png");
      expect(wf["139"].inputs.image).toBe("uploaded-set.png");
      expect(wf["136"].inputs["ref_images.ref_image_2"]).toBeUndefined();
      expect(wf["136"].inputs["ref_images.ref_image_3"]).toBeUndefined();
      expect(wf["145"]).toBeUndefined();
      expect(wf["146"]).toBeUndefined();

      // The regression the map-ownership guard exists for: with no reference
      // audio requested, neither the baked-in clip nor the row's default voice
      // file may survive into the render.
      expect(wf["136"].inputs["ref_audios.ref_audio_0"]).toBeUndefined();
      expect(wf["147"]).toBeUndefined();
    }, ["face.png", "set.png"]);
  });

  test("carries reference audio through when it is asked for", async () => {
    await withStubbedUploads(async ([face, voice]) => {
      const wf = await prepareWorkflow(
        H3_R2V,
        { prompt: "she speaks", referenceImagePaths: [face], referenceAudioPaths: [voice] } as never,
        ROW,
        "http://unused",
      );
      expect(wf["147"].inputs.audio).toBe("uploaded-voice.wav");
      expect(wf["136"].inputs["ref_audios.ref_audio_0"]).toEqual(["147", 0]);
    }, ["face.png", "voice.wav"]);
  });

  test("fails loudly when an r2v render supplies no references at all", async () => {
    await expect(
      prepareWorkflow(H3_R2V, { prompt: "anything" } as never, ROW, "http://unused"),
    ).rejects.toThrow(/reference_images/);
  });
});

describe("agent-facing surface", () => {
  test("renders capacity, ordering, and the pruning contract", () => {
    const rendered = renderMapForAgent(R2V_MAP);
    expect(rendered).toContain("reference_images: image_path_list (up to 4, order matters)");
    expect(rendered).toContain("<Picture 1>");
    expect(rendered).toContain("unfilled slots are removed");
  });

  test("flags an r2v workflow whose reference field is a single image", () => {
    const single: WorkflowInputMap = {
      version: 1,
      fields: [{
        key: "reference_images", label: "Ref", role: "reference_images",
        targets: [{ nodeId: "137", input: "image" }],
        valueType: "image_path", requirement: "always", guidance: "one",
      }],
    };
    const issues = checkTypeExpectations(single, "r2v");
    expect(issues.some((i) => i.severity === "error" && /not image_path_list/.test(i.message))).toBe(true);
  });

  test("flags reference audio marked Always", () => {
    const map: WorkflowInputMap = { version: 1, fields: [refImages, { ...refAudios, requirement: "always" }] };
    const issues = checkTypeExpectations(map, "r2v");
    expect(issues.some((i) => /cannot be used on its own/.test(i.message))).toBe(true);
  });

  test("flags an r2v workflow with no reference field at all", () => {
    const issues = checkTypeExpectations({ version: 1, fields: [] }, "r2v");
    expect(issues.some((i) => /no field has the "reference_images" role/.test(i.message))).toBe(true);
  });
});

import { describe, test, expect } from "bun:test";
import {
  validateInputMap,
  resolveFieldValues,
  applyInputMap,
  checkTypeExpectations,
  type WorkflowInputMap,
  type InputField,
} from "../workflowInputMap";

/**
 * MiniMax H3 reference-to-video, with the VIDEO reference group wired up.
 *
 * The shape that broke: a video reference does not reach the group the way an
 * image does. LoadVideo (152) emits a VIDEO object, the group wants frames, so
 * the graph runs it through GetVideoComponents (151) and wires the group key
 * from THAT. The filename still lives on 152.
 *
 * Mapping this as a plain `video_path` field targeting 152.file - which is what
 * the mapping agent produced before video groups were understood - fails twice
 * over: the generation agent always passes reference videos as an ARRAY, which
 * ComfyUI reads as a `[nodeId, slot]` link rather than a filename; and an unset
 * field is never pruned, so the placeholder video baked in at export conditions
 * every render.
 */
const H3_R2V_VIDEO = JSON.stringify({
  "92": { class_type: "SaveVideo", inputs: { filename_prefix: "video/MiniMax_H3", video: ["130", 0] } },
  "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0], audio: ["121", 0] } },
  "136": {
    class_type: "MiniMaxH3ReferenceToVideo",
    inputs: {
      prompt: ["138", 0],
      width: 736,
      height: 480,
      ref_image_size: "match",
      "ref_images.ref_image_0": ["137", 0],
      "ref_videos.ref_video_0": ["151", 0],
      "ref_audios.ref_audio_0": ["147", 0],
    },
    _meta: { title: "MiniMax H3 Reference to Video" },
  },
  "137": { class_type: "LoadImage", inputs: { image: "face.png" }, _meta: { title: "Load Image" } },
  "138": { class_type: "PrimitiveStringMultiline", inputs: { value: "BAKED IN PROMPT" } },
  "147": { class_type: "LoadAudio", inputs: { audio: "voice.wav" }, _meta: { title: "Load Audio" } },
  "151": { class_type: "GetVideoComponents", inputs: { video: ["152", 0] }, _meta: { title: "Get Video Components" } },
  "152": { class_type: "LoadVideo", inputs: { file: "MiniMax_H3_00316_.mp4", "video-preview": "" }, _meta: { title: "Load Video" } },
});

const refImages: InputField = {
  key: "reference_images", label: "Reference images", role: "reference_images",
  targets: [],
  slots: [{ nodeId: "137", input: "image", consumerNodeId: "136", consumerInput: "ref_images.ref_image_0" }],
  valueType: "image_path_list", requirement: "always", guidance: "Conditioning images.",
};

/** The video group mapped correctly: loader for the file, adapter for the link. */
const refVideos: InputField = {
  key: "reference_videos", label: "Reference video", role: "reference_videos",
  targets: [],
  slots: [{
    nodeId: "152", input: "file",
    linkNodeId: "151",
    consumerNodeId: "136", consumerInput: "ref_videos.ref_video_0",
  }],
  valueType: "video_path_list", requirement: "when_asked", guidance: "Motion continuity reference.",
};

const MAP: WorkflowInputMap = {
  version: 1,
  fps: 24,
  fields: [
    { key: "prompt", label: "Prompt", role: "prompt", targets: [{ nodeId: "138", input: "value" }], valueType: "string", requirement: "always", guidance: "Full prompt." },
    refImages,
    refVideos,
  ],
};

const uploader = {
  uploadImage: async (p: string) => `up-${p.split("/").pop()}`,
  uploadAudio: async (p: string) => `up-${p.split("/").pop()}`,
  uploadVideo: async (p: string) => `up-${p.split("/").pop()}`,
};

async function render(map: WorkflowInputMap, named: Record<string, unknown>) {
  const wf = JSON.parse(H3_R2V_VIDEO);
  const resolved = resolveFieldValues(map, named, undefined, 24);
  const result = await applyInputMap(wf, map, resolved.values, uploader);
  return { wf, resolved, ...result };
}

describe("video reference slots", () => {
  test("validates when the slot names the adapter it links through", () => {
    const { issues } = validateInputMap(MAP, H3_R2V_VIDEO);
    expect(issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  test("rejects a slot that omits the adapter, and names it in the suggestion", () => {
    const direct: WorkflowInputMap = {
      version: 1,
      fields: [{ ...refVideos, slots: [{ nodeId: "152", input: "file", consumerNodeId: "136", consumerInput: "ref_videos.ref_video_0" }] }],
    };
    const { issues } = validateInputMap(direct, H3_R2V_VIDEO);
    const err = issues.find((i) => i.severity === "error");
    expect(err?.message).toContain("wired from node 151");
    expect(err?.suggestion).toContain("linkNodeId to 151");
  });

  test("rejects an adapter that does not actually read the loader", () => {
    const wrong: WorkflowInputMap = {
      version: 1,
      fields: [{ ...refVideos, slots: [{ ...refVideos.slots![0], linkNodeId: "137" }] }],
    };
    const { issues } = validateInputMap(wrong, H3_R2V_VIDEO);
    expect(issues.some((i) => i.severity === "error" && /does not read the slot's loader 152/.test(i.message))).toBe(true);
  });

  test("fills the loader's filename and links the group from the adapter", async () => {
    const { wf, applied } = await render(MAP, {
      prompt: "she keeps walking",
      referenceImagePaths: ["/a/face.png"],
      referenceVideoPaths: ["/a/tail.mp4"],
    });

    expect(wf["152"].inputs.file).toBe("up-tail.mp4");
    // Not ["152", 0] - that would hand the generator a VIDEO where it wants frames.
    expect(wf["136"].inputs["ref_videos.ref_video_0"]).toEqual(["151", 0]);
    expect(wf["151"]).toBeDefined();
    expect(applied.some((a) => a.nodeId === "152" && a.input === "file" && a.value === "up-tail.mp4")).toBe(true);
  });

  test("an unsupplied video reference prunes the group AND both chain nodes", async () => {
    const { wf, slotPlans } = await render(MAP, {
      prompt: "no video reference this time",
      referenceImagePaths: ["/a/face.png"],
    });

    expect("ref_videos.ref_video_0" in wf["136"].inputs).toBe(false);
    expect(wf["151"]).toBeUndefined();
    expect(wf["152"]).toBeUndefined();

    const plan = slotPlans.find((p) => p.fieldKey === "reference_videos")!;
    expect(plan.filled).toBe(0);
    // Consumer end first: the adapter only becomes unreferenced once the group
    // key that read it is gone, and the loader only once the adapter goes.
    expect(plan.removedNodes).toEqual(["151", "152"]);
  });

  test("growing past the exported slot clones the loader AND its adapter", async () => {
    const twoSlots: WorkflowInputMap = {
      ...MAP,
      fields: MAP.fields.map((f) => (f.key === "reference_videos" ? { ...f, maxSlots: 2 } : f)),
    };
    const { wf, slotPlans } = await render(twoSlots, {
      prompt: "two motion references",
      referenceImagePaths: ["/a/face.png"],
      referenceVideoPaths: ["/a/one.mp4", "/a/two.mp4"],
    });

    const plan = slotPlans.find((p) => p.fieldKey === "reference_videos")!;
    expect(plan.filled).toBe(2);
    expect(plan.addedKeys).toEqual(["136.ref_videos.ref_video_1"]);

    const link = wf["136"].inputs["ref_videos.ref_video_1"] as [string, number];
    const clonedAdapter = wf[link[0]];
    expect(clonedAdapter.class_type).toBe("GetVideoComponents");
    // The cloned adapter must read the CLONED loader, not the original.
    const clonedLoaderId = (clonedAdapter.inputs.video as [string, number])[0];
    expect(clonedLoaderId).not.toBe("152");
    expect(wf[clonedLoaderId].class_type).toBe("LoadVideo");
    expect(wf[clonedLoaderId].inputs.file).toBe("up-two.mp4");
    expect(wf["152"].inputs.file).toBe("up-one.mp4");
  });
});

describe("a reference role mapped as a single path", () => {
  /** What the mapping agent produced before video groups were understood. */
  const scalarVideo: InputField = {
    key: "reference_videos", label: "Reference video", role: "reference_videos",
    targets: [{ nodeId: "152", input: "file" }],
    valueType: "video_path", requirement: "when_asked", guidance: "Motion reference.",
  };
  const scalarMap: WorkflowInputMap = { version: 1, fps: 24, fields: [refImages, scalarVideo] };

  test("is an error against an r2v workflow, naming the type it should be", () => {
    const issues = checkTypeExpectations(scalarMap, "r2v");
    const err = issues.find((i) => i.fieldKey === "reference_videos");
    expect(err?.severity).toBe("error");
    expect(err?.message).toContain("not video_path_list");
  });

  test("still never writes an array into the graph - ComfyUI would read it as a link", async () => {
    const { wf, resolved } = await render(scalarMap, {
      referenceImagePaths: ["/a/face.png"],
      referenceVideoPaths: ["/a/tail.mp4", "/a/other.mp4"],
    });

    expect(wf["152"].inputs.file).toBe("up-tail.mp4");
    expect(Array.isArray(wf["152"].inputs.file)).toBe(false);
    expect(resolved.conversions.some((c) => /used the first, dropped 1/.test(c))).toBe(true);
  });
});

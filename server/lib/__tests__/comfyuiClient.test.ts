import { describe, test, expect } from "bun:test";
import {
  analyzeWorkflow,
  sanitizePromptText,
  injectPrompt,
  overrideResolution,
  overrideFrames,
  overrideSamplerParams,
  resolveNodeIds,
  parseWorkflowIdList,
} from "../comfyuiClient";

// --- Sample workflows ---

const T2I_WORKFLOW = JSON.stringify({
  "1": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["2", 0] } },
  "2": { class_type: "CheckpointLoaderSimple", inputs: {} },
  "3": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "4": { class_type: "KSampler", inputs: { seed: 1, cfg: 7, steps: 20, sampler_name: "euler" } },
  "5": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["4", 0] } },
});

const I2V_WORKFLOW = JSON.stringify({
  "1": { class_type: "LoadImage", inputs: { image: "input.png" } },
  "2": { class_type: "CLIPTextEncode", inputs: { text: "a video", clip: ["3", 0] } },
  "3": { class_type: "CheckpointLoaderSimple", inputs: {} },
  "4": { class_type: "EmptyLTXVLatentVideo", inputs: { width: 768, height: 512, length: 49, batch_size: 1 } },
  "5": { class_type: "KSamplerAdvanced", inputs: { seed: 1, cfg: 3, steps: 30 } },
  "6": { class_type: "SaveVideo", inputs: { filename_prefix: "vid" } },
});

const T2M_WORKFLOW = JSON.stringify({
  "1": { class_type: "TextEncodeAceStepAudio1.5", inputs: { tags: "rock music", lyrics: "[Verse] hello" } },
  "2": { class_type: "EmptyAceStep1.5LatentAudio", inputs: { seconds: 30 } },
  "3": { class_type: "SaveAudioMP3", inputs: { audio: ["2", 0] } },
});

const TTS_WORKFLOW = JSON.stringify({
  "15": { class_type: "LoadAudio", inputs: { audio: "tim2.mp3" } },
  "16": { class_type: "PreviewAudio", inputs: { audio: ["44", 0] } },
  "44": { class_type: "VibeVoiceSingleSpeakerNode", inputs: { text: "Hello world", model: "VibeVoice-Large", seed: 123, voice_to_clone: ["15", 0] } },
  "45": { class_type: "SaveAudioMP3", inputs: { filename_prefix: "audio/ComfyUI", audio: ["44", 0] } },
});

// Workflow with positive AND negative prompt nodes + CFGGuider (like LTX 2.3)
const POS_NEG_WORKFLOW = JSON.stringify({
  "34": { class_type: "LTXVConditioning", inputs: { frame_rate: ["65", 0], positive: ["36", 0], negative: ["35", 0] } },
  "35": { class_type: "CLIPTextEncode", inputs: { text: "blurry, low quality", clip: ["43", 0] } },
  "36": { class_type: "CLIPTextEncode", inputs: { text: "A person walking", clip: ["43", 0] } },
  "26": { class_type: "CFGGuider", inputs: { cfg: 1, model: ["46", 0], positive: ["34", 0], negative: ["34", 1] } },
  "48": { class_type: "LoadImage", inputs: { image: "photo.png" } },
  "47": { class_type: "SaveVideo", inputs: { filename_prefix: "LTX-", format: "mp4" } },
});

const IA2V_WORKFLOW = JSON.stringify({
  "48": { class_type: "LoadImage", inputs: { image: "photo.png" } },
  "60": { class_type: "VHS_LoadAudioUpload", inputs: { audio: "voice.mp3", start_time: 0, duration: 10 } },
  "36": { class_type: "CLIPTextEncode", inputs: { text: "a person speaking", clip: ["43", 0] } },
  "43": { class_type: "DualCLIPLoader", inputs: {} },
  "47": { class_type: "SaveVideo", inputs: { filename_prefix: "LTX-", format: "mp4" } },
  "32": { class_type: "RandomNoise", inputs: { noise_seed: 12345 } },
});

// --- analyzeWorkflow ---

describe("analyzeWorkflow", () => {
  test("detects t2i workflow", () => {
    const result = analyzeWorkflow(T2I_WORKFLOW);
    expect(result.suggestedType).toBe("t2i");
    expect(result.promptNodeId).toBe("1");
    expect(result.outputNodeId).toBe("5");
    expect(result.imageInputNodeId).toBeNull();
    expect(result.width).toBe(512);
    expect(result.height).toBe(512);
    expect(result.cfg).toBe(7);
  });

  test("detects i2v workflow", () => {
    const result = analyzeWorkflow(I2V_WORKFLOW);
    expect(result.suggestedType).toBe("i2v");
    expect(result.promptNodeId).toBe("2");
    expect(result.outputNodeId).toBe("6");
    expect(result.imageInputNodeId).toBe("1");
    expect(result.frames).toBe(49); // length on EmptyLTXVLatentVideo
  });

  test("detects t2m workflow", () => {
    const result = analyzeWorkflow(T2M_WORKFLOW);
    expect(result.suggestedType).toBe("t2m");
    expect(result.promptNodeId).toBe("1");
    expect(result.outputNodeId).toBe("3");
  });

  test("detects tts workflow", () => {
    const result = analyzeWorkflow(TTS_WORKFLOW);
    expect(result.suggestedType).toBe("tts");
    expect(result.promptNodeId).toBe("44");
    expect(result.outputNodeId).toBe("16"); // PreviewAudio (node 16) comes first in numeric iteration order
    expect(result.voiceInputNodeId).toBe("15");
  });

  test("detects ia2v workflow", () => {
    const result = analyzeWorkflow(IA2V_WORKFLOW);
    expect(result.suggestedType).toBe("ia2v");
    expect(result.promptNodeId).toBe("36");
    expect(result.outputNodeId).toBe("47");
    expect(result.imageInputNodeId).toBe("48");
    expect(result.audioInputNodeId).not.toBeNull();
  });

  test("picks positive prompt node over negative when both exist", () => {
    const result = analyzeWorkflow(POS_NEG_WORKFLOW);
    expect(result.promptNodeId).toBe("36"); // positive, NOT "35" (negative)
    expect(result.suggestedType).toBe("i2v");
    expect(result.imageInputNodeId).toBe("48");
  });

  test("detects CFG from CFGGuider nodes", () => {
    const result = analyzeWorkflow(POS_NEG_WORKFLOW);
    expect(result.cfg).toBe(1);
  });

  test("returns sensible defaults for invalid JSON", () => {
    const result = analyzeWorkflow("not json");
    expect(result.suggestedType).toBe("t2i");
    expect(result.promptNodeId).toBeNull();
    expect(result.details).toContain("Invalid JSON");
  });

  test("returns sensible defaults for empty workflow", () => {
    const result = analyzeWorkflow("{}");
    expect(result.suggestedType).toBe("t2i");
    expect(result.promptNodeId).toBeNull();
    expect(result.outputNodeId).toBeNull();
  });
});

// --- sanitizePromptText ---

describe("sanitizePromptText", () => {
  test("replaces smart quotes with ASCII", () => {
    expect(sanitizePromptText("\u201Chello\u201D")).toBe('"hello"');
    expect(sanitizePromptText("\u2018world\u2019")).toBe("'world'");
  });

  test("replaces em/en dashes", () => {
    expect(sanitizePromptText("one\u2013two\u2014three")).toBe("one-two-three");
  });

  test("passes through normal text unchanged", () => {
    expect(sanitizePromptText("a cat sitting on a mat")).toBe("a cat sitting on a mat");
  });
});

describe("parseWorkflowIdList", () => {
  test("parses a JSON array of workflow IDs", () => {
    expect(parseWorkflowIdList('["wf-1","wf-2"]')).toEqual(["wf-1", "wf-2"]);
  });

  test("ignores invalid JSON and non-arrays", () => {
    expect(parseWorkflowIdList("not json")).toEqual([]);
    expect(parseWorkflowIdList('{"id":"wf-1"}')).toEqual([]);
  });
});

// --- injectPrompt ---

describe("injectPrompt", () => {
  test("injects text into CLIPTextEncode node", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    injectPrompt(wf, "1", "a dog on a beach", "", false);
    expect(wf["1"].inputs.text).toBe("a dog on a beach");
  });

  test("appends postfix to prompt", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    injectPrompt(wf, "1", "a dog", "cinematic lighting", false);
    expect(wf["1"].inputs.text).toBe("a dog, cinematic lighting");
  });

  test("injects into TTS node text field", () => {
    const wf = JSON.parse(TTS_WORKFLOW);
    injectPrompt(wf, "44", "Welcome everyone", "", false);
    expect(wf["44"].inputs.text).toBe("Welcome everyone");
  });

  test("injects into audio prompt node with tags and lyrics", () => {
    const wf = JSON.parse(T2M_WORKFLOW);
    injectPrompt(wf, "1", "generic prompt", "", true, { tags: "jazz, smooth", lyrics: "[Verse] la la" });
    expect(wf["1"].inputs.tags).toBe("jazz, smooth");
    expect(wf["1"].inputs.lyrics).toBe("[Verse] la la");
  });

  test("uses prompt as tags fallback for audio prompt", () => {
    const wf = JSON.parse(T2M_WORKFLOW);
    injectPrompt(wf, "1", "rock anthem", "", true, {});
    expect(wf["1"].inputs.tags).toBe("rock anthem");
  });

  test("no-ops for missing node", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    injectPrompt(wf, "999", "test", "", false);
    // Should not throw
    expect(wf["1"].inputs.text).toBe("a cat");
  });
});

// --- overrideResolution ---

describe("overrideResolution", () => {
  test("overrides width and height on latent image nodes", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideResolution(wf, 1024, 768);
    expect(wf["3"].inputs.width).toBe(1024);
    expect(wf["3"].inputs.height).toBe(768);
  });

  test("overrides only width when height not provided", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideResolution(wf, 1024);
    expect(wf["3"].inputs.width).toBe(1024);
    expect(wf["3"].inputs.height).toBe(512); // unchanged
  });

  test("no-ops when neither provided", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideResolution(wf);
    expect(wf["3"].inputs.width).toBe(512);
    expect(wf["3"].inputs.height).toBe(512);
  });
});

// --- overrideFrames ---

describe("overrideFrames", () => {
  test("overrides frame count on video latent nodes", () => {
    const wf = JSON.parse(I2V_WORKFLOW);
    overrideFrames(wf, 97);
    expect(wf["4"].inputs.length).toBe(97);
  });

  test("no-ops for zero or negative", () => {
    const wf = JSON.parse(I2V_WORKFLOW);
    overrideFrames(wf, 0);
    expect(wf["4"].inputs.length).toBe(49);
  });
});

// --- overrideSamplerParams ---

describe("overrideSamplerParams", () => {
  test("overrides CFG on sampler nodes", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideSamplerParams(wf, 3.5);
    expect(wf["4"].inputs.cfg).toBe(3.5);
  });

  test("overrides steps on sampler nodes", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideSamplerParams(wf, undefined, 50);
    expect(wf["4"].inputs.steps).toBe(50);
  });

  test("sets specific seed on sampler nodes", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideSamplerParams(wf, undefined, undefined, 42);
    expect(wf["4"].inputs.seed).toBe(42);
  });

  test("randomizes seed when not provided", () => {
    const wf = JSON.parse(T2I_WORKFLOW);
    overrideSamplerParams(wf);
    expect(wf["4"].inputs.seed).toBeGreaterThan(0);
    expect(wf["4"].inputs.seed).not.toBe(1); // original value
  });

  test("overrides CFG on CFGGuider nodes", () => {
    const wf = JSON.parse(POS_NEG_WORKFLOW);
    overrideSamplerParams(wf, 4.5);
    expect(wf["26"].inputs.cfg).toBe(4.5);
  });

  test("overrides noise_seed on RandomNoise nodes", () => {
    const wf = JSON.parse(IA2V_WORKFLOW);
    overrideSamplerParams(wf, undefined, undefined, 99);
    expect(wf["32"].inputs.noise_seed).toBe(99);
  });
});

// --- resolveNodeIds ---

describe("resolveNodeIds", () => {
  test("returns DB values when all present", () => {
    const result = resolveNodeIds(T2I_WORKFLOW, {
      promptNodeId: "1",
      outputNodeId: "5",
      imageInputNodeId: null,
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.promptNodeId).toBe("1");
  });

  test("re-analyzes when promptNodeId is missing", () => {
    const result = resolveNodeIds(TTS_WORKFLOW, {
      promptNodeId: null,
      outputNodeId: null,
      imageInputNodeId: null,
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.promptNodeId).toBe("44");
    expect(result.voiceInputNodeId).toBe("15");
  });

  test("re-analyzes when outputNodeId is missing", () => {
    const result = resolveNodeIds(IA2V_WORKFLOW, {
      promptNodeId: "36",
      outputNodeId: null,
      imageInputNodeId: null,
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.imageInputNodeId).toBe("48");
    expect(result.audioInputNodeId).not.toBeNull();
  });

  test("preserves existing non-null values during re-analysis", () => {
    const result = resolveNodeIds(IA2V_WORKFLOW, {
      promptNodeId: null,
      outputNodeId: null,
      imageInputNodeId: "99", // manually set, should be preserved
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.imageInputNodeId).toBe("99"); // not overwritten
    expect(result.promptNodeId).toBe("36"); // filled in
  });
});

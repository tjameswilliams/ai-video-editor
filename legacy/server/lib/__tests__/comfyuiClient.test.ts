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
  prepareWorkflow,
  normalizeBaseUrl,
} from "../comfyuiClient";

describe("normalizeBaseUrl", () => {
  test("strips trailing slashes that would build a 405-triggering //prompt", () => {
    expect(normalizeBaseUrl("http://192.168.1.50:8188/")).toBe("http://192.168.1.50:8188");
    expect(normalizeBaseUrl("http://host:8188///")).toBe("http://host:8188");
  });

  test("strips a pasted /prompt or /api/prompt endpoint path", () => {
    expect(normalizeBaseUrl("http://host:8188/prompt")).toBe("http://host:8188");
    expect(normalizeBaseUrl("http://host:8188/api/prompt/")).toBe("http://host:8188");
  });

  test("trims surrounding whitespace", () => {
    expect(normalizeBaseUrl("  http://host:8188 ")).toBe("http://host:8188");
  });

  test("leaves a clean URL and a path-prefixed reverse proxy untouched", () => {
    expect(normalizeBaseUrl("http://192.168.1.50:8188")).toBe("http://192.168.1.50:8188");
    expect(normalizeBaseUrl("https://gpu.example.com/comfy")).toBe("https://gpu.example.com/comfy");
  });
});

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

// Fish Audio S2 voice-clone TTS: the prompt text is wired in from a separate
// titled "Prompt" primitive (node 45) rather than sitting on the TTS node's own
// `text` field, and the output is a PreviewAudio node. Regression guard: this
// must classify as "tts" (not "t2m"), otherwise the TTS plugin's workflow_type
// lookup never finds it and the agent can't run it.
const FISH_S2_TTS_WORKFLOW = JSON.stringify({
  "14": { class_type: "FishS2VoiceCloneTTS", _meta: { title: "Fish S2 Voice Clone TTS" }, inputs: { model_path: "s2-pro-fp8", text: ["45", 0], reference_audio: ["15", 0], seed: 42 } },
  "15": { class_type: "LoadAudio", _meta: { title: "Load Audio" }, inputs: { audio: "tim2.mp3" } },
  "16": { class_type: "PreviewAudio", _meta: { title: "Preview Audio" }, inputs: { audio: ["14", 0] } },
  "45": { class_type: "PrimitiveStringMultiline", _meta: { title: "Prompt" }, inputs: { value: "Hello! [excited] This is my cloned voice." } },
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

// FFLF workflow: two LoadImage nodes feeding a video output. The first is the
// start frame, the second is the end frame.
const FFLF_WORKFLOW = JSON.stringify({
  "10": { class_type: "LoadImage", inputs: { image: "start.png" } },
  "11": { class_type: "LoadImage", inputs: { image: "end.png" } },
  "20": { class_type: "CLIPTextEncode", inputs: { text: "transition", clip: ["21", 0] } },
  "21": { class_type: "CLIPLoader", inputs: {} },
  "30": { class_type: "EmptyLTXVLatentVideo", inputs: { width: 768, height: 512, length: 49, batch_size: 1 } },
  "40": { class_type: "KSampler", inputs: { seed: 1, cfg: 3, steps: 30 } },
  "50": { class_type: "SaveVideo", inputs: { filename_prefix: "fflf" } },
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

  test("detects Fish S2 tts workflow with prompt wired from a titled primitive", () => {
    const result = analyzeWorkflow(FISH_S2_TTS_WORKFLOW);
    expect(result.suggestedType).toBe("tts");
    expect(result.promptNodeId).toBe("45"); // the titled "Prompt" primitive, not the TTS node's own text field
    expect(result.voiceInputNodeId).toBe("15");
    expect(result.outputNodeId).toBe("16");
  });

  test("detects ia2v workflow", () => {
    const result = analyzeWorkflow(IA2V_WORKFLOW);
    expect(result.suggestedType).toBe("ia2v");
    expect(result.promptNodeId).toBe("36");
    expect(result.outputNodeId).toBe("47");
    expect(result.imageInputNodeId).toBe("48");
    expect(result.audioInputNodeId).not.toBeNull();
  });

  test("detects fflf workflow from two image-input nodes + video output", () => {
    const result = analyzeWorkflow(FFLF_WORKFLOW);
    expect(result.suggestedType).toBe("fflf");
    expect(result.imageInputNodeId).toBe("10");
    expect(result.endImageInputNodeId).toBe("11");
    expect(result.outputNodeId).toBe("50");
  });

  test("i2v workflow does NOT pick endImageInputNodeId (single LoadImage)", () => {
    const result = analyzeWorkflow(I2V_WORKFLOW);
    expect(result.endImageInputNodeId).toBeNull();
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

  test("leaves cfg null for multi-sampler workflows with differing CFG values", () => {
    // Two-stage pipeline: base sampler at cfg=4, refiner sampler at cfg=1.
    // Auto-populating defaultCfg from either value would later force both
    // samplers to that cfg via overrideSamplerParams and break the pipeline.
    const MULTI_SAMPLER = JSON.stringify({
      "3": { class_type: "KSampler", inputs: { seed: 1, cfg: 4, steps: 28, sampler_name: "ddim", positive: ["6", 0], negative: ["7", 0], latent_image: ["12", 0] } },
      "6": { class_type: "CLIPTextEncode", inputs: { text: "a cat", clip: ["10", 0] } },
      "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["10", 0] } },
      "10": { class_type: "CLIPLoader", inputs: {} },
      "12": { class_type: "EmptySD3LatentImage", inputs: { width: 1280, height: 720, batch_size: 1 } },
      "27": { class_type: "KSampler", inputs: { seed: 2, cfg: 1, steps: 8, sampler_name: "res_multistep", positive: ["24", 0], negative: ["25", 0], latent_image: ["26", 0] } },
      "24": { class_type: "CLIPTextEncode", inputs: { text: "refine detail", clip: ["22", 0] } },
      "25": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["24", 0] } },
      "22": { class_type: "CLIPLoader", inputs: {} },
      "26": { class_type: "VAEEncode", inputs: {} },
      "29": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["27", 0] } },
    });
    const result = analyzeWorkflow(MULTI_SAMPLER);
    expect(result.cfg).toBeNull();
    expect(result.details.some((d) => d.includes("Multi-sampler"))).toBe(true);
  });

  test("keeps cfg when all samplers share the same value", () => {
    const SAME_CFG = JSON.stringify({
      "1": { class_type: "CLIPTextEncode", inputs: { text: "a cat" } },
      "2": { class_type: "KSampler", inputs: { seed: 1, cfg: 7, steps: 20 } },
      "3": { class_type: "KSampler", inputs: { seed: 2, cfg: 7, steps: 8 } },
      "4": { class_type: "SaveImage", inputs: {} },
    });
    const result = analyzeWorkflow(SAME_CFG);
    expect(result.cfg).toBe(7);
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

  test("prefers a string-primitive node titled 'Prompt' over inline CLIPTextEncode text", () => {
    // Mirrors the LTX workflow shape where the author put the user-facing
    // prompt in a PrimitiveStringMultiline titled "Prompt" while leaving
    // scaffolding text hardcoded inside CLIPTextEncode. The analyzer should
    // pick the primitive, not the CLIP node.
    const PRIMITIVE_TITLED = JSON.stringify({
      "10": {
        class_type: "PrimitiveStringMultiline",
        inputs: { value: "scaffold default" },
        _meta: { title: "Prompt" },
      },
      "11": {
        class_type: "CLIPTextEncode",
        inputs: { text: "inline hardcoded text", clip: ["12", 0] },
      },
      "12": { class_type: "CLIPLoader", inputs: {} },
      "13": { class_type: "SaveImage", inputs: { images: ["11", 0] } },
    });
    const result = analyzeWorkflow(PRIMITIVE_TITLED);
    expect(result.promptNodeId).toBe("10");
  });

  test("accepts 'User Prompt' and 'Positive Prompt' titles, rejects 'Negative Prompt'", () => {
    const wf = JSON.stringify({
      "1": {
        class_type: "PrimitiveStringMultiline",
        inputs: { value: "n" },
        _meta: { title: "Negative Prompt" },
      },
      "2": {
        class_type: "PrimitiveStringMultiline",
        inputs: { value: "p" },
        _meta: { title: "Positive Prompt" },
      },
      "3": { class_type: "SaveImage", inputs: {} },
    });
    const result = analyzeWorkflow(wf);
    expect(result.promptNodeId).toBe("2");
  });

  test("resolves an inline `prompt` input when the graph has no text-encode node", () => {
    // MiniMax H3 shape: the prompt is a literal string on the generating node
    // and there is no CLIPTextEncode anywhere. Before the inline fallback this
    // returned null, so prepareWorkflow skipped injection and every render
    // reused the prompt baked in at export time.
    const wf = JSON.stringify({
      "105:104": {
        class_type: "MiniMaxH3ImageToVideo",
        inputs: {
          prompt: "baked-in prompt from export",
          width: ["115", 0],
          height: ["115", 1],
          clip: ["105:13", 0],
          first_frame: ["114", 0],
        },
      },
      "114": { class_type: "LoadImage", inputs: { image: "frame.png" } },
      "92": { class_type: "SaveVideo", inputs: { filename_prefix: "video/MiniMax_H3", video: ["105:91", 0] } },
    });
    const result = analyzeWorkflow(wf);
    expect(result.promptNodeId).toBe("105:104");
    expect(result.suggestedType).toBe("i2v");
  });

  test("prefers a text-encode node over an inline prompt input", () => {
    const wf = JSON.stringify({
      "1": { class_type: "SomeSampler", inputs: { prompt: "inline scaffolding" } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "real prompt", clip: ["3", 0] } },
      "3": { class_type: "CLIPLoader", inputs: {} },
      "4": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
    });
    expect(analyzeWorkflow(wf).promptNodeId).toBe("2");
  });

  test("resolves frames through a Duration × FrameRate math chain (LTX-style)", () => {
    // Latent length is a math expression `a * b + 1` where a=Duration (20s)
    // and b=Frame Rate (25). The analyzer should report 20*25+1 = 501.
    const wf = JSON.stringify({
      "latent": {
        class_type: "EmptyLTXVLatentVideo",
        inputs: { width: 1280, height: 720, length: ["math", 1], batch_size: 1 },
      },
      "math": {
        class_type: "ComfyMathExpression",
        inputs: { expression: "a * b + 1", "values.a": ["dur", 0], "values.b": ["fps", 0] },
      },
      "dur": { class_type: "PrimitiveFloat", inputs: { value: 20 }, _meta: { title: "Duration" } },
      "fps": { class_type: "PrimitiveInt", inputs: { value: 25 }, _meta: { title: "Frame Rate" } },
      "save": { class_type: "SaveVideo", inputs: { video: ["latent", 0] } },
    });
    const result = analyzeWorkflow(wf);
    expect(result.frames).toBe(501);
  });

  test("ignores untitled string primitives - title is the only signal", () => {
    // Without an explicit title, a PrimitiveStringMultiline is just data -
    // we don't want to clobber it. Fall back to the CLIPTextEncode.
    const wf = JSON.stringify({
      "1": { class_type: "PrimitiveStringMultiline", inputs: { value: "unrelated" } },
      "2": { class_type: "CLIPTextEncode", inputs: { text: "real prompt", clip: ["3", 0] } },
      "3": { class_type: "CLIPLoader", inputs: {} },
      "4": { class_type: "SaveImage", inputs: { images: ["2", 0] } },
    });
    const result = analyzeWorkflow(wf);
    expect(result.promptNodeId).toBe("2");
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

  test("injects into an inline `prompt` input, leaving negative_prompt alone", () => {
    const wf = {
      "105:104": {
        class_type: "MiniMaxH3ImageToVideo",
        inputs: { negative_prompt: "blurry", prompt: "baked-in", first_frame: ["114", 0] },
      },
    };
    injectPrompt(wf, "105:104", "a cat in a spaceship", "", false);
    expect(wf["105:104"].inputs.prompt).toBe("a cat in a spaceship");
    expect(wf["105:104"].inputs.negative_prompt).toBe("blurry");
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

  test("writes to a PrimitiveStringMultiline's value field via the string-fallback path", () => {
    const wf = {
      "10": {
        class_type: "PrimitiveStringMultiline",
        inputs: { value: "scaffold default" },
        _meta: { title: "Prompt" },
      },
    };
    injectPrompt(wf, "10", "the user's prompt", "", false);
    expect(wf["10"].inputs.value).toBe("the user's prompt");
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

  test("inverts a Duration × FrameRate math chain to hit the requested frame count", () => {
    // Workflow shape: video latent + audio latent both consume the same
    // math node, so writing to Duration once should propagate to both.
    const wf = {
      "video": {
        class_type: "EmptyLTXVLatentVideo",
        inputs: { width: 1280, height: 720, length: ["math", 1], batch_size: 1 },
      },
      "audio": {
        class_type: "LTXVEmptyLatentAudio",
        inputs: { frames_number: ["math", 1], batch_size: 1 },
      },
      "math": {
        class_type: "ComfyMathExpression",
        inputs: { expression: "a * b + 1", "values.a": ["dur", 0], "values.b": ["fps", 0] },
      },
      "dur": { class_type: "PrimitiveFloat", inputs: { value: 20 }, _meta: { title: "Duration" } },
      "fps": { class_type: "PrimitiveInt", inputs: { value: 25 }, _meta: { title: "Frame Rate" } },
    };
    overrideFrames(wf, 51); // want 51 frames → duration = (51-1)/25 = 2.0s
    expect(wf["dur"].inputs.value).toBe(2);
    expect(wf["fps"].inputs.value).toBe(25); // untouched
  });

  test("rounds duration to an integer when the Duration primitive is a PrimitiveInt", () => {
    const wf = {
      "video": {
        class_type: "EmptyLTXVLatentVideo",
        inputs: { length: ["math", 1] },
      },
      "math": {
        class_type: "ComfyMathExpression",
        inputs: { expression: "a*b", "values.a": ["dur", 0], "values.b": ["fps", 0] },
      },
      "dur": { class_type: "PrimitiveInt", inputs: { value: 2 }, _meta: { title: "Duration" } },
      "fps": { class_type: "PrimitiveInt", inputs: { value: 24 }, _meta: { title: "FPS" } },
    };
    overrideFrames(wf, 73); // 73 / 24 = 3.041… → rounds to 3
    expect(wf["dur"].inputs.value).toBe(3);
  });

  test("leaves the workflow alone when the math expression isn't recognized", () => {
    // Defensive: an unrecognized expression should not silently mis-set
    // duration. Better to leave the workflow at its defaults than guess.
    const wf = {
      "video": { class_type: "EmptyLTXVLatentVideo", inputs: { length: ["math", 1] } },
      "math": {
        class_type: "ComfyMathExpression",
        inputs: { expression: "sqrt(a) + b", "values.a": ["dur", 0], "values.b": ["fps", 0] },
      },
      "dur": { class_type: "PrimitiveFloat", inputs: { value: 4 }, _meta: { title: "Duration" } },
      "fps": { class_type: "PrimitiveInt", inputs: { value: 25 }, _meta: { title: "Frame Rate" } },
    };
    overrideFrames(wf, 100);
    expect(wf["dur"].inputs.value).toBe(4);
    expect(wf["fps"].inputs.value).toBe(25);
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

// --- prepareWorkflow CFG-fallback behavior ---

describe("prepareWorkflow", () => {
  // Mirrors the CHROMA + ZIT pipeline that surfaced the original bug: base
  // sampler intentionally at cfg=4, refiner intentionally at cfg=1. Auto-
  // populating a single defaultCfg and force-applying it would force the
  // base sampler to cfg=1, halving its compute and tanking quality.
  const MULTI_STAGE_WF = JSON.stringify({
    "3": { class_type: "KSampler", inputs: { seed: 1, cfg: 4, steps: 28, sampler_name: "ddim", positive: ["6", 0], negative: ["7", 0], latent_image: ["12", 0] } },
    "6": { class_type: "CLIPTextEncode", inputs: { text: "PLACEHOLDER", clip: ["10", 0] } },
    "7": { class_type: "CLIPTextEncode", inputs: { text: "blurry", clip: ["10", 0] } },
    "10": { class_type: "CLIPLoader", inputs: {} },
    "12": { class_type: "EmptySD3LatentImage", inputs: { width: 1280, height: 720, batch_size: 1 } },
    "27": { class_type: "KSampler", inputs: { seed: 2, cfg: 1, steps: 8, sampler_name: "res_multistep", positive: ["24", 0], negative: ["25", 0], latent_image: ["26", 0] } },
    "24": { class_type: "CLIPTextEncode", inputs: { text: "refine", clip: ["22", 0] } },
    "25": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["24", 0] } },
    "22": { class_type: "CLIPLoader", inputs: {} },
    "26": { class_type: "VAEEncode", inputs: {} },
    "29": { class_type: "SaveImage", inputs: { filename_prefix: "out", images: ["28", 0] } },
  });

  test("does NOT fall back to workflowRow.defaultCfg when caller omits cfg", async () => {
    // Reproduces the production bug: workflow row has a stale defaultCfg=1
    // baked in from a pre-fix upload. On a first-time generate_image call
    // the agent passes no cfg, so the per-sampler values in the JSON must
    // be preserved untouched.
    const wf = await prepareWorkflow(
      MULTI_STAGE_WF,
      { prompt: "test prompt" },
      { promptNodeId: "6", defaultCfg: 1 },
      "http://unused",
    );
    expect(wf["3"].inputs.cfg).toBe(4);   // CHROMA base - preserved
    expect(wf["27"].inputs.cfg).toBe(1);  // ZIT refiner - preserved
  });

  test("explicit params.cfg still overrides every sampler (regenerate path)", async () => {
    const wf = await prepareWorkflow(
      MULTI_STAGE_WF,
      { prompt: "test prompt", cfg: 2.5 },
      { promptNodeId: "6", defaultCfg: 1 },
      "http://unused",
    );
    expect(wf["3"].inputs.cfg).toBe(2.5);
    expect(wf["27"].inputs.cfg).toBe(2.5);
  });

  test("still injects prompt and randomizes seeds independently per sampler", async () => {
    const wf = await prepareWorkflow(
      MULTI_STAGE_WF,
      { prompt: "a new prompt" },
      { promptNodeId: "6" },
      "http://unused",
    );
    expect(wf["6"].inputs.text).toBe("a new prompt");
    // Each sampler gets a fresh random seed; with no caller-supplied seed
    // they should not collide with the placeholder values (1 and 2).
    expect(wf["3"].inputs.seed).not.toBe(1);
    expect(wf["27"].inputs.seed).not.toBe(2);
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

  // Regression: a row with prompt + output set but endImageInputNodeId null
  // (e.g. saved before end-frame detection existed) must still backfill the
  // FFLF end node - otherwise the last frame is silently dropped at injection.
  test("backfills endImageInputNodeId even when prompt and output are present", () => {
    const result = resolveNodeIds(FFLF_WORKFLOW, {
      promptNodeId: "20",
      outputNodeId: "50",
      imageInputNodeId: "10",
      endImageInputNodeId: null, // missing on the stored row
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.imageInputNodeId).toBe("10");
    expect(result.endImageInputNodeId).toBe("11"); // resolved, not left null
  });

  test("preserves an explicitly stored endImageInputNodeId", () => {
    const result = resolveNodeIds(FFLF_WORKFLOW, {
      promptNodeId: "20",
      outputNodeId: "50",
      imageInputNodeId: "10",
      endImageInputNodeId: "11",
      audioInputNodeId: null,
      voiceInputNodeId: null,
    });
    expect(result.endImageInputNodeId).toBe("11");
  });
});

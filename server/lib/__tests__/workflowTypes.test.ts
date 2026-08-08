import { describe, test, expect } from "bun:test";
import {
  producesEmbeddedAudio, requiresSourceImage, producesVideo,
  isWorkflowType, WORKFLOW_TYPE_AGENT_NOTE, WORKFLOW_TYPES,
} from "../workflowTypes";
import { analyzeWorkflow } from "../comfyuiClient";
import { getSystemPrompt } from "../systemPrompt";

describe("workflow type taxonomy", () => {
  test("only the *va types produce their own audio", () => {
    expect(producesEmbeddedAudio("t2va")).toBe(true);
    expect(producesEmbeddedAudio("i2va")).toBe(true);
    // ia2v CONSUMES audio — the opposite relationship, and the one it's most
    // likely to be confused with.
    expect(producesEmbeddedAudio("ia2v")).toBe(false);
    expect(producesEmbeddedAudio("i2v")).toBe(false);
    expect(producesEmbeddedAudio("t2m")).toBe(false);
  });

  test("i2va requires a source image, t2va does not", () => {
    expect(requiresSourceImage("i2va")).toBe(true);
    expect(requiresSourceImage("t2va")).toBe(false);
  });

  test("both va types count as video producers", () => {
    expect(producesVideo("t2va")).toBe(true);
    expect(producesVideo("i2va")).toBe(true);
    expect(producesVideo("t2i")).toBe(false);
  });

  test("the new types are recognized as valid", () => {
    expect(isWorkflowType("i2va")).toBe(true);
    expect(isWorkflowType("t2va")).toBe(true);
    expect(isWorkflowType("nonsense")).toBe(false);
    expect(WORKFLOW_TYPES).toContain("i2va");
  });

  test("va notes forbid separate audio; the ia2v note requires supplied audio", () => {
    for (const t of ["t2va", "i2va"] as const) {
      const note = WORKFLOW_TYPE_AGENT_NOTE[t]!;
      expect(note).toContain("PRODUCES ITS OWN AUDIO");
      expect(note).toMatch(/do NOT call generate_tts or generate_audio/i);
    }
    expect(WORKFLOW_TYPE_AGENT_NOTE.ia2v).toContain("CONSUMES audio you supply");
  });
});

/**
 * A graph that decodes audio into its own video output is a *va workflow. The
 * signal is a VAEDecodeAudio (or an audio link into the video combiner) with no
 * audio INPUT node — an audio input makes the intent ambiguous, which is the
 * mapping session's job rather than a heuristic's.
 */
describe("analyzeWorkflow embedded-audio detection", () => {
  const base = {
    "92": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
    "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0], audio: ["121", 0] } },
    "121": { class_type: "VAEDecodeAudio", inputs: { samples: ["125", 0] } },
    "122": { class_type: "VAEDecode", inputs: { samples: ["125", 0] } },
    "125": { class_type: "SamplerCustomAdvanced", inputs: {} },
  };

  test("image input + self-decoded audio → i2va", () => {
    const g = { ...base, "137": { class_type: "LoadImage", inputs: { image: "a.png" } } };
    expect(analyzeWorkflow(JSON.stringify(g)).suggestedType).toBe("i2va");
  });

  test("no image input + self-decoded audio → t2va", () => {
    expect(analyzeWorkflow(JSON.stringify(base)).suggestedType).toBe("t2va");
  });

  test("an audio INPUT node makes it ambiguous — stays ia2v for the mapper to settle", () => {
    const g = {
      ...base,
      "137": { class_type: "LoadImage", inputs: { image: "a.png" } },
      "142": { class_type: "LoadAudio", inputs: { audio: "a.wav" } },
    };
    expect(analyzeWorkflow(JSON.stringify(g)).suggestedType).toBe("ia2v");
  });

  test("a silent video workflow is unaffected", () => {
    const g = {
      "92": { class_type: "SaveVideo", inputs: { video: ["130", 0] } },
      "130": { class_type: "CreateVideo", inputs: { fps: 24, images: ["122", 0] } },
      "122": { class_type: "VAEDecode", inputs: {} },
      "137": { class_type: "LoadImage", inputs: { image: "a.png" } },
    };
    expect(analyzeWorkflow(JSON.stringify(g)).suggestedType).toBe("i2v");
  });

  test("an audio-only workflow is still t2m, not t2va", () => {
    const g = {
      "1": { class_type: "SaveAudioMP3", inputs: { audio: ["2", 0] } },
      "2": { class_type: "VAEDecodeAudio", inputs: {} },
    };
    expect(analyzeWorkflow(JSON.stringify(g)).suggestedType).toBe("t2m");
  });
});

describe("system prompt audio guidance", () => {
  const withTypes = (types: string[]) => getSystemPrompt({
    availableWorkflows: types.map((type, i) => ({
      id: `w${i}`, name: `wf-${type}`, type, isDefault: i === 0,
    })),
  });

  test("a va workflow adds the three-way sound rule and its per-workflow note", () => {
    const out = withTypes(["i2va"]);
    expect(out).toContain("VIDEO SOUND — three different things");
    expect(out).toContain("PRODUCES ITS OWN AUDIO");
    expect(out).toMatch(/do NOT call generate_tts or generate_audio/i);
  });

  test("the rule is omitted entirely when no va workflow is configured", () => {
    const out = withTypes(["i2v", "ia2v", "t2i"]);
    expect(out).not.toContain("VIDEO SOUND — three different things");
    // ...but ia2v still gets its own note, since that distinction always applies.
    expect(out).toContain("CONSUMES audio you supply");
  });
});

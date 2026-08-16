import { describe, test, expect } from "bun:test";
import { renderR2VGuide, capacityFromInputMap } from "../r2vPromptGuide";
import type { WorkflowInputMap } from "../workflowInputMap";

function mapWith(imageSlots: number, audioSlots: number, extra: Partial<WorkflowInputMap> = {}, videoSlots = 0): string {
  const slots = (n: number, group: string, input: string) =>
    Array.from({ length: n }, (_, i) => ({
      nodeId: `${100 + i}`, input,
      consumerNodeId: "136", consumerInput: `${group}.${group.slice(0, -1)}_${i}`,
    }));
  const map: WorkflowInputMap = {
    version: 1,
    fields: [
      {
        key: "reference_images", label: "Refs", role: "reference_images",
        targets: [], slots: slots(imageSlots, "ref_images", "image"),
        valueType: "image_path_list", requirement: "always", guidance: "x",
      },
      ...(audioSlots > 0 ? [{
        key: "reference_audio", label: "Audio", role: "reference_audios" as const,
        targets: [], slots: slots(audioSlots, "ref_audios", "audio"),
        valueType: "audio_path_list" as const, requirement: "when_asked" as const, guidance: "x",
      }] : []),
      ...(videoSlots > 0 ? [{
        key: "reference_videos", label: "Video refs", role: "reference_videos" as const,
        targets: [], slots: slots(videoSlots, "ref_videos", "video"),
        valueType: "video_path_list" as const, requirement: "when_asked" as const, guidance: "x",
      }] : []),
    ],
    ...extra,
  };
  return JSON.stringify(map);
}

describe("capacityFromInputMap", () => {
  test("reads the declared slot counts", () => {
    expect(capacityFromInputMap(mapWith(4, 1))).toEqual({ images: 4, audios: 1, videos: 0 });
  });

  test("reads a declared video-reference slot count", () => {
    expect(capacityFromInputMap(mapWith(4, 1, {}, 2))).toEqual({ images: 4, audios: 1, videos: 2 });
  });

  test("honours maxSlots over the exported slot count", () => {
    const raw = JSON.parse(mapWith(4, 1)) as WorkflowInputMap;
    raw.fields[0].maxSlots = 9;
    expect(capacityFromInputMap(JSON.stringify(raw))?.images).toBe(9);
  });

  test("a map with no reference field has no capacity", () => {
    const plain: WorkflowInputMap = {
      version: 1,
      fields: [{ key: "prompt", label: "P", role: "prompt", targets: [{ nodeId: "1", input: "value" }], valueType: "string", requirement: "always", guidance: "x" }],
    };
    expect(capacityFromInputMap(JSON.stringify(plain))).toBeNull();
    expect(capacityFromInputMap(null)).toBeNull();
    expect(capacityFromInputMap("not json")).toBeNull();
  });

  test("a reference field marked never is not advertised as capacity", () => {
    const raw = JSON.parse(mapWith(4, 1)) as WorkflowInputMap;
    raw.fields[0].requirement = "never";
    expect(capacityFromInputMap(JSON.stringify(raw))).toBeNull();
  });
});

describe("renderR2VGuide", () => {
  const guide = renderR2VGuide({ images: 4, audios: 1, videos: 0 });

  test("states this workflow's real slot count, not the model's ceiling", () => {
    expect(guide).toContain("4 image slots and 1 audio slot");
    expect(guide).not.toContain("9 image");
  });

  test("carries the six sections and the label rules", () => {
    for (const section of [
      "subject_definitions", "summary", "retention_analysis",
      "detailed_description", "overall_soundscape", "non_diegetic_music",
    ]) {
      expect(guide).toContain(section);
    }
    expect(guide).toContain("SEVERAL PICTURES OF THE SAME PERSON ARE ONE SUBJECT");
    expect(guide).toContain("reference_images[0] is <Picture 1>");
  });

  test("carries both marker vocabularies verbatim", () => {
    for (const marker of ["fully_preserved", "partially_preserved", "attribute_transfer", "weak_reference"]) {
      expect(guide).toContain(marker);
    }
    for (const marker of ["fully_copy", "partially_copy"]) {
      expect(guide).toContain(marker);
    }
  });

  test("omits multi-speaker guidance on a one-audio-slot workflow", () => {
    // The whole point of scaling: narrator and per-speaker-voice advice is
    // unreachable noise when there is a single audio slot to fill.
    expect(guide).not.toContain("off-screen narrator");
    expect(guide).not.toContain("AUDIO SLOTS you can separate layers");
  });

  test("adds the layer-separation block when the workflow has several audio slots", () => {
    const wide = renderR2VGuide({ images: 9, audios: 3, videos: 0 });
    expect(wide).toContain("3 AUDIO SLOTS you can separate layers");
    expect(wide).toContain("off-screen narrator");
    expect(wide).toContain("total must stay under 15s");
  });

  test("drops every audio rule when the workflow has no audio slot", () => {
    const silent = renderR2VGuide({ images: 4, audios: 0, videos: 0 });
    expect(silent).toContain("no audio slot");
    // No audio label, task tag, marker or speaker id may leak through.
    expect(silent).not.toContain("<Audio");
    expect(silent).not.toContain("audio reference]");
    expect(silent).not.toContain("fully_copy");
    expect(silent).not.toContain("(S1)");
    // The visual half must survive intact.
    expect(silent).toContain("subject_definitions");
    expect(silent).toContain("attribute_transfer");
  });

  test("omits every <Video N> rule when the workflow has no video slot", () => {
    expect(guide).not.toContain("<Video");
    expect(guide).not.toContain("[video editing]");
    expect(guide).not.toContain("[video continuation]");
    expect(guide).not.toContain("THREE TASKS");
  });

  test("adds the edit, continuation and task-decision blocks when the workflow has a video slot", () => {
    const withVideo = renderR2VGuide({ images: 4, audios: 1, videos: 1 });
    expect(withVideo).toContain("1 video slot");
    expect(withVideo).toContain("reference_videos[0] is <Video 1>");
    expect(withVideo).toContain("THREE TASKS");
    expect(withVideo).toContain("EDITING AN EXISTING CLIP - [video editing]");
    expect(withVideo).toContain("source video for the target video edit");
    expect(withVideo).toContain("CONTINUING A CLIP FROM ITS ENDING - [video continuation]");
    expect(withVideo).toContain("slice_video_tail");
  });

  test("a declared task narrows the video-slot guidance to that task", () => {
    const cap = { images: 4, audios: 1, videos: 1 };
    const edit = renderR2VGuide(cap, "edit");
    // The continuation recipe ("never pass a whole clip") is the OPPOSITE of
    // the edit rule - it must not ride along on an edit-scoped guide.
    expect(edit).toContain("EDITING AN EXISTING CLIP - [video editing]");
    expect(edit).not.toContain("CONTINUING A CLIP FROM ITS ENDING");
    expect(edit).not.toContain("THREE TASKS");
    expect(edit).toContain("open the summary section with the [video editing] task tag");

    const cont = renderR2VGuide(cap, "continue");
    expect(cont).toContain("CONTINUING A CLIP FROM ITS ENDING - [video continuation]");
    expect(cont).not.toContain("EDITING AN EXISTING CLIP");

    const assemble = renderR2VGuide(cap, "assemble");
    expect(assemble).not.toContain("EDITING AN EXISTING CLIP");
    expect(assemble).not.toContain("CONTINUING A CLIP FROM ITS ENDING");
  });

  test("the edit section carries the whole-clip rule and the keep-list", () => {
    const withVideo = renderR2VGuide({ images: 4, audios: 1, videos: 1 });
    expect(withVideo).toContain("Pass the WHOLE source clip");
    expect(withVideo).toContain("Never tail-slice an edit source");
    expect(withVideo).toContain("KEEP-LIST");
    expect(withVideo).toContain("ONE EDIT PER GENERATION");
    expect(withVideo).toContain("[video editing + audio reuse]");
  });

  test("teaches that unwritten silence gets filled with babble", () => {
    // The reported defect: the character muttered wordlessly before her actual
    // line, because the long run-up before it never said she was silent.
    expect(guide).toContain("SILENCE IS SOMETHING YOU HAVE TO WRITE");
    expect(guide).toContain("does not speak during this; her lips stay closed");
    expect(guide).toContain("does not speak again");
  });

  test("bans verbs of speech outside a <d> block, including in the summary", () => {
    expect(guide).toContain("Keep VERBS OF SPEECH out of the summary");
    // The guide's own worked example used to MODEL the bad phrasing, and the
    // model copied it verbatim into real prompts. It may now appear only once,
    // as the explicit counter-example in the rule.
    expect(guide.split("speaking in the voice guided by").length - 1).toBe(1);
    expect(guide).toContain(`never "…, speaking in the voice guided by`);
    // The example's own summary must demonstrate the safe phrasing.
    expect(guide).toContain("<Audio 1> guides her voice for the single line she delivers");
  });

  test("the audio-free variant carries no speech rules to trip over", () => {
    const silent = renderR2VGuide({ images: 4, audios: 0, videos: 0 });
    expect(silent).not.toContain("SILENCE IS SOMETHING YOU HAVE TO WRITE");
    expect(silent).not.toContain("VERBS OF SPEECH");
  });

  test("stays small enough to sit in a system prompt", () => {
    // ~2.3k tokens for the common case. Rendered only when a mapped r2v
    // workflow exists, but it rides along on every turn once it does.
    //
    // The cap is a creep alarm, not a target: raise it only when the added
    // content fixes an observed defect and the redundancy has already been
    // squeezed out. Last raised 9000 → 10000 for the silence/babble rules,
    // after trimming the checklist back to the checks that actually get missed.
    expect(guide.length).toBeLessThan(10_000);
  });
});

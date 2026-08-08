import { describe, test, expect } from "bun:test";
import { dropsUnusedVoiceReference } from "../comfyui-video";

const AUDIO = ["/lib/voice.wav"];

/** A realistic prompt body, with the dialogue line optionally omitted. */
function prompt(opts: { audioLine: string; dialogue?: string }) {
  return [
    "subject_definitions:",
    "<Subject 1> is the same woman across <Picture 1> and <Picture 2>.",
    opts.audioLine,
    "detailed_description:",
    "[Shot 1] She pushes through the ferns and stops at the pond's edge.",
    opts.dialogue ?? "",
    "overall_soundscape:",
    "Gentle forest ambience, water lapping at mossy banks.",
  ].join("\n");
}

const VOICE_LINE = "<Audio 1> is the voice-timbre reference for <Subject 1> (S1) — warm, breathy, measured.";
const MUSIC_LINE = "<Audio 1> is the musical-style reference for the score — sparse piano, slow pulse.";
const DIALOGUE = "<Subject 1> (S1) whispers, <d>[English] What... what is that?</d>";

describe("dropsUnusedVoiceReference", () => {
  test("drops a voice reference when nobody speaks", () => {
    // The reported defect: a bound voice with no line to spend it on, so the
    // model fills the clip with sighs and muttering.
    expect(dropsUnusedVoiceReference(prompt({ audioLine: VOICE_LINE }), AUDIO)).toBe(true);
  });

  test("keeps a voice reference when there IS a dialogue line", () => {
    expect(
      dropsUnusedVoiceReference(prompt({ audioLine: VOICE_LINE, dialogue: DIALOGUE }), AUDIO),
    ).toBe(false);
  });

  test("keeps a MUSIC reference in a wordless clip", () => {
    // A score or ambience reference is entirely legitimate with no dialogue —
    // dropping it would break silent-but-scored shots.
    expect(dropsUnusedVoiceReference(prompt({ audioLine: MUSIC_LINE }), AUDIO)).toBe(false);
  });

  test("keeps an ambience reference in a wordless clip", () => {
    const ambience = "<Audio 1> is the ambience reference for the nighttime street — distant traffic, wet-road tyre noise.";
    expect(dropsUnusedVoiceReference(prompt({ audioLine: ambience }), AUDIO)).toBe(false);
  });

  test("fires on a speaker binding even when the word 'voice' is absent", () => {
    const bound = "<Audio 1> guides <Subject 1> (S1) — low and measured.";
    expect(dropsUnusedVoiceReference(prompt({ audioLine: bound }), AUDIO)).toBe(true);
  });

  test("fires when the voice wording precedes the label", () => {
    const reversed = "The vocal timbre for <Subject 1> comes from <Audio 1>.";
    expect(dropsUnusedVoiceReference(prompt({ audioLine: reversed }), AUDIO)).toBe(true);
  });

  test("does nothing when no audio was supplied", () => {
    expect(dropsUnusedVoiceReference(prompt({ audioLine: VOICE_LINE }), [])).toBe(false);
  });

  test("tolerates an empty or malformed prompt", () => {
    expect(dropsUnusedVoiceReference("", AUDIO)).toBe(false);
    expect(dropsUnusedVoiceReference(undefined as unknown as string, AUDIO)).toBe(false);
  });

  test("a <d> block anywhere is enough to keep the reference", () => {
    // Dialogue in a later shot still gives the voice somewhere to land.
    const late = prompt({ audioLine: VOICE_LINE }) + "\n[Shot 2] <Subject 1> (S1) says, <d>[English] There.</d>";
    expect(dropsUnusedVoiceReference(late, AUDIO)).toBe(false);
  });

  test("does not fire on the word 'voice' far away from any audio label", () => {
    // Conservative by design: an incidental mention shouldn't strip a
    // legitimately-attached music reference.
    const incidental = [
      "subject_definitions:",
      MUSIC_LINE,
      "detailed_description:",
      "[Shot 1] A choir loft sits empty; nobody gives voice to anything for the whole shot, and the camera drifts past rows of silent pews toward a window.",
    ].join("\n");
    expect(dropsUnusedVoiceReference(incidental, AUDIO)).toBe(false);
  });
});

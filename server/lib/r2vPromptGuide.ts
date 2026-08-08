/**
 * The prompt-authoring contract for MiniMax H3 Ref2VA (reference-to-video).
 *
 * WHY THIS IS A MODULE AND NOT A PARAGRAPH IN THE SYSTEM PROMPT. An r2v prompt
 * is a structured six-section document, not a sentence — a model that writes a
 * normal video prompt for one of these workflows gets a plausible-looking clip
 * that ignores half its references. But the guidance is only usable when an r2v
 * workflow actually exists, and it has to be told to TWO different agents that
 * do not share a system prompt (the orchestrator, and the generation sub-agent —
 * see subAgent.ts). So it lives here, is rendered on demand, and is skipped
 * entirely when the library has no r2v workflow.
 *
 * It is also SCALED to the workflow in front of it. The model's documented
 * ceiling is 9 images / 3 audio, but a typical export wires up four image slots
 * and one audio slot, and guidance about narrators and per-speaker voice
 * references is worse than useless when there is only one audio slot to fill.
 * renderR2VGuide takes the real capacities and omits what cannot be reached.
 */

import { db, schema } from "../db/client";
import { parseInputMap, isListField, slotCapacity } from "./workflowInputMap";

export interface ReferenceCapacity {
  images: number;
  audios: number;
  videos: number;
}

/** Slot capacities declared by a confirmed r2v map, or null if it has none. */
export function capacityFromInputMap(rawInputMap: string | null | undefined): ReferenceCapacity | null {
  const map = parseInputMap(rawInputMap ?? null);
  if (!map) return null;
  let images = 0;
  let audios = 0;
  let videos = 0;
  for (const field of map.fields) {
    if (!isListField(field) || field.requirement === "never") continue;
    if (field.role === "reference_images") images = slotCapacity(field);
    if (field.role === "reference_audios") audios = slotCapacity(field);
    if (field.role === "reference_videos") videos = slotCapacity(field);
  }
  return images > 0 ? { images, audios, videos } : null;
}

/**
 * The capacity of the library's r2v workflow, or null when there isn't one.
 * Used by the generation sub-agent, which builds its own system prompt and
 * therefore can't read the orchestrator's workflow list.
 */
export async function getR2VCapacity(): Promise<ReferenceCapacity | null> {
  try {
    const rows = await db.select().from(schema.workflows);
    let best: ReferenceCapacity | null = null;
    for (const row of rows as Array<typeof schema.workflows.$inferSelect>) {
      if (row.workflowType !== "r2v" || row.mapStatus !== "confirmed") continue;
      const capacity = capacityFromInputMap(row.inputMap);
      if (!capacity) continue;
      // Several r2v workflows can coexist; describe the roomiest, since the
      // guidance is about what CAN be done rather than what must be.
      if (!best || capacity.images > best.images) best = capacity;
    }
    return best;
  } catch {
    // The guide is an enhancement — never fail a generation over it.
    return null;
  }
}

const SECTIONS = "subject_definitions, summary, retention_analysis, detailed_description, overall_soundscape, non_diegetic_music";

export function renderR2VGuide(capacity: ReferenceCapacity): string {
  const { images, audios, videos } = capacity;
  const multiAudio = audios > 1;
  const hasAudio = audios > 0;
  const hasVideo = videos > 0;

  const lines: string[] = [];

  lines.push(
    `REFERENCE-TO-VIDEO (r2v) PROMPT FORMAT — this workflow has ${images} image slot${images === 1 ? "" : "s"}` +
    `${hasVideo ? `, ${videos} video slot${videos === 1 ? "" : "s"}` : ""}` +
    `${hasAudio ? ` and ${audios} audio slot${audios === 1 ? "" : "s"}` : " and no audio slot"}.`,
  );
  lines.push(
    `An r2v prompt is a STRUCTURED DOCUMENT, not a sentence. Put all six sections, in this order, in the \`prompt\` parameter:`,
  );
  lines.push(`  ${SECTIONS}`);
  lines.push(
    `Write them in English (dialogue and on-screen text may keep their own language). A normal video prompt sent to this workflow produces a plausible clip that ignores most of its references.`,
  );
  lines.push(
    `The model returns 4-15 seconds at 24fps carrying its own audio, so plan a shot list that fits — two or three shots, not a scene.`,
  );

  lines.push(`\nLABELS — get these right and most of the format follows:`);
  lines.push(
    hasAudio
      ? `- <Picture N>${hasVideo ? " / <Video N>" : ""} / <Audio N> are your references IN THE ORDER YOU PASS THEM. reference_images[0] is <Picture 1>;${hasVideo ? " reference_videos[0] is <Video 1>;" : ""} reference_audio[0] is <Audio 1>.`
      : `- <Picture N>${hasVideo ? " / <Video N>" : ""} are your references IN THE ORDER YOU PASS THEM. reference_images[0] is <Picture 1>${hasVideo ? "; reference_videos[0] is <Video 1>" : ""}.`,
  );
  if (hasVideo) {
    lines.push(
      `- A <Video N> carries MOTION and camera behavior, not just appearance. Define its job like any other reference — "camera and motion reference", "the previous shot's ending" — and give it a retention line.`,
    );
  }
  lines.push(
    `- <Subject N> is a unit of reusable CONTENT — a person, a costume, a prop, a location, a visual style. It is not a file.`,
  );
  lines.push(
    `- SEVERAL PICTURES OF THE SAME PERSON ARE ONE SUBJECT. "<Subject 1> is the same woman across <Picture 1> and <Picture 2>" — one subject per picture reads as separate people, and is the single most common way these prompts fail.`,
  );
  lines.push(`- One picture can define several subjects ("the woman on the left of <Picture 1>", "the man on the right").`);
  lines.push(
    `- Give a <Picture N> its own definition line ONLY when the whole frame has a job: first frame, final frame, keyframe, or composition anchor. A portrait used for identity belongs inside a <Subject N> line instead.`,
  );
  if (hasAudio) {
    lines.push(
      `- (S1), (S2) are SPEAKERS, numbered by who speaks first in the video — not by audio number${multiAudio ? " (<Audio 2> can drive (S1))" : ""}. Bind them: "<Audio 1> is the voice reference for <Subject 1> (S1)".`,
    );
  }

  lines.push(`\n1. subject_definitions — one line per subject, per standalone picture anchor${hasAudio ? ", per audio" : ""}.`);
  lines.push(`   Say which attributes come from which picture, and what is NOT transferred:`);
  lines.push(`     <Subject 1> is the same woman across <Picture 1> and <Picture 2>. Her face, green eyes and auburn hair come from <Picture 1>; her dark-green coat and body proportions from <Picture 2>.`);
  lines.push(`     <Subject 3> is the visual treatment from <Picture 4> — muted blue-green palette, film grain, shallow depth of field. Its people, clothing, environment and composition are NOT transferred.`);
  if (hasAudio) {
    lines.push(`     <Audio 1> is the voice-timbre and delivery reference for <Subject 1> (S1) — low, warm, measured. Copy neither its words NOR any non-verbal vocal sound in it (breaths, sighs, hums, laughs, throat noises).`);
  }
  lines.push(`   When two references disagree (hairstyle, age, lighting), state which one wins. The model will not choose for you.`);

  lines.push(`\n2. summary — one paragraph opening with a task tag, using only labels already defined:`);
  lines.push(`     [reference generation]                        images only`);
  if (hasAudio) {
    lines.push(`     [reference generation + audio reference]      audio guides characteristics only`);
    lines.push(`     [reference generation + audio reuse]          the audio signal itself is kept`);
  }
  lines.push(`     [keyframe completion + reference generation]  a picture is a concrete frame`);
  if (hasAudio) {
    // Observed failure: a summary that said "…, speaking in the voice guided by
    // <Audio 1>" produced an extra, wordless utterance before the real line.
    // The summary is a synopsis, but the model still renders what it reads as a
    // speech event, and there is no <d> here to tell it WHAT to say.
    lines.push(`   Keep VERBS OF SPEECH out of the summary — no "speaking", "says", "whispers". Speech described without a <d> block is an utterance with no words, and comes out as babble. Write "<Audio 1> guides her voice", never "…, speaking in the voice guided by <Audio 1>".`);
  }

  lines.push(`\n3. retention_analysis — one line per label saying how strictly to follow it.`);
  lines.push(`   Visual markers: fully_preserved | partially_preserved | attribute_transfer | weak_reference`);
  if (hasAudio) lines.push(`   Audio markers:  fully_copy | partially_copy | reference | weak_reference`);
  lines.push(`     <Subject 1> (appears in [Shot 1], [Shot 2]): fully_preserved - face, hair, coat and pendant stay consistent.`);
  lines.push(`     <Subject 3> (applies throughout): attribute_transfer - palette, grain and depth of field only.`);
  if (hasAudio) lines.push(`     <Audio 1>: reference - timbre and cadence, not the source words or signal.`);
  lines.push(`   A character doing something new is still fully_preserved — the marker describes the reference's role, not the action.${hasAudio ? " No (S1) labels in this section." : ""}`);

  lines.push(`\n4. detailed_description — the target video in PLAYBACK order. Open with one or two style sentences, then shots. MiniMax suggests 350-500 words for a full scene; write what the clip actually needs rather than padding to a count.`);
  lines.push(`   [Shot 1] has no timestamp; later shots start "At 00:04.000,". Timestamps must rise and fit the clip length.`);
  lines.push(`   Restate a subject's key features at its FIRST appearance, then just reuse the label.`);
  lines.push(`   Cite a reference where its influence starts, not in every sentence.`);
  lines.push(`   Camera as prose — motion, amplitude, speed, purpose — never a keyword list ("push in, pan, cinematic").`);
  if (hasAudio) {
    lines.push(`   Dialogue: only the exact words go inside <d>. Voice, delivery and action stay outside:`);
    lines.push(`     <Subject 1> (S1), using the low, warm voice referenced from <Audio 1>, says with restrained concentration, <d>[English] The signal is stronger than it was yesterday.</d>`);
    lines.push(`   Describe speaking physically: "her lips and jaw articulate with the syllables… her lips close naturally".`);
    lines.push(`   Reuse <Subject N> (Sx) at EVERY vocal event, including later shots and off-screen lines.`);

    // The babble failure. The model owns a continuous audio track for the whole
    // clip; wherever it has a bound voice reference, a visible mouth, and no
    // instruction, it fills the silence with vocalisation. Long unscripted
    // run-ups before the first line are where this reliably shows up.
    lines.push(`\nSILENCE IS SOMETHING YOU HAVE TO WRITE — the most common defect in these clips:`);
    lines.push(`  The model scores the WHOLE clip. Any stretch where a character with a voice reference is on screen and you haven't said they are silent gets filled with invented muttering — which lands BEFORE your real line.`);
    lines.push(`  - Before the first line: "She does not speak during this; her lips stay closed." Do this for any run-up longer than a beat.`);
    lines.push(`  - After it: "…her lips close and she does not speak again."`);
    lines.push(`  - Anyone listening: "<Subject 2> keeps his mouth closed and reacts only with his eyes."`);
    lines.push(`  - Every utterance needs a <d>. A sentence that implies speech without one is a request for wordless vocalisation — delete it or give it words.`);
    lines.push(`  - Keep the run-up short: put the line in the first half of the clip and let the reaction follow it.`);
    // The strongest lever, and the one the prompt rules above cannot reach: a
    // voice reference is standing permission to make vocal noise. Strip the
    // permission and the babble has nowhere to come from.
    lines.push(`  - STRONGEST FIX — if nobody speaks a <d> line in this clip, DO NOT PASS reference_audio at all. A voice reference is standing permission to make vocal noise; with no words to attach it to, the model spends it on sighs, breaths and muttering. A silent shot wants no audio reference. (The app drops it for you if you forget, and says so.)`);
  }

  if (multiAudio) {
    // Only reachable on a workflow with more than one audio slot; on a
    // single-slot export this whole idea is noise.
    lines.push(`\nWITH ${audios} AUDIO SLOTS you can separate layers — typically one voice per speaking character, or a voice plus a music/ambience reference. Keep the roles apart:`);
    lines.push(`  - Give each speaking character its own <Audio N> → <Subject N> (Sx) binding, and remember (Sx) follows speaking order, not audio order.`);
    lines.push(`  - A narrator needs no visible subject: "<Audio 2> is the voice reference for the off-screen narrator (S2)". Say that visible characters keep their lips closed while it plays.`);
    lines.push(`  - A music or ambience reference must not be described as driving anyone's voice. Its relationship belongs in non_diegetic_music (score) or overall_soundscape (ambience, effects).`);
    lines.push(`  - Each clip is 2-15s and their total must stay under 15s.`);
  }

  if (hasVideo) {
    lines.push(`\nMOTION CONTINUITY WITH A <Video N> REFERENCE — how to continue seamlessly from a previous shot:`);
    lines.push(`  - Slice the previous shot's ending with slice_video_tail (last ~10 frames) and pass the result in reference_videos. Do not pass a whole clip — the tail is the motion you want carried, the rest is contamination.`);
    lines.push(`  - Define it in subject_definitions: "<Video 1> is the final moments of the preceding shot — the camera trajectory and subject motion to continue from. Its framing and motion are the anchor; it is not a style reference."`);
    lines.push(`  - Retention line: "<Video 1>: partially_preserved - camera trajectory and subject motion continue from its last frame; appearance comes from the picture references."`);
    lines.push(`  - Open detailed_description's [Shot 1] mid-action: describe the subjects exactly as <Video 1> leaves them and let the first camera move complete the one it ends on. Never restage or cut — the new clip's first frame should feel like <Video 1>'s next frame.`);
    lines.push(`  - Keep using <Picture N> references for identity and setting as usual; the video reference carries motion, not identity.`);
  }

  lines.push(`\n5. overall_soundscape — ambience, room tone, weather, machinery, physical action sounds. No dialogue text here.`);
  lines.push(`6. non_diegetic_music — score the audience hears but the characters don't: instrumentation, tempo, volume, how it ends. "N/A" if there is none.`);

  lines.push(`\nWORKED EXAMPLE (${Math.min(4, images)} images${hasAudio ? " + 1 audio" : ""}, abbreviated):`);
  lines.push(`  subject_definitions:`);
  lines.push(`  <Subject 1> is the same woman across <Picture 1> and <Picture 2>. Her facial identity, freckles and auburn hair come from <Picture 1>; her dark-green coat, cream blouse and body proportions from <Picture 2>.`);
  lines.push(`  <Subject 2> is the workshop in <Picture 3>, preserving its exposed brick walls, long wooden workbench, copper lamps and rain-streaked window.`);
  if (images >= 4) {
    lines.push(`  <Subject 3> is the visual treatment from <Picture 4> — muted blue-green palette, warm skin highlights, fine grain, shallow depth of field. Its people and composition are not transferred.`);
  }
  if (hasAudio) {
    lines.push(`  <Audio 1> is the voice-timbre reference for <Subject 1> (S1) — low, warm, slightly breathy, measured. Copy neither its words nor any non-verbal vocal sound in it (breaths, sighs, hums).`);
  }
  lines.push(`  summary:`);
  // No verb of speech here — see the summary rule above.
  lines.push(`  [reference generation${hasAudio ? " + audio reference" : ""}] <Subject 1> activates a device in <Subject 2>${images >= 4 ? " under the photographic treatment of <Subject 3>" : ""}${hasAudio ? "; <Audio 1> guides her voice for the single line she delivers" : ""}.`);
  lines.push(`  retention_analysis:`);
  lines.push(`  <Subject 1> (appears in [Shot 1], [Shot 2]): fully_preserved - identity, hair, coat and pendant stay consistent.`);
  lines.push(`  <Subject 2> (appears in [Shot 1], [Shot 2]): fully_preserved - brick walls, workbench, lamps and window stay consistent.`);
  if (images >= 4) lines.push(`  <Subject 3> (applies throughout): attribute_transfer - palette, grain and depth of field only.`);
  if (hasAudio) lines.push(`  <Audio 1>: reference - timbre and cadence, not the source words or signal.`);
  lines.push(`  detailed_description:`);
  lines.push(`  Realistic cinematic photography${images >= 4 ? " with the muted palette and fine grain of <Subject 3>" : ""}, lit by the copper lamps and cool window daylight.`);
  lines.push(`  [Shot 1] A medium-wide shot establishes <Subject 2>. <Subject 1>, preserving her auburn hair, freckles and dark-green coat, sets a small silver device on the workbench and presses its emblem.${hasAudio ? " She does not speak during this; her lips stay closed." : ""} A red indicator pulses once. The camera pushes in slowly with small amplitude.`);
  if (hasAudio) {
    lines.push(`  <Subject 1> (S1), using the low, warm voice referenced from <Audio 1>, says with restrained concentration, <d>[English] The signal is stronger than it was yesterday.</d> Her lips and jaw articulate with the syllables; as the line ends her lips close and she does not speak again.`);
  }
  lines.push(`  [Shot 2] At 00:04.000, a close-up holds on her face as red light moves across it and she withdraws her hand.`);
  lines.push(`  overall_soundscape:`);
  lines.push(`  Rain taps the window over low room tone. The device's clicks and her hand contact with the bench are synchronized to the visible actions.`);
  lines.push(`  non_diegetic_music:`);
  lines.push(`  A sparse piano figure enters quietly beneath the dialogue and ends unresolved on the final pulse.`);

  // Deliberately not a restatement of every rule above — only the checks that
  // are actually got wrong, so it stays worth reading.
  lines.push(`\nBEFORE YOU SEND — check:`);
  lines.push(`  - Six sections, in order; every reference has a definition AND a retention line; the summary introduces no new label.`);
  lines.push(`  - Pictures of one person merged into one subject; a style reference excludes people, clothing, environment and composition; conflicts have a stated winner.`);
  if (hasAudio) {
    lines.push(`  - No verb of speech anywhere without a <d> — summary included. Every stretch before, between and after the lines says who is silent.`);
    lines.push(`  - Voice references exclude the source's words AND its non-verbal vocal sounds; copied audio uses fully_copy / partially_copy, never "reference".`);
    lines.push(`  - non_diegetic_music is exactly "N/A" when there is no score — not a variant or a typo.`);
  }
  lines.push(`  - The action, dialogue and camera moves fit the clip length, and the last shot has a clear visual and audible ending.`);

  return lines.join("\n");
}

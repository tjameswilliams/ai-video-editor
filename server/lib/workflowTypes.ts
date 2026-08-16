/**
 * Workflow type taxonomy.
 *
 * The distinction that motivates this module is AUDIO PROVENANCE, and there are
 * now three different answers:
 *
 *   ia2v  - audio is an INPUT. The user supplies a track and the model animates
 *           to it (lip-sync, talking head, music-video segments).
 *   i2v   - no audio at all. Silent video; if the clip needs sound, it's
 *           generated separately with generate_tts / generate_audio and placed
 *           on its own timeline track.
 *   i2va  - audio is an OUTPUT. Newer all-in-one models (MiniMax H3) emit a
 *           synchronized audio track as part of the generation. There is no
 *           audio input to supply and no separate track to build: what the clip
 *           sounds like is described IN THE PROMPT, alongside what it looks like.
 *
 * Conflating the last two is the failure this exists to prevent - an agent that
 * treats i2va like i2v will dutifully generate a separate TTS track and lay it
 * over a clip that already has its own dialogue.
 *
 *   r2v   - reference-to-video (MiniMax H3 Ref2VA). Like i2va in that it emits
 *           its own audio, but the input is a SET of references rather than a
 *           single start frame: several images, and optionally an audio clip to
 *           carry a voice. The model addresses them positionally from the
 *           prompt (`<Picture 1>`, `<Audio 1>`), which makes reference ORDER
 *           part of the request rather than an implementation detail - and
 *           makes an unfilled reference slot actively harmful, since it feeds
 *           the model an image the prompt never mentions.
 */

export type WorkflowType =
  | "t2v" | "i2v" | "fflf" | "ia2v"
  | "t2va" | "i2va" | "r2v"
  | "t2i" | "i2i"
  | "t2m" | "tts";

export const WORKFLOW_TYPES: WorkflowType[] = [
  "t2v", "i2v", "fflf", "ia2v", "t2va", "i2va", "r2v", "t2i", "i2i", "t2m", "tts",
];

export function isWorkflowType(value: string): value is WorkflowType {
  return (WORKFLOW_TYPES as string[]).includes(value);
}

/** Types whose model emits a synchronized audio track as part of the video. */
export const EMBEDDED_AUDIO_TYPES = new Set<WorkflowType>(["t2va", "i2va", "r2v"]);

export function producesEmbeddedAudio(type: string): boolean {
  return EMBEDDED_AUDIO_TYPES.has(type as WorkflowType);
}

/** Types that cannot run without a source image. */
export const IMAGE_REQUIRED_TYPES = new Set<WorkflowType>(["i2v", "i2va", "ia2v", "fflf", "i2i"]);

export function requiresSourceImage(type: string): boolean {
  return IMAGE_REQUIRED_TYPES.has(type as WorkflowType);
}

/** Types that produce a video file (as opposed to a still or a bare audio file). */
export const VIDEO_OUTPUT_TYPES = new Set<WorkflowType>(["t2v", "i2v", "fflf", "ia2v", "t2va", "i2va", "r2v"]);

export function producesVideo(type: string): boolean {
  return VIDEO_OUTPUT_TYPES.has(type as WorkflowType);
}

/**
 * Types whose input is a SET of references rather than named single slots.
 *
 * Deliberately not in IMAGE_REQUIRED_TYPES: r2v does need at least one image,
 * but it arrives as `reference_images`, not `start_frame`, so the generic
 * "requires a source image" guard would reject every correct call.
 */
export const REFERENCE_SET_TYPES = new Set<WorkflowType>(["r2v"]);

export function usesReferenceSet(type: string): boolean {
  return REFERENCE_SET_TYPES.has(type as WorkflowType);
}

export const WORKFLOW_TYPE_LABELS: Record<WorkflowType, string> = {
  t2v: "Text to Video (t2v)",
  i2v: "Image to Video (i2v)",
  fflf: "First Frame + Last Frame to Video (fflf)",
  ia2v: "Image+Audio to Video (ia2v)",
  t2va: "Text to Video+Audio (t2va)",
  i2va: "Image to Video+Audio (i2va)",
  r2v: "References to Video+Audio (r2v)",
  t2i: "Text to Image (t2i)",
  i2i: "Image to Image (i2i)",
  t2m: "Text to Music (t2m)",
  tts: "Text to Speech (tts)",
};

/**
 * The behavioral rule the generation agent must follow for a given type, when
 * there is one worth stating. Rendered into the workflow list in the system
 * prompt so it travels with the specific workflow rather than living as a
 * general instruction the model has to remember to apply.
 */
export const WORKFLOW_TYPE_AGENT_NOTE: Partial<Record<WorkflowType, string>> = {
  t2va:
    "PRODUCES ITS OWN AUDIO. Describe the sound in the prompt - dialogue (with the exact words to be spoken), sound effects, ambience, music. " +
    "Do NOT call generate_tts or generate_audio for this clip and do NOT add a separate audio track: the returned video already carries a synchronized audio track, and layering another one double-tracks it.",
  i2va:
    "PRODUCES ITS OWN AUDIO. Takes a source image and describes the sound in the prompt - dialogue (with the exact words to be spoken), sound effects, ambience, music. " +
    "Do NOT call generate_tts or generate_audio for this clip and do NOT add a separate audio track: the returned video already carries a synchronized audio track, and layering another one double-tracks it.",
  ia2v:
    "CONSUMES audio you supply. Provide source_audio / source_audio_clip_id; the model animates to that track (lip-sync, talking head). The prompt describes the VISUALS only.",
  r2v:
    "REFERENCE-TO-VIDEO, and PRODUCES ITS OWN AUDIO. Pass reference_images: an ordered array of image paths the model conditions on - pick them from the project's own assets (list_assets / search_assets_semantic) whenever a character, prop, location or style has already been established, so the shot matches what is already on the timeline. " +
    "The model addresses references POSITIONALLY from the prompt: the 1st is <Picture 1>, the 2nd <Picture 2>, and reference_audio is <Audio 1>. Give each one a job in the prompt (\"c4r1's face from <Picture 1>\", \"the corridor lighting from <Picture 2>\", \"speak in the voice from <Audio 1>\") - the model guesses badly when references are unassigned. " +
    "Pass ONLY what this shot needs; slots you leave unfilled are stripped out of the workflow, so an irrelevant extra reference is the one thing that will contaminate the result. reference_audio is optional and cannot be used without at least one visual reference. " +
    "If this workflow's INPUTS declare a video-reference field, reference_videos (<Video 1>…) also EDITS and EXTENDS existing video: task:\"edit\" with the WHOLE source clip (source_video_clip_id) modifies a clip while keeping its performance ([video editing]); task:\"continue\" with a slice_video_tail tail slice continues a shot's camera and action seamlessly ([video continuation]); with no task, a short clip is a plain motion/camera reference. " +
    "Describe the sound in the prompt as well as the visuals, and do NOT call generate_tts / generate_audio or add a separate audio track for this clip.",
};

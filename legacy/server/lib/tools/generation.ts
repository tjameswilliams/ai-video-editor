import type { ToolHandler } from "../types";
import { pluginRegistry } from "../plugins/registry";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { getFilePath, getMediaInfo, runFFmpeg, extractTailFrames, trimVideo } from "../video";
import { extractFrameAtTime } from "../sceneDetection";
import { resolve } from "path";
import { getUploadsDir } from "../config";
import { existsSync, mkdirSync, statSync } from "fs";
import { newId } from "../nanoid";
import { embedAsset } from "../assetEmbeddings";

function getFrameCacheDir(): string {
  const dir = resolve(getUploadsDir(), ".framecache");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Extract a [start, end) audio segment to a temp WAV. Used when an LLM passes
 * `source_audio_clip_id` for a *trimmed* clip - without this, generate_video
 * would hand ComfyUI's IA2V loader the original full audio file, which always
 * reads `audio_duration` seconds from the *start* of that file. Result: every
 * segment of a music video gets animated to the opening of the song.
 */
async function extractAudioSegment(srcPath: string, start: number, end: number): Promise<string> {
  const segPath = resolve(getFrameCacheDir(), `audioseg_${newId()}.wav`);
  // -ss BEFORE -i is fast but rounds to the nearest keyframe; for audio we
  // want sample-accurate cuts, so re-encode to PCM. Audio segments are short
  // and ComfyUI consumes this immediately, so the cost is negligible.
  const result = await runFFmpeg([
    "-i", srcPath,
    "-ss", start.toFixed(6),
    "-t", Math.max(0, end - start).toFixed(6),
    "-vn",
    "-c:a", "pcm_s16le",
    segPath,
  ]);
  if (!result.success) throw new Error(`Failed to extract audio segment: ${result.error}`);
  return segPath;
}

/** Insert an asset record and fire-and-forget the embedding. Returns the asset ID. */
export async function trackAsset(
  projectId: string,
  opts: {
    type: string;
    filePath: string;
    generationTool: string;
    prompt?: string;
    negativePrompt?: string;
    seed?: number;
    workflowId?: string;
    generationParams?: Record<string, unknown>;
    sourceClipId?: string;
    sourceAssetIds?: string[];
    width?: number;
    height?: number;
    duration?: number;
    executedWorkflow?: Record<string, unknown>;
  },
): Promise<string> {
  const assetId = newId();
  const now = new Date().toISOString();

  // Try to get file size
  let fileSize: number | undefined;
  try {
    const fullPath = opts.filePath.startsWith("/") ? opts.filePath : getFilePath(opts.filePath);
    if (existsSync(fullPath)) fileSize = statSync(fullPath).size;
  } catch { /* ignore */ }

  // Look up workflow name if we have a workflowId
  let workflowName: string | undefined;
  if (opts.workflowId) {
    const [wf] = await db.select({ name: schema.workflows.name }).from(schema.workflows)
      .where(eq(schema.workflows.id, opts.workflowId));
    if (wf) workflowName = wf.name;
  }

  await db.insert(schema.assets).values({
    id: assetId,
    projectId,
    type: opts.type,
    filePath: opts.filePath,
    fileName: opts.filePath,
    prompt: opts.prompt,
    negativePrompt: opts.negativePrompt,
    seed: opts.seed,
    workflowId: opts.workflowId,
    workflowName,
    generationTool: opts.generationTool,
    generationParams: opts.generationParams ? JSON.stringify(opts.generationParams) : undefined,
    executedWorkflowJson: opts.executedWorkflow ? JSON.stringify(opts.executedWorkflow) : undefined,
    sourceClipId: opts.sourceClipId,
    sourceAssetIds: opts.sourceAssetIds?.length ? JSON.stringify(opts.sourceAssetIds) : undefined,
    width: opts.width,
    height: opts.height,
    duration: opts.duration,
    fileSize,
    createdAt: now,
    updatedAt: now,
  });

  // Fire-and-forget embedding
  if (opts.prompt) {
    embedAsset(assetId, opts.prompt).catch(() => {});
  }

  return assetId;
}

/**
 * Patterns that mean "this generation failed because the workflow's inputs are
 * wrong, not because the request was". These are the errors a mapping session
 * can actually fix, so only these get the re-map affordance - offering it on a
 * CUDA OOM or a dead server would just be noise.
 */
const MAPPING_FAILURE_PATTERNS = [
  /requires? .*which (?:was|were) not provided/i,   // MissingRequiredInputError
  /input map no longer matches/i,                    // stale map vs. edited JSON
  /no prompt node resolved/i,                        // unmapped, prompt un-injectable
  /requires a source (?:image|audio)/i,              // type-level input guards
  /requires an end frame/i,
];

/**
 * Wrap a failed generation with the context the UI needs to offer a re-map.
 * Returns the result unchanged when the failure isn't mapping-related.
 */
function withMappingHint(
  error: string | undefined,
  metadata: Record<string, unknown> | undefined,
): { success: false; result: unknown } {
  const message = error ?? "Generation failed";
  const workflowId = metadata?.workflowId as string | undefined;
  const workflowName = metadata?.workflowName as string | undefined;

  if (!workflowId || !MAPPING_FAILURE_PATTERNS.some((re) => re.test(message))) {
    return { success: false, result: message };
  }
  return {
    success: false,
    result: {
      error: message,
      // Read by ChatPane to render the "Map inputs" button, and by the agent as
      // a hint that retrying the same call verbatim will not help.
      needsMapping: { workflowId, workflowName },
      hint: `This is an input-mapping problem with workflow "${workflowName ?? workflowId}", not a problem with your request. ` +
        `Either supply the named input the error mentions, or tell the user to re-map the workflow in Settings → ComfyUI. Do not retry the identical call.`,
    },
  };
}

/**
 * Resolve one media path the way every generation tool expects: a bare filename
 * (what generate_image returns), an /api/uploads/ chat-attachment URL, or an
 * absolute path already on disk.
 */
function resolveMediaPath(raw: string): string {
  if (raw.startsWith("/api/uploads/")) return getFilePath(raw.replace("/api/uploads/", ""));
  if (!raw.startsWith("/")) return getFilePath(raw);
  return raw;
}

/**
 * Normalize a reference-list argument. Models pass a bare string as readily as
 * an array when a shot needs one reference, and some tool-call serializers hand
 * back a JSON-encoded array - accepting all three here means a mis-shaped
 * argument costs a coercion instead of a silently reference-free render.
 */
function resolveMediaList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else {
    const str = String(raw).trim();
    if (!str) return [];
    if (str.startsWith("[")) {
      try {
        const parsed = JSON.parse(str);
        items = Array.isArray(parsed) ? parsed : [str];
      } catch {
        items = [str];
      }
    } else {
      items = [str];
    }
  }
  return items.map((v) => String(v).trim()).filter(Boolean).map(resolveMediaPath);
}

export const generationTools: Record<string, ToolHandler> = {
  generate_video: async (args, projectId) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    // Reference sets for r2v. Order is preserved end to end - it is what the
    // prompt's <Picture 1> / <Audio 1> / <Video 1> tags refer to.
    const referenceImages = resolveMediaList(args.reference_images);
    const referenceAudio = resolveMediaList(args.reference_audio);
    const referenceVideos = resolveMediaList(args.reference_videos);

    // R2V task intent. "edit" takes the whole source clip as <Video 1>, and
    // source_video_clip_id resolves a timeline clip into that slot (trim-aware,
    // like the audio path below) so the agent isn't left hunting for the
    // underlying file or re-cutting the segment itself.
    let task = args.task === "assemble" || args.task === "edit" || args.task === "continue"
      ? (args.task as "assemble" | "edit" | "continue")
      : undefined;
    if (args.source_video_clip_id) {
      const [srcClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_video_clip_id as string));
      if (!srcClip) return { success: false, result: `Clip ${args.source_video_clip_id} not found` };
      const srcPath = getFilePath(srcClip.filePath);
      if (!existsSync(srcPath)) {
        return { success: false, result: `Clip ${args.source_video_clip_id}'s video file is missing on disk (${srcPath}).` };
      }
      const info = await getMediaInfo(srcPath);
      const trimStart = srcClip.trimStart ?? 0;
      const trimEnd = srcClip.trimEnd ?? info.duration;
      const segDur = Math.max(0, trimEnd - trimStart);
      // The model's ceiling is ~15s. An over-long edit source fails only after
      // the whole upload+render round-trip - refuse up front with the fix.
      if (segDur > 16) {
        return {
          success: false,
          result:
            `Clip ${args.source_video_clip_id} is ${segDur.toFixed(1)}s - too long for an r2v edit source (the model handles up to ~15s). ` +
            `split_clip it and edit the segments separately, or trim it first.`,
        };
      }
      const isTrimmed = trimStart > 0.01 || (info.duration - trimEnd) > 0.01;
      let editSource = srcPath;
      if (isTrimmed && segDur > 0) {
        const segName = `editsrc_${newId()}.mp4`;
        const segPath = resolve(getUploadsDir(), segName);
        const cut = await trimVideo(srcPath, segPath, trimStart, trimEnd);
        if (!cut.success) return { success: false, result: `Failed to extract the clip's trimmed segment: ${cut.error}` };
        editSource = segPath;
      }
      // The edit source is <Video 1>; any other video reference follows it.
      if (!referenceVideos.includes(editSource)) referenceVideos.unshift(editSource);
      if (!task) task = "edit";
    }

    // Resolve start_frame path - handle upload URLs, relative paths, and absolute paths
    let startFrame = args.start_frame as string | undefined;
    if (startFrame) {
      // Strip /api/uploads/ prefix if it's a chat attachment URL
      if (startFrame.startsWith("/api/uploads/")) startFrame = getFilePath(startFrame.replace("/api/uploads/", ""));
      else if (!startFrame.startsWith("/")) startFrame = getFilePath(startFrame);
    }

    // end_frame gets the identical treatment. It previously reached the plugin
    // raw, so a bare filename (exactly what generate_image returns) resolved
    // against the process CWD and blew up on read - which only ever surfaced if
    // the model guessed the parameter existed at all, since it wasn't declared.
    let endFrameArg = args.end_frame as string | undefined;
    if (endFrameArg) {
      if (endFrameArg.startsWith("/api/uploads/")) endFrameArg = getFilePath(endFrameArg.replace("/api/uploads/", ""));
      else if (!endFrameArg.startsWith("/")) endFrameArg = getFilePath(endFrameArg);
    }

    // If source_clip_id provided, extract last frame for I2V - respecting the
    // clip's trim window. A split video clip's "last frame" is at trimEnd, NOT
    // at the source file's end; using info.duration here would give every split
    // segment of the same source the same final frame.
    if (args.source_clip_id && !startFrame) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_clip_id as string));
      if (clip) {
        const filePath = getFilePath(clip.filePath);
        const info = await getMediaInfo(filePath);
        const clipEnd = clip.trimEnd ?? info.duration;
        const frameTime = Math.max(0, Math.min(info.duration, clipEnd) - 0.1);
        const frameName = `lastframe_${newId()}.jpg`;
        const framePath = resolve(getFrameCacheDir(), frameName);
        const extractResult = await extractFrameAtTime(filePath, frameTime, framePath);
        if (extractResult.success) {
          startFrame = framePath;
        }
      }
    }

    // Resolve source_audio path
    let sourceAudio = args.source_audio as string | undefined;
    if (sourceAudio) {
      if (sourceAudio.startsWith("/api/uploads/")) sourceAudio = getFilePath(sourceAudio.replace("/api/uploads/", ""));
      else if (!sourceAudio.startsWith("/")) sourceAudio = getFilePath(sourceAudio);
    }

    // If source_audio_clip_id provided, resolve to the audio file - extracting
    // the trimmed segment when the clip is a slice of a longer source. Without
    // this, every IA2V call against split segments of the same song would
    // animate to the opening of the file (ComfyUI's audio loader reads
    // `audio_duration` seconds from offset 0, ignoring our trim metadata).
    let resolvedSegmentDuration: number | undefined;
    if (args.source_audio_clip_id && !sourceAudio) {
      const [audioClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_audio_clip_id as string));
      if (audioClip) {
        const srcPath = getFilePath(audioClip.filePath);
        const fileInfo = await getMediaInfo(srcPath);
        const trimStart = audioClip.trimStart ?? 0;
        const trimEnd = audioClip.trimEnd ?? fileInfo.duration;
        const segmentDur = Math.max(0, trimEnd - trimStart);
        const isTrimmed = trimStart > 0.01 || (fileInfo.duration - trimEnd) > 0.01;
        if (isTrimmed && segmentDur > 0) {
          sourceAudio = await extractAudioSegment(srcPath, trimStart, trimEnd);
        } else {
          sourceAudio = srcPath;
        }
        resolvedSegmentDuration = segmentDur;
      }
    }

    // For IA2V (image+audio→video), ComfyUI does NOT auto-derive video length from audio.
    // The caller MUST specify `audio_duration` (seconds) - the workflow's audio loader uses
    // this to clip the audio, and downstream nodes derive the frame count from it.
    // When source_audio_clip_id resolved to a trimmed segment, default to that segment's length.
    let audioDuration = args.audio_duration as number | undefined;
    if (sourceAudio && (audioDuration === undefined || audioDuration === null)) {
      if (resolvedSegmentDuration && resolvedSegmentDuration > 0) {
        audioDuration = resolvedSegmentDuration;
      } else {
        let suggestion = "";
        try {
          const info = await getMediaInfo(sourceAudio);
          suggestion = ` The provided audio is ${info.duration.toFixed(2)}s long; pass audio_duration=${info.duration.toFixed(2)} (or a shorter value to trim).`;
        } catch { /* ignore probe failure */ }
        return {
          success: false,
          result: `generate_video (IA2V) requires the 'audio_duration' parameter (in seconds) - ComfyUI will not automatically match the video length to the source audio, so you must specify the audio duration explicitly and the workflow will derive the frame count from it.${suggestion}`,
        };
      }
    }

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      negativePrompt: args.negative_prompt as string | undefined,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      frames: args.frames as number | undefined,
      durationSeconds: args.duration_seconds as number | undefined,
      withAudio: args.with_audio as boolean | undefined,
      fps: args.fps as number | undefined,
      startFrame,
      endFrame: endFrameArg,
      sourceAudio,
      audioDuration,
      referenceImages,
      referenceAudio,
      referenceVideos,
      task,
      downscaleSource: args.downscale_source as boolean | undefined,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
      workflowInputs: args.workflow_inputs as Record<string, unknown> | undefined,
    });

    if (result.success) {
      const assetId = await trackAsset(projectId, {
        type: "video",
        filePath: result.filePath!,
        generationTool: "generate_video",
        prompt: args.prompt as string,
        negativePrompt: args.negative_prompt as string | undefined,
        seed: args.seed as number | undefined,
        workflowId: args.workflow_id as string | undefined,
        sourceClipId: args.source_clip_id as string | undefined,
        generationParams: {
          width: args.width, height: args.height, frames: args.frames, fps: args.fps,
          audio_duration: audioDuration,
          workflow_type: result.metadata?.workflowType,
          embedded_audio: result.metadata?.embeddedAudio || undefined,
          // Stored so a regenerate reproduces the same reference set - without
          // it, re-running an r2v asset would fall back to a bare t2v prompt.
          ...(referenceImages.length ? { reference_images: referenceImages } : {}),
          ...(referenceAudio.length ? { reference_audio: referenceAudio } : {}),
          ...(referenceVideos.length ? { reference_videos: referenceVideos } : {}),
          ...(task ? { task } : {}),
          ...(args.source_video_clip_id ? { source_video_clip_id: args.source_video_clip_id } : {}),
          // Stored so a regenerate repeats the user's downscale decision
          // instead of re-asking the resolution question.
          ...(args.downscale_source !== undefined ? { downscale_source: args.downscale_source } : {}),
        },
        executedWorkflow: result.metadata?.executedWorkflow as Record<string, unknown> | undefined,
      });

      // Say it at the moment it matters. The agent decides whether to build an
      // audio track right after this call returns, and a *va clip already has
      // one - reporting it here is far more reliable than hoping the system
      // prompt's workflow list was still salient.
      const embeddedAudio = !!result.metadata?.embeddedAudio;
      const requestedAudio = !!args.with_audio;
      return {
        success: true,
        result: {
          filePath: result.filePath,
          assetId,
          ...(embeddedAudio
            ? {
                embeddedAudio: true,
                note: "This clip ALREADY CONTAINS a synchronized audio track produced by the video model. Do not generate speech or music for it and do not add a separate audio track - place the video clip alone.",
              }
            : requestedAudio
              ? {
                  embeddedAudio: false,
                  note: "with_audio was requested but no t2va/i2va workflow is configured, so this clip is SILENT. Tell the user, or score it separately with generate_tts / generate_audio.",
                }
              : {}),
          // Its own field so it survives alongside the audio note above rather
          // than competing with it for the single `note` slot.
          ...(result.metadata?.droppedVoiceReference
            ? { droppedVoiceReference: result.metadata.droppedVoiceReference }
            : {}),
          ...(result.metadata?.taskTagMismatch
            ? { taskTagMismatch: result.metadata.taskTagMismatch }
            : {}),
          ...(result.metadata?.downscaledSources
            ? { downscaledSources: result.metadata.downscaledSources }
            : {}),
        },
      };
    }
    return withMappingHint(result.error, result.metadata as Record<string, unknown> | undefined);
  },

  generate_image: async (args, projectId) => {
    const pluginId = args.plugin as string | undefined;
    const plugin = pluginRegistry.getImageGenerator(pluginId);
    if (!plugin) return { success: false, result: `No image generation plugin configured${pluginId ? ` (requested: ${pluginId})` : ""}` };

    let inputImage = args.input_image as string | undefined;
    if (inputImage) {
      if (inputImage.startsWith("/api/uploads/")) inputImage = getFilePath(inputImage.replace("/api/uploads/", ""));
      else if (!inputImage.startsWith("/")) inputImage = getFilePath(inputImage);
    }

    const result = await plugin.generateImage({
      prompt: args.prompt as string,
      negativePrompt: args.negative_prompt as string | undefined,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      seed: args.seed as number | undefined,
      inputImage,
      workflowId: args.workflow_id as string | undefined,
      workflowInputs: args.workflow_inputs as Record<string, unknown> | undefined,
    });

    if (result.success) {
      const assetId = await trackAsset(projectId, {
        type: "image",
        filePath: result.filePath!,
        generationTool: "generate_image",
        prompt: args.prompt as string,
        negativePrompt: args.negative_prompt as string | undefined,
        seed: args.seed as number | undefined,
        workflowId: args.workflow_id as string | undefined,
        generationParams: { width: args.width, height: args.height, plugin: pluginId },
        width: args.width as number | undefined,
        height: args.height as number | undefined,
        executedWorkflow: result.metadata?.executedWorkflow as Record<string, unknown> | undefined,
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return withMappingHint(result.error, result.metadata as Record<string, unknown> | undefined);
  },

  generate_tts: async (args, projectId) => {
    const plugin = pluginRegistry.getTTSGenerator();
    if (!plugin) return { success: false, result: "No TTS generation plugin configured" };

    let voiceFile = args.voice_file as string | undefined;
    if (voiceFile) {
      if (voiceFile.startsWith("/api/uploads/")) voiceFile = getFilePath(voiceFile.replace("/api/uploads/", ""));
      else if (!voiceFile.startsWith("/")) voiceFile = getFilePath(voiceFile);
    }

    const result = await plugin.generateTTS({
      text: args.text as string,
      voiceFile,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
      workflowInputs: args.workflow_inputs as Record<string, unknown> | undefined,
    });

    if (result.success) {
      const assetId = await trackAsset(projectId, {
        type: "tts",
        filePath: result.filePath!,
        generationTool: "generate_tts",
        prompt: args.text as string,
        seed: args.seed as number | undefined,
        workflowId: args.workflow_id as string | undefined,
        generationParams: { voice_file: args.voice_file },
        executedWorkflow: result.metadata?.executedWorkflow as Record<string, unknown> | undefined,
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return withMappingHint(result.error, result.metadata as Record<string, unknown> | undefined);
  },

  generate_audio: async (args, projectId) => {
    const plugin = pluginRegistry.getAudioGenerator();
    if (!plugin) return { success: false, result: "No audio generation plugin configured" };

    const result = await plugin.generateAudio({
      prompt: args.prompt as string,
      tags: args.tags as string | undefined,
      lyrics: args.lyrics as string | undefined,
      duration: args.duration as number | undefined,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
      workflowInputs: args.workflow_inputs as Record<string, unknown> | undefined,
    });

    if (result.success) {
      const assetId = await trackAsset(projectId, {
        type: "audio",
        filePath: result.filePath!,
        generationTool: "generate_audio",
        prompt: args.prompt as string,
        seed: args.seed as number | undefined,
        workflowId: args.workflow_id as string | undefined,
        generationParams: { tags: args.tags, lyrics: args.lyrics, duration: args.duration },
        duration: args.duration as number | undefined,
        executedWorkflow: result.metadata?.executedWorkflow as Record<string, unknown> | undefined,
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return withMappingHint(result.error, result.metadata as Record<string, unknown> | undefined);
  },

  run_fflf_workflow: async (args, projectId) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    // Resolve start_frame: accept /api/uploads/<name>, bare filenames (relative
    // to the uploads dir, as returned by generate_image), and absolute paths.
    let startFrame = args.start_frame as string | undefined;
    if (startFrame) {
      if (startFrame.startsWith("/api/uploads/")) startFrame = getFilePath(startFrame.replace("/api/uploads/", ""));
      else if (!startFrame.startsWith("/")) startFrame = getFilePath(startFrame);
    }
    // If a clip ID is provided, extract its last frame and use that.
    if (args.source_clip_id) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_clip_id as string));
      if (clip) {
        const filePath = getFilePath(clip.filePath);
        const info = await getMediaInfo(filePath);
        const frameName = `lastframe_${newId()}.jpg`;
        const framePath = resolve(getFrameCacheDir(), frameName);
        const extractResult = await extractFrameAtTime(filePath, Math.max(0, info.duration - 0.1), framePath);
        if (extractResult.success) startFrame = framePath;
      }
    }

    // Same resolution rules for end_frame.
    let endFrame = args.end_frame as string | undefined;
    if (endFrame) {
      if (endFrame.startsWith("/api/uploads/")) endFrame = getFilePath(endFrame.replace("/api/uploads/", ""));
      else if (!endFrame.startsWith("/")) endFrame = getFilePath(endFrame);
    }

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      startFrame,
      endFrame,
      frames: args.frames as number | undefined,
      fps: args.fps as number | undefined,
      // Without these, this tool could neither target a specific fflf workflow
      // nor reach a mapped workflow's declared fields - so the one tool that
      // does expose end_frame was also the one that ignored the map.
      workflowId: args.workflow_id as string | undefined,
      workflowInputs: args.workflow_inputs as Record<string, unknown> | undefined,
    });

    if (result.success) {
      const assetId = await trackAsset(projectId, {
        type: "video",
        filePath: result.filePath!,
        generationTool: "run_fflf_workflow",
        prompt: args.prompt as string,
        sourceClipId: args.source_clip_id as string | undefined,
        generationParams: { frames: args.frames, fps: args.fps },
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return withMappingHint(result.error, result.metadata as Record<string, unknown> | undefined);
  },

  extract_last_frame: async (args, projectId) => {
    const clipId = args.clip_id as string;
    const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, clipId));
    if (!clip) return { success: false, result: "Clip not found" };

    const filePath = getFilePath(clip.filePath);
    const info = await getMediaInfo(filePath);
    const frameTime = args.time !== undefined ? (args.time as number) : Math.max(0, info.duration - 0.1);

    const frameName = `frame_${newId()}.jpg`;
    const framePath = resolve(getUploadsDir(), frameName);

    const extractResult = await extractFrameAtTime(filePath, frameTime, framePath);
    if (!extractResult.success) {
      return { success: false, result: `Frame extraction failed: ${extractResult.error}` };
    }

    const assetId = await trackAsset(projectId, {
      type: "image",
      filePath: frameName,
      generationTool: "extract_last_frame",
      prompt: `Frame extracted from clip at ${frameTime.toFixed(1)}s`,
      sourceClipId: clipId,
      generationParams: { time: frameTime },
    });

    return { success: true, result: { filePath: frameName, time: frameTime, assetId } };
  },

  slice_video_tail: async (args, projectId) => {
    const frames = typeof args.frames === "number" && args.frames > 0 ? Math.round(args.frames) : 10;

    // Resolve the source: an asset id (what generate_video returns - the normal
    // continuity flow) or a timeline clip id. For a trimmed clip the tail ends
    // at its trimEnd (absolute source timestamp, same reading as generate_video's
    // I2V path) - the source file's real end may belong to a different segment.
    let srcPath: string;
    let endTime: number | undefined;
    let sourceAssetIds: string[] | undefined;
    let sourceClipId: string | undefined;
    let sourceLabel: string;

    if (typeof args.asset_id === "string" && args.asset_id) {
      const [asset] = await db.select().from(schema.assets).where(eq(schema.assets.id, args.asset_id as string));
      if (!asset) return { success: false, result: `Asset ${args.asset_id} not found` };
      if (asset.type !== "video") {
        return { success: false, result: `Asset ${args.asset_id} is type "${asset.type}" - slice_video_tail needs a video asset.` };
      }
      srcPath = getFilePath(asset.filePath);
      sourceAssetIds = [asset.id];
      sourceLabel = asset.fileName || asset.filePath;
    } else if (typeof args.clip_id === "string" && args.clip_id) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.clip_id as string));
      if (!clip) return { success: false, result: `Clip ${args.clip_id} not found` };
      srcPath = getFilePath(clip.filePath);
      endTime = clip.trimEnd ?? undefined;
      sourceClipId = clip.id;
      sourceLabel = clip.fileName || clip.filePath;
    } else {
      return { success: false, result: "slice_video_tail requires asset_id (a video asset, e.g. from generate_video) or clip_id (a timeline clip)." };
    }

    if (!existsSync(srcPath)) {
      return { success: false, result: `Source video file is missing on disk (${srcPath}).` };
    }

    const sliceName = `tailref_${newId()}.mp4`;
    const slicePath = resolve(getUploadsDir(), sliceName);
    const sliced = await extractTailFrames(srcPath, slicePath, frames, endTime);
    if (!sliced.success) {
      return { success: false, result: `Tail slice failed: ${sliced.error}` };
    }

    const info = await getMediaInfo(slicePath);
    const seconds = sliced.duration ?? info.duration;
    const assetId = await trackAsset(projectId, {
      type: "video",
      filePath: sliceName,
      generationTool: "slice_video_tail",
      prompt: `Last ${frames} frames of ${sourceLabel} (motion-continuity reference, audio stripped)`,
      sourceAssetIds,
      sourceClipId,
      width: info.width,
      height: info.height,
      duration: seconds,
      generationParams: {
        tail_frames: frames,
        fps: sliced.frameRate,
        start_time: sliced.startTime,
        ...(sourceAssetIds ? { source_asset_id: sourceAssetIds[0] } : {}),
        ...(sourceClipId ? { source_clip_id: sourceClipId } : {}),
      },
    });

    return {
      success: true,
      result: {
        assetId,
        filePath: sliceName,
        frames,
        seconds: Math.round(seconds * 100) / 100,
        fps: sliced.frameRate,
        note:
          "Pass this filePath in generate_video's reference_videos with task:'continue' to carry this shot's motion into the next one. " +
          "In the prompt, tag the summary [video continuation] and define it (e.g. \"<Video 1> is the final moments of the previous shot - motion and camera reference\"), " +
          "then describe the new clip as continuing exactly from its last frame: same subjects mid-motion, same camera trajectory. " +
          "Audio was stripped - it is a visual motion reference, not a soundtrack. " +
          "If the workflow rejects a very short reference video, re-slice with more frames (e.g. 48 ≈ 2s at 24fps). " +
          "This slice is NOT an edit source - to EDIT a clip ([video editing]) pass the whole clip via source_video_clip_id instead.",
      },
    };
  },
};

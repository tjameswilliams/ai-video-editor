import { resolve, basename } from "path";
import { unlinkSync } from "fs";
import type { VideoGeneratorPlugin, VideoGenerationParams, GenerationResult, ConfigSchema } from "./types";
import { getComfyConfig, resolveWorkflow, executeWorkflow, getConfirmedMap } from "../comfyuiClient";
import { requiresSourceImage, producesEmbeddedAudio } from "../workflowTypes";
import { getUploadsDir } from "../config";
import { trimLastFrames, getMediaInfo, scaleVideoToFit } from "../video";
import {
  resolveTargetResolution,
  needsDownscale,
  downscaleBoxFor,
  buildDownscaleQuestion,
  type OversizedVideo,
} from "../videoResolutionGate";
import { newId } from "../nanoid";

export class ComfyUIVideoPlugin implements VideoGeneratorPlugin {
  manifest = {
    id: "comfyui-video",
    name: "ComfyUI Video Generator",
    version: "1.0.0",
    type: "video-generator" as const,
    description: "Generate videos using ComfyUI workflows (T2V and I2V)",
  };

  private config: Record<string, unknown> = {};

  async initialize(config: Record<string, unknown>): Promise<void> {
    this.config = config;
  }

  getConfigSchema(): ConfigSchema {
    return {
      properties: {
        comfyui_url: { type: "string", description: "ComfyUI server URL", default: "http://localhost:8188" },
      },
    };
  }

  async healthCheck(): Promise<boolean> {
    const config = await getComfyConfig();
    const url = config.baseUrl || "http://localhost:8188";
    try {
      const res = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(5000) });
      return res.ok;
    } catch { return false; }
  }

  async generateVideo(params: VideoGenerationParams): Promise<GenerationResult> {
    const config = await getComfyConfig();
    const defaultBaseUrl = config.baseUrl || "http://localhost:8188";

    const hasSource = !!params.startFrame;
    const hasEnd = !!params.endFrame;
    const hasAudio = !!params.sourceAudio;
    // Supplying audio and asking for generated audio are contradictory. An
    // explicit audio track wins: it's a concrete artifact the caller built,
    // whereas withAudio is a preference.
    const wantsEmbeddedAudio = !!params.withAudio && !hasAudio;

    // A caller that passes references is asking for reference-to-video, full
    // stop - there is no other workflow type that can honour a set of them.
    // start_frame folds in as the FIRST reference when no explicit list is
    // given, so an agent that reached for the familiar parameter still gets a
    // sensible <Picture 1> rather than an error.
    const referenceImages = params.referenceImages?.length
      ? params.referenceImages
      : (params.startFrame ? [params.startFrame] : []);
    // A voice reference with no line to attach it to is what makes these clips
    // babble. See dropsUnusedVoiceReference for why this is enforced here and
    // not left to the prompt.
    const suppliedAudio = params.referenceAudio ?? [];
    const voiceRefUnused = dropsUnusedVoiceReference(params.prompt, suppliedAudio);
    const referenceAudio = voiceRefUnused ? [] : suppliedAudio;
    // Copied, not aliased: the resolution gate below may swap oversized entries
    // for their downscaled versions without mutating the caller's array.
    const referenceVideos = [...(params.referenceVideos ?? [])];
    // Note this deliberately reads the SUPPLIED audio, not the filtered list:
    // a caller who passed only a voice reference is still asking for r2v, and
    // must not be silently rerouted to t2v because we dropped it.
    // A declared task is likewise an r2v request even before its inputs are
    // validated - routing it anywhere else would silently change the job.
    const task = params.task;
    const wantsReferences = !!params.referenceImages?.length || suppliedAudio.length > 0 || referenceVideos.length > 0 || !!task;

    // Edit and continue are meaningless without the video they act on. Failing
    // here names the parameter to fix; falling through would render a fresh
    // assembly and quietly discard the user's actual intent.
    if ((task === "edit" || task === "continue") && referenceVideos.length === 0) {
      return {
        success: false,
        error:
          task === "edit"
            ? `task:"edit" needs the video being edited. Pass source_video_clip_id (a timeline clip) or the clip's file in reference_videos, then describe the change with the [video editing] prompt format.`
            : `task:"continue" needs the ending to continue from. Call slice_video_tail on the previous clip and pass the returned filePath in reference_videos, then use the [video continuation] prompt format.`,
      };
    }

    // FFLF takes precedence when both ends are provided. If the caller asks
    // for FFLF (via run_fflf_workflow) but no fflf workflow is configured,
    // fall back to i2v with a warning rather than failing - the start frame
    // is still useful, the end frame just won't be honored.
    const preferredType = wantsReferences
      ? "r2v"
      : hasSource && hasEnd
      ? "fflf"
      : hasSource && hasAudio
        ? "ia2v"
        : wantsEmbeddedAudio
          ? (hasSource ? "i2va" : "t2va")
          : hasSource ? "i2v" : "t2v";

    let workflow = await resolveWorkflow("comfyui", preferredType, params.workflowId);
    if (!workflow && preferredType === "fflf") {
      console.warn(`[comfyui-video] No fflf workflow configured; falling back to i2v (end frame will be ignored)`);
      workflow = await resolveWorkflow("comfyui", "i2v", params.workflowId);
    }
    // No VA workflow configured - degrade to the silent equivalent, but say so
    // loudly in the returned error path's stead: the caller asked for a clip
    // with its own soundtrack and is about to get a silent one, which it would
    // otherwise discover only by watching the result.
    if (!workflow && (preferredType === "i2va" || preferredType === "t2va")) {
      const fallback = hasSource ? "i2v" : "t2v";
      workflow = await resolveWorkflow("comfyui", fallback, params.workflowId);
      if (workflow) {
        console.warn(`[comfyui-video] No ${preferredType} workflow configured; falling back to ${fallback} - the result will be SILENT.`);
      }
    }

    // Falling back from r2v would quietly drop every reference past the first,
    // which is a materially different shot rather than a degraded one - so this
    // one fails loudly instead of degrading like the cases above.
    if (!workflow && preferredType === "r2v") {
      return {
        success: false,
        error:
          `No r2v (reference-to-video) workflow configured, but ${referenceImages.length} reference image(s)` +
          `${referenceAudio.length ? ` and ${referenceAudio.length} reference audio clip(s)` : ""} were supplied. ` +
          `Upload and map a reference-to-video workflow in Settings → ComfyUI, or drop reference_images and call again for a plain image-to-video clip.`,
      };
    }

    if (!workflow) {
      return { success: false, error: `No ${preferredType} workflow configured. Upload a workflow in Settings.` };
    }
    if (!workflow.workflowJson) {
      return { success: false, error: "Workflow has no JSON" };
    }

    // Validate required inputs based on the resolved workflow type.
    //
    // These are type-level guesses: "an ia2v workflow must need audio". A
    // confirmed input map states the truth per field, and it is frequently
    // NARROWER - MiniMax H3 reference-to-video is typed ia2v but its audio slot
    // is genuinely optional (lip-sync only). Deferring to the map for any role
    // it declares is what makes "only set it when I ask" actually work; without
    // this, the check below would reject every call that correctly omitted it.
    // Roles the map does not declare still fall back to these checks.
    const wfType = workflow.workflowType;
    const map = getConfirmedMap(workflow);
    const mapDeclares = (role: string) => !!map?.fields.some((f) => f.role === role);

    if (requiresSourceImage(wfType) && wfType !== "i2i" && !params.startFrame && !mapDeclares("image")) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type ${wfType} and requires a source image. Provide start_frame (path to an image file, e.g. from generate_image result) or source_clip_id (to extract last frame from an existing clip).`,
      };
    }
    if (wfType === "fflf" && !params.endFrame && !mapDeclares("end_image")) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type fflf and requires an end frame. Provide end_frame (path to an image file) alongside start_frame.`,
      };
    }
    // The model's own rule: at least one visual reference, and audio references
    // cannot stand alone. Catching it here beats letting ComfyUI fail after the
    // uploads, and the message names the parameter the caller actually needs.
    const hasVisualReference = referenceImages.length > 0 || referenceVideos.length > 0;
    if (wfType === "r2v" && !hasVisualReference && !mapDeclares("reference_images")) {
      return {
        success: false,
        error:
          `Workflow "${workflow.name}" is type r2v and needs at least one visual reference. ` +
          `Provide reference_images (an array of image paths - pick the assets relevant to this shot), reference_videos, or start_frame. ` +
          `Reference audio alone is not enough: the model has nothing to look at.`,
      };
    }
    if (wfType === "r2v" && !hasVisualReference && referenceAudio.length > 0) {
      return {
        success: false,
        error: `reference_audio was supplied without any reference_images or reference_videos. MiniMax-style reference-to-video cannot run on audio alone - add at least one visual reference.`,
      };
    }
    if (wfType === "ia2v" && !params.sourceAudio && !mapDeclares("audio")) {
      return {
        success: false,
        error: `Workflow "${workflow.name}" is type ia2v and requires source audio. Provide source_audio (path to audio file, e.g. from generate_tts or generate_audio result) or source_audio_clip_id.`,
      };
    }

    // Oversized edit/reference videos are the top cause of pathological ComfyUI
    // render times: the graph ingests every frame at native resolution before
    // any internal resize. When an input is much larger than what the workflow
    // renders, refuse until the agent has asked the user (downscaleSource
    // carries the answer), and downscale before upload when they said yes.
    let downscaledSources: string | undefined;
    if (wfType === "r2v" && referenceVideos.length > 0) {
      const target = resolveTargetResolution({
        map,
        workflowJson: workflow.workflowJson,
        paramWidth: params.width,
        paramHeight: params.height,
        workflowInputs: params.workflowInputs,
      });
      if (target) {
        const oversized: OversizedVideo[] = [];
        for (const path of referenceVideos) {
          try {
            const info = await getMediaInfo(path);
            if (info.hasVideo && info.width && info.height &&
                needsDownscale({ width: info.width, height: info.height }, target)) {
              oversized.push({ path, width: info.width, height: info.height });
            }
          } catch { /* unprobeable file: let the upload surface the real error */ }
        }
        if (oversized.length > 0 && params.downscaleSource === undefined) {
          return { success: false, error: buildDownscaleQuestion(oversized, target, workflow.name) };
        }
        if (oversized.length > 0 && params.downscaleSource) {
          const notes: string[] = [];
          for (const o of oversized) {
            const box = downscaleBoxFor(o, target);
            const outPath = resolve(getUploadsDir(), `downscaled_${newId()}.mp4`);
            const scaled = await scaleVideoToFit(o.path, outPath, box.width, box.height);
            if (!scaled.success) {
              return {
                success: false,
                error: `Failed to downscale ${basename(o.path)} to fit ${box.width}x${box.height}: ${scaled.error || "ffmpeg failed"}. Retry with downscale_source: false to send it at native resolution.`,
              };
            }
            referenceVideos[referenceVideos.indexOf(o.path)] = outPath;
            notes.push(`${basename(o.path)} ${o.width}x${o.height} -> fits ${box.width}x${box.height}`);
          }
          downscaledSources = `Source video(s) downscaled to the workflow resolution before upload: ${notes.join("; ")}.`;
          console.log(`[comfyui-video] ${downscaledSources}`);
        }
      }
    }

    const baseUrl = workflow.overrideBaseUrl || defaultBaseUrl;
    const result = await executeWorkflow(baseUrl, workflow.workflowJson, {
      prompt: params.prompt,
      negativePrompt: params.negativePrompt,
      width: params.width,
      height: params.height,
      frames: params.frames,
      sourceImagePath: params.startFrame,
      endImagePath: params.endFrame,
      sourceAudioPath: params.sourceAudio,
      referenceImagePaths: wfType === "r2v" ? referenceImages : undefined,
      referenceAudioPaths: wfType === "r2v" ? referenceAudio : undefined,
      referenceVideoPaths: wfType === "r2v" ? referenceVideos : undefined,
      duration: params.audioDuration,
      durationSeconds: params.durationSeconds,
      fps: params.fps,
      seed: params.seed,
      cfg: params.cfg,
      workflowInputs: params.workflowInputs,
    }, workflow);

    // Always carry the workflow identity, even on failure - the chat UI uses it
    // to offer a re-map when the failure is a mapping problem.
    const metadata: Record<string, unknown> = {
      workflowId: workflow.id,
      workflowName: workflow.name,
      workflowType: wfType,
      // Read by generate_video to tell the agent, in the tool result, that this
      // clip already has sound - the moment it would otherwise decide to build
      // a separate audio track for it.
      embeddedAudio: producesEmbeddedAudio(wfType),
      // Told back to the agent so it learns the rule rather than silently
      // wondering why the voice it attached had no effect.
      ...(voiceRefUnused
        ? {
            droppedVoiceReference:
              `The ${suppliedAudio.length} reference audio clip(s) were NOT sent: the prompt binds them to a speaker but contains no <d> dialogue. ` +
              `A voice reference with no line to attach it to makes the model fill the clip with sighs, breaths and muttering. ` +
              `Either give the character a <d> line, or leave reference_audio out of a wordless shot.`,
          }
        : {}),
      ...(taskTagNote(task, params.prompt) ? { taskTagMismatch: taskTagNote(task, params.prompt) } : {}),
      // Surfaced in the tool result so the agent can tell the user what ran.
      ...(downscaledSources ? { downscaledSources } : {}),
      ...(result.executedWorkflow ? { executedWorkflow: result.executedWorkflow } : {}),
    };

    if (result.success) {
      const finalFilePath = await applyTrimEndFrames(result.filePath!, workflow.trimEndFrames || 0);
      return { success: true, filePath: finalFilePath, metadata };
    }
    return { success: false, error: result.error, metadata };
  }
}

/**
 * A warning when the declared task and the prompt's task tag disagree - the
 * tag, not the parameter, is what actually switches the model into a mode, so
 * a mismatch means the render probably ignored the caller's intent. Reported
 * as metadata (like droppedVoiceReference) rather than failing the call: the
 * generation may still be usable, and the note teaches the fix for the retry.
 */
export function taskTagNote(task: "assemble" | "edit" | "continue" | undefined, prompt: string): string | undefined {
  if (!task) return undefined;
  const text = (prompt || "").toLowerCase();
  const ok =
    task === "edit" ? text.includes("[video editing")
    : task === "continue" ? text.includes("[video continuation")
    : text.includes("[reference generation") || text.includes("[keyframe completion");
  if (ok) return undefined;
  const tag = task === "edit" ? "[video editing]" : task === "continue" ? "[video continuation]" : "[reference generation]";
  return (
    `task:"${task}" was requested but the prompt's summary section does not open with the matching ${tag} task tag. ` +
    `The tag is what switches the model into that mode - if the result ignored your intent, regenerate with the summary opening on ${tag}.`
  );
}

/**
 * True when the prompt binds an audio reference to a SPEAKER but never gives
 * that speaker a line - the combination that makes these clips babble.
 *
 * WHY THIS IS ENFORCED IN CODE. A voice reference is standing permission to
 * produce vocal noise. Given a bound voice, a visible mouth and no `<d>` block
 * to spend it on, the model fills the clip with sighs, breaths and muttering.
 * Telling the prompt author "don't do that" has not held: the reference is
 * attached by a tool argument, and the omission it interacts with (no dialogue)
 * lives in a different part of the request, so no amount of prompt guidance
 * reliably catches the pair.
 *
 * Deliberately conservative. An audio reference is NOT always a voice - it can
 * carry a musical style or an ambience, and those are perfectly legitimate in a
 * wordless clip. So this only fires when the prompt itself says the audio is a
 * voice (a speaker id, or "voice"/"vocal" near an <Audio N> label) AND there is
 * no dialogue anywhere. Anything ambiguous is left alone.
 */
export function dropsUnusedVoiceReference(prompt: string, referenceAudio: string[]): boolean {
  if (referenceAudio.length === 0) return false;
  const text = prompt || "";

  // Any dialogue at all means the voice reference has somewhere to land.
  if (/<d>/i.test(text)) return false;

  // Is the audio described as a VOICE rather than music/ambience/effects?
  const boundToSpeaker = /\(S\d+\)/.test(text);
  const describedAsVoice =
    /<Audio\s*\d*>[^\n]{0,120}\b(voice|vocal|speaker|timbre|accent|cadence|delivery)\b/i.test(text) ||
    /\b(voice|vocal|timbre|accent|cadence)\b[^\n]{0,120}<Audio\s*\d*>/i.test(text);

  return boundToSpeaker || describedAsVoice;
}

/**
 * Re-encode the downloaded video without its final `trimEndFrames` frames.
 * Returns the original filename if trimming is disabled or fails - we never
 * want a trim failure to throw away an otherwise-successful generation.
 */
async function applyTrimEndFrames(filename: string, trimEndFrames: number): Promise<string> {
  if (!trimEndFrames || trimEndFrames <= 0) return filename;

  const uploadsDir = getUploadsDir();
  const inputPath = resolve(uploadsDir, filename);
  const ext = filename.split(".").pop() || "mp4";
  const trimmedName = `${newId()}.${ext}`;
  const outputPath = resolve(uploadsDir, trimmedName);

  const trimResult = await trimLastFrames(inputPath, outputPath, trimEndFrames);
  if (!trimResult.success) {
    console.warn(`[comfyui-video] trimLastFrames failed (${trimResult.error}); returning untrimmed video`);
    return filename;
  }

  // Trim succeeded - delete the original so we don't accumulate orphaned files
  // in the uploads dir. A failure here is benign (the new file is what we
  // return), but log it so the leak is visible if it ever happens.
  try { unlinkSync(inputPath); } catch (err) {
    console.warn(`[comfyui-video] failed to unlink pre-trim file ${inputPath}:`, err);
  }
  console.log(`[comfyui-video] trimmed last ${trimEndFrames} frames: ${filename} -> ${trimmedName}`);
  return trimmedName;
}

import type { ToolHandler } from "../types";
import { pluginRegistry } from "../plugins/registry";
import { db, schema } from "../../db/client";
import { eq } from "drizzle-orm";
import { getFilePath, getMediaInfo } from "../video";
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

/** Insert an asset record and fire-and-forget the embedding. Returns the asset ID. */
async function trackAsset(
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

export const generationTools: Record<string, ToolHandler> = {
  generate_video: async (args, projectId) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    // Resolve start_frame path — handle upload URLs, relative paths, and absolute paths
    let startFrame = args.start_frame as string | undefined;
    if (startFrame) {
      // Strip /api/uploads/ prefix if it's a chat attachment URL
      if (startFrame.startsWith("/api/uploads/")) startFrame = getFilePath(startFrame.replace("/api/uploads/", ""));
      else if (!startFrame.startsWith("/")) startFrame = getFilePath(startFrame);
    }

    // If source_clip_id provided, extract last frame for I2V
    if (args.source_clip_id && !startFrame) {
      const [clip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_clip_id as string));
      if (clip) {
        const filePath = getFilePath(clip.filePath);
        const info = await getMediaInfo(filePath);
        const frameTime = Math.max(0, info.duration - 0.1);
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

    // If source_audio_clip_id provided, resolve the audio file path
    if (args.source_audio_clip_id && !sourceAudio) {
      const [audioClip] = await db.select().from(schema.clips).where(eq(schema.clips.id, args.source_audio_clip_id as string));
      if (audioClip) {
        sourceAudio = getFilePath(audioClip.filePath);
      }
    }

    // For IA2V (image+audio→video), ComfyUI does NOT auto-derive video length from audio.
    // The caller MUST specify `audio_duration` (seconds) — the workflow's audio loader uses
    // this to clip the audio, and downstream nodes derive the frame count from it.
    let audioDuration = args.audio_duration as number | undefined;
    if (sourceAudio && (audioDuration === undefined || audioDuration === null)) {
      let suggestion = "";
      try {
        const info = await getMediaInfo(sourceAudio);
        suggestion = ` The provided audio is ${info.duration.toFixed(2)}s long; pass audio_duration=${info.duration.toFixed(2)} (or a shorter value to trim).`;
      } catch { /* ignore probe failure */ }
      return {
        success: false,
        result: `generate_video (IA2V) requires the 'audio_duration' parameter (in seconds) — ComfyUI will not automatically match the video length to the source audio, so you must specify the audio duration explicitly and the workflow will derive the frame count from it.${suggestion}`,
      };
    }

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      negativePrompt: args.negative_prompt as string | undefined,
      width: args.width as number | undefined,
      height: args.height as number | undefined,
      frames: args.frames as number | undefined,
      fps: args.fps as number | undefined,
      startFrame,
      endFrame: args.end_frame as string | undefined,
      sourceAudio,
      audioDuration,
      seed: args.seed as number | undefined,
      workflowId: args.workflow_id as string | undefined,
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
        generationParams: { width: args.width, height: args.height, frames: args.frames, fps: args.fps, audio_duration: audioDuration },
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return { success: false, result: result.error };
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
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return { success: false, result: result.error };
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
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return { success: false, result: result.error };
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
      });
      return { success: true, result: { filePath: result.filePath, assetId } };
    }
    return { success: false, result: result.error };
  },

  run_fflf_workflow: async (args, projectId) => {
    const plugin = pluginRegistry.getVideoGenerator();
    if (!plugin) return { success: false, result: "No video generation plugin configured" };

    let startFrame = args.start_frame as string;
    // If a clip ID is provided, extract its last frame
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

    const result = await plugin.generateVideo({
      prompt: args.prompt as string,
      startFrame,
      endFrame: args.end_frame as string | undefined,
      frames: args.frames as number | undefined,
      fps: args.fps as number | undefined,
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
    return { success: false, result: result.error };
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
};
